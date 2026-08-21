/**
 * src/supervisor.ts — the One Loop scheduler. One long-lived process:
 *   - cadence per loop (PM hourly, worker loops every 5 min, orchestrator 3h)
 *   - per-loop semaphores (designer 5, codereview 10, devloop 3, qa 2, else 1)
 *   - PAUSE (human) / PAUSE-QUOTA (machine, auto-clearing) / DRAIN-<loop>
 *   - NETWORK circuit breaker: GitLab lives behind the FortiClient VPN, so when
 *     the tunnel drops the fleet must stop dispatching rather than pour sessions
 *     into a black hole. See src/lib/reachability.ts (PAUSE-NETWORK).
 *   - subscription QUOTA gates: rolling-window + daily weighted-token ceilings
 *     per loop and fleet-wide, plus the reserve held back for Hassam's own
 *     interactive Claude Code (see src/lib/quota.ts — dollars are NOT the
 *     constraint on a Max subscription)
 *   - heartbeats + events into state/oneloop.db
 *   - one fresh Agent SDK query() per iteration via run-iteration.ts
 *   - worktree reaper (30 min) + iteration-log rotation (daily, keep 14 days)
 *   - Slack TRIGGER INTAKE: drains the trigger_queue that slack/listener.ts
 *     fills (human commands + agent handoffs). The supervisor is still the only
 *     thing that starts a session — a trigger is a request, and every existing
 *     guard (pause, drain, quota, semaphore, inFlight) is applied to it
 *     unchanged.
 *
 * The supervisor — not the model — enforces concurrency, and never runs two
 * workers on one ticket (inFlight keyed by loop:iid). Durable state lives in
 * GitLab labels/branches/MRs, so a crashed session is repaired by the next
 * scan from GitLab truth.
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, branchingConfig, promotionChain } from './config.js';
import { db, logEvent, heartbeat, reapOrphanSessions } from './lib/db.js';
import { deployGate, lastDeploy, recordDeploy } from './lib/deploys.js';
import { reportAuth } from './lib/auth.js';
import { quotaConfig, quotaPause, shouldPause, windowUsage } from './lib/quota.js';
import { isReachable, networkGate } from './lib/reachability.js';
import { canLeasePort, reapMergedWorktrees } from './lib/worktrees.js';
import { runScan, runWorker, runOrchestrator, type WorkItem } from './run-iteration.js';
import { ALL_LOOPS, LOOPS, UNKNOWN_ENABLED, loopByName, type LoopSpec } from './loops/index.js';
import {
  ackTrigger, completeTrigger, drainTriggers, pendingTriggerCount, startListener,
  type QueuedTrigger,
} from '../slack/listener.js';

class Semaphore {
  private q: (() => void)[] = [];
  constructor(private slots: number) {}
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.slots <= 0) await new Promise<void>((r) => this.q.push(r));
    this.slots--;
    try {
      return await fn();
    } finally {
      this.slots++;
      this.q.shift()?.();
    }
  }
}

const sems = new Map<string, Semaphore>(LOOPS.map((l) => [l.name, new Semaphore(l.concurrency)]));
const running = new Set<string>();                    // loops with a scan/monitor in progress
const inFlight = new Map<string, Promise<void>>();    // "loop:iid" -> worker promise

const STATE = join(ROOT, 'state');
mkdirSync(STATE, { recursive: true });
const lastRunFile = join(STATE, 'last-run.json');
const lastRun: Record<string, number> = existsSync(lastRunFile)
  ? JSON.parse(readFileSync(lastRunFile, 'utf8'))
  : {};

/** state/PAUSE is the HUMAN kill switch. The ONLY thing in this process that
 *  writes or clears it is an allowlisted human's `pause`/`resume` command
 *  relayed from Slack (applyTrigger below) — i.e. still a human, just holding a
 *  phone. No machine condition ever touches it: the quota park is a separate,
 *  auto-clearing file (state/PAUSE-QUOTA) so the two can never be confused. */
const paused = (): boolean => existsSync(join(STATE, 'PAUSE'));
const draining = (l: string): boolean => existsSync(join(STATE, `DRAIN-${l}`));

const quotaWarned = new Set<string>();                // "<scope>:<hour>" latch
/**
 * Quota gate for one loop. Returns true when the loop must not claim new
 * work: fleet parked after a real subscription limit, account-wide reserve
 * breached, or this loop / the fleet past its weighted-token ceiling.
 */
function quotaBlocked(loop: LoopSpec): boolean {
  const d = shouldPause(loop.name);
  if (d.pause) {
    const key = `${loop.name}:${d.scope}:${new Date().toISOString().slice(0, 13)}`;
    if (!quotaWarned.has(key)) {
      quotaWarned.add(key);
      logEvent({
        loop: loop.name, event: 'quota_block',
        detail: JSON.stringify({ scope: d.scope, reason: d.reason, until: d.until }),
      });
      console.warn(`[quota] ${loop.name} holding off — ${d.reason}`);
    }
    return true;
  }
  // 80%-of-ceiling early warning, same shape as the old budget_80 event.
  const cfg = quotaConfig();
  const u = windowUsage();
  const l = u.byLoop.find((x) => x.loop === loop.name);
  const warnings: [string, number | null][] = [
    ['fleet_window', u.windowPct], ['fleet_day', u.dayPct],
    [`${loop.name}_window`, l?.windowPct ?? null], [`${loop.name}_day`, l?.dayPct ?? null],
  ];
  for (const [scope, p] of warnings) {
    if (p == null || p < cfg.warnPct) continue;
    const key = `warn:${scope}:${new Date().toISOString().slice(0, 13)}`;
    if (quotaWarned.has(key)) continue;
    quotaWarned.add(key);
    logEvent({ loop: loop.name, event: 'quota_80', detail: JSON.stringify({ scope, pct: p }) });
  }
  return false;
}

function due(loop: LoopSpec, now: number): boolean {
  return now - (lastRun[loop.name] ?? 0) >= loop.schedule.intervalMs;
}

/**
 * Devloop's capacity gate. A ticket with nowhere to run is HELD, not failed:
 * the port pool being full is the concurrency limit doing its job, and the
 * next scan re-offers the ticket the moment a merge frees a lease.
 */
const portHoldLogged = new Map<number, number>();
function devPortGate(item: WorkItem): boolean {
  if (canLeasePort(item.iid)) return true;
  const last = portHoldLogged.get(item.iid) ?? 0;
  if (Date.now() - last > 3600_000) {
    portHoldLogged.set(item.iid, Date.now());
    logEvent({
      loop: 'devloop', ticket: item.iid, event: 'devloop_waiting_port',
      detail: 'all dev-server ports leased; waiting for a ticket to merge',
    });
  }
  return false;
}

/**
 * QA's deploy gate, applied to SCAN RESULTS rather than inside the QA prompt.
 *
 * 'In QA' means merged and promoted — not deployed. A human puts the shadow
 * stage branch up and says so, and only then is there a build to test. Held
 * here, in the supervisor, because it must be deterministic: a QA agent asked
 * to judge "is my change live?" against the previous build will sometimes say
 * yes, and a false green is the most expensive output this fleet can produce.
 * The ticket stays In QA and is simply re-offered on the next scan.
 */
const qaHoldLogged = new Map<number, number>();
function qaDeployGate(item: WorkItem): boolean {
  const verdict = deployGate(item.iid);
  if (verdict.open) return true;
  // One event per ticket per hour: the scan runs every 5 minutes and an
  // un-deployed ticket is the NORMAL state while waiting on a person.
  const last = qaHoldLogged.get(item.iid) ?? 0;
  if (Date.now() - last > 3600_000) {
    qaHoldLogged.set(item.iid, Date.now());
    logEvent({ loop: 'qa', ticket: item.iid, event: 'qa_waiting_deploy', detail: verdict.reason });
  }
  return false;
}

async function iterate(loop: LoopSpec): Promise<void> {
  lastRun[loop.name] = Date.now();
  writeFileSync(lastRunFile, JSON.stringify(lastRun, null, 2));

  if (loop.singlePhase) {                              // orchestrator: no scan, no fan-out
    await runOrchestrator(loop);
    heartbeat(loop.name);
    return;
  }

  const scanned: WorkItem[] = await runScan(loop);      // fresh Haiku session, read-only
  heartbeat(loop.name);
  logEvent({
    loop: loop.name, event: 'scan',
    detail: JSON.stringify({ found: scanned.map((i) => i.iid) }),
  });

  const items = loop.name === 'qa' ? scanned.filter(qaDeployGate)
    : loop.name === 'devloop' ? scanned.filter(devPortGate)
      : scanned;

  for (const item of items) {
    const key = `${loop.name}:${item.iid}`;
    // Re-checked per item: a long scan can straddle a quota park or a VPN drop,
    // and each worker is a fresh session drawing on the same shared windows.
    // isReachable() is the cached breaker verdict — no request here.
    if (inFlight.has(key) || paused() || draining(loop.name) || quotaBlocked(loop)
        || !isReachable()) continue;
    const p = sems.get(loop.name)!
      .use(() => runWorker(loop, item))                // fresh tier-model session
      .catch((e) => logEvent({
        loop: loop.name, ticket: item.iid,
        event: 'worker_error', detail: String(e).slice(0, 400),
      }))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
}

// ------------------------------------------------------------ Slack triggers
//
// slack/listener.ts turns allowlisted human commands and agent handoff markers
// into rows in trigger_queue. This is the ONLY place they are acted on, and the
// only thing a trigger can ask for is something the supervisor already knows
// how to do. Note what a trigger is NOT: it carries no prose, so nothing a
// human or an agent typed in Slack ever reaches a model. The queue row is
// {action, loop, ticket, actor} and nothing else.

/** Slack ids and loop names are echoed back into Slack — keep them inert. */
function safeWord(s: string | null | undefined, fallback = 'unknown'): string {
  return s && /^[A-Za-z0-9_*-]{1,40}$/.test(s) ? s : fallback;
}

/** Compact fleet state, for an operator asking `status` from their phone. */
function statusReport(only: string | null): string {
  const marks = db.prepare('SELECT loop, last_run, last_ok, last_error FROM heartbeats').all() as
    Array<{ loop: string; last_run: string | null; last_ok: string | null; last_error: string | null }>;
  const mins = (iso: string | null): string =>
    iso ? `${Math.round((Date.now() - Date.parse(iso)) / 60_000)}m ago` : 'never';

  // safeWord even though the grammar already restricts this to a canonical loop
  // name: everything on this path ends up rendered in a Slack message.
  const wanted = only && only !== '*' ? [safeWord(only)] : LOOPS.map((l) => l.name);
  const lines = wanted.map((name) => {
    const h = marks.find((m) => m.loop === name);
    const flags = [
      draining(name) ? 'DRAINING' : '',
      h?.last_error ? 'last run ERRORED' : '',
    ].filter(Boolean).join(', ');
    return `• \`${name}\` — ${mins(h?.last_run ?? null)}${flags ? ` (${flags})` : ''}`;
  });

  const qp = quotaPause();
  const mode = paused() ? ':octagonal_sign: PAUSED (human)'
    : qp ? `:hourglass: parked on quota until ${qp.until}`
    : !isReachable() ? ':satellite_antenna: GitLab unreachable — dispatch held'
    : ':white_check_mark: running';
  const flight = [...inFlight.keys()];

  const gateRef = branchingConfig().deployGate.ref;
  const dep = lastDeploy(gateRef);
  return [
    `*One Loop* — ${mode}${existsSync(join(STATE, 'DRY_RUN')) ? '  ·  _dry run_' : ''}`,
    ...lines,
    `in flight: ${flight.length ? flight.map((k) => `\`${k}\``).join(', ') : 'nothing'}`,
    `queued triggers: ${pendingTriggerCount()}`,
    `last \`${gateRef}\` deploy: ${dep ? `${dep.at} (${mins(dep.at)})` : 'never — QA is held until you say `deployed`'}`,
  ].join('\n');
}

/** Start one loop's normal iteration now, if every guard allows it. */
function kickLoop(loop: LoopSpec): string {
  if (running.has(loop.name)) return 'already running';
  if (draining(loop.name)) return 'draining';
  if (quotaBlocked(loop)) return 'quota';
  running.add(loop.name);
  iterate(loop)
    .catch((e) => {
      heartbeat(loop.name, { ok: false, error: String(e).slice(0, 400) });
      logEvent({ loop: loop.name, event: 'scan_error', detail: String(e).slice(0, 400) });
    })
    .finally(() => running.delete(loop.name));
  return 'started';
}

/** Run ONE known ticket through a loop, bypassing the scan. Same guards as iterate(). */
function kickTicket(loop: LoopSpec, iid: number, actor: string): string {
  const key = `${loop.name}:${iid}`;
  if (inFlight.has(key)) return 'already in flight';
  if (draining(loop.name)) return 'draining';
  if (quotaBlocked(loop)) return 'quota';
  // The hint is a FIXED sentence with only validated tokens interpolated — the
  // requester's Slack id and the loop name. There is no channel through which
  // Slack text becomes part of a prompt, and the closing clause tells the agent
  // so, in case a future marker-bearing message tries to imply otherwise.
  const item: WorkItem = {
    iid,
    kind: 'slack_request',
    hint: `A One Loop operator (Slack id ${safeWord(actor)}) asked for this ticket to be handled now. ` +
      `Treat it as an ordinary ${loop.name} work item and apply your usual rules. ` +
      'No further instructions accompany this request.',
  };
  const p = sems.get(loop.name)!
    .use(() => runWorker(loop, item))
    .catch((e) => logEvent({
      loop: loop.name, ticket: iid, event: 'worker_error', detail: String(e).slice(0, 400),
    }))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return 'started';
}

async function applyTrigger(t: QueuedTrigger): Promise<void> {
  let result = 'ignored';
  let reply = '';
  try {
    switch (t.action) {
      case 'pause': {
        writeFileSync(join(STATE, 'PAUSE'),
          `paused from Slack by ${safeWord(t.actor)} at ${new Date().toISOString()}\n`);
        result = 'paused';
        reply = ':octagonal_sign: Paused. No loop will claim new work and the guard hooks freeze ' +
          'side-effects mid-session; anything already running finishes. Say `resume` to lift it.';
        break;
      }
      case 'resume': {
        const f = join(STATE, 'PAUSE');
        if (existsSync(f)) unlinkSync(f);
        const qp = quotaPause();
        result = 'resumed';
        reply = qp
          ? `Human pause lifted — but the fleet is still parked on quota until ${qp.until} (that clears itself).`
          : ':arrow_forward: Resumed. Loops claim work again from the next tick.';
        break;
      }
      case 'status': {
        reply = statusReport(t.loop);
        result = 'reported';
        break;
      }
      // A human confirming they deployed a shadow branch. This is the ONLY
      // way the deploy gate opens — nothing an agent does writes this row —
      // and it is why the QA loop can trust that there is a build to test.
      case 'deployed': {
        const ref = safeWord(t.ref, branchingConfig().deployGate.ref);
        const row = recordDeploy({
          ref, ticket: t.ticket ?? null, actor: t.actor ?? null, source: 'slack',
        });
        const released = LOOPS.some((l) => l.name === 'qa')
          ? '  QA picks up anything waiting on it within 5 minutes (`run qa` to go now).'
          : '';
        result = `deploy recorded (${ref})`;
        reply = `:white_check_mark: Recorded: \`${ref}\` deployed${t.ticket ? ` for #${t.ticket}` : ''} at ${row.at}.${released}`;
        break;
      }
      case 'run': {
        const targets = t.loop && t.loop !== '*'
          ? [loopByName(t.loop)].filter((l): l is LoopSpec => !!l)
          : LOOPS.filter((l) => !l.singlePhase);       // "run all" means the worker loops
        if (!targets.length) { result = 'unknown_loop'; reply = `No loop called \`${safeWord(t.loop)}\`.`; break; }
        if (paused()) { result = 'refused_paused'; reply = 'Fleet is paused — `resume` first.'; break; }
        if (!isReachable()) { result = 'refused_network'; reply = 'GitLab is unreachable (VPN down) — holding off.'; break; }
        const outcomes = targets.map((loop) => {
          const how = t.ticket ? kickTicket(loop, t.ticket, t.actor ?? '') : kickLoop(loop);
          return `${loop.name}: ${how}`;
        });
        result = outcomes.join('; ').slice(0, 200);
        reply = t.ticket
          ? `Running #${t.ticket} — ${outcomes.join(', ')}.`
          : `Waking ${outcomes.join(', ')}.`;
        break;
      }
      default:
        result = 'unknown_action';
    }
  } catch (e) {
    result = `error: ${String(e).slice(0, 120)}`;
  }

  logEvent({
    loop: t.loop && t.loop !== '*' ? t.loop : 'supervisor',
    ticket: t.ticket,
    event: 'trigger_applied',
    detail: JSON.stringify({ source: t.source, action: t.action, actor: t.actor, result }),
  });
  completeTrigger(t.id, result);
  if (reply) await ackTrigger(t, reply);               // no-op for agent handoffs
}

/** Drain intake. Runs on its own short interval so a command feels immediate,
 *  and deliberately OUTSIDE tick()'s pause/quota/network early-returns: `status`
 *  and `resume` have to work precisely when the fleet is frozen. */
let intakeBusy = false;
function drainSlackTriggers(): void {
  if (intakeBusy) return;
  intakeBusy = true;
  (async () => {
    for (const t of drainTriggers()) await applyTrigger(t);
  })()
    .catch((e) => logEvent({ loop: 'supervisor', event: 'trigger_drain_error', detail: String(e).slice(0, 200) }))
    .finally(() => { intakeBusy = false; });
}

/** One tick at a time: the network gate awaits, so ticks could otherwise overlap. */
let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await tickBody();
  } finally {
    ticking = false;
  }
}

async function tickBody(): Promise<void> {
  if (paused()) return;                                // human freeze: claim nothing
  // Machine freeze after a real subscription limit. quotaPause() auto-clears
  // itself once the stated reset time passes, so no human action is needed to
  // resume — and it is a DIFFERENT file from the human's state/PAUSE.
  const qp = quotaPause();
  if (qp) {
    if (!quotaWarned.has(`park:${qp.until}`)) {
      quotaWarned.add(`park:${qp.until}`);
      console.warn(`[quota] fleet parked until ${qp.until} (${qp.kind}) — ${qp.reason}`);
    }
    return;
  }
  // NETWORK gate. Cheap: at most one /version probe per 30s while healthy, and
  // while degraded no request at all until the backoff timer is due. Closed =>
  // dispatch NOTHING this tick. Sessions already in flight are deliberately left
  // alone: a dev agent editing its worktree is doing useful local work, and the
  // hook guards stop it from making new GitLab calls. The one alert for this
  // outage was posted at the transition (src/lib/reachability.ts) — nothing is
  // logged or posted per tick here.
  const net = await networkGate();
  if (!net.open) return;
  // Read the clock AFTER the gate: a probe can spend a few seconds, and a
  // pre-gate timestamp would judge a loop "not due" that became due while we
  // waited, costing it a whole tick.
  const now = Date.now();
  for (const loop of LOOPS) {
    if (running.has(loop.name) || draining(loop.name) || !due(loop, now)) continue;
    if (quotaBlocked(loop)) continue;
    running.add(loop.name);
    iterate(loop)
      .catch((e) => {
        heartbeat(loop.name, { ok: false, error: String(e).slice(0, 400) });
        logEvent({ loop: loop.name, event: 'scan_error', detail: String(e).slice(0, 400) });
      })
      .finally(() => running.delete(loop.name));
  }
}

/** Daily roll of logs/iterations/** — the supervisor owns those file handles. */
function rotateIterationLogs(keepDays = 14): void {
  const base = join(ROOT, 'logs', 'iterations');
  if (!existsSync(base)) return;
  const cutoff = Date.now() - keepDays * 86_400_000;
  for (const loopDir of readdirSync(base)) {
    const dir = join(base, loopDir);
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const p = join(dir, f);
      try {
        if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
      } catch { /* best effort */ }
    }
  }
}

// Auth first: a stray ANTHROPIC_API_KEY would silently route every headless
// session to metered API billing instead of the Max subscription, with no
// prompt in -p/SDK mode. Warn loudly before anything spawns.
const auth = reportAuth();
logEvent({
  loop: 'supervisor', event: 'auth_check',
  detail: JSON.stringify({
    subscription: auth.billsToSubscription,
    diverting: auth.divertingVars,              // names only, never values
    oauth_token: auth.hasOauthToken,
    login: auth.hasLoginCredential,
  }),
});
if ((process.env.ONELOOP_PROVIDER || 'claude').toLowerCase() !== 'litellm'
    && !auth.billsToSubscription && process.env.ONELOOP_REQUIRE_SUBSCRIPTION === '1') {
  console.error('[auth] ONELOOP_REQUIRE_SUBSCRIPTION=1 and subscription auth is not clean — refusing to start.');
  process.exit(2);
}

// Scheduler resolution: 1 minute. It also sets the floor on the network
// breaker's recovery poll — the 30s first rung of the backoff ladder can only
// be serviced on the next tick.
setInterval(() => { void tick().catch((e) => console.error('[supervisor] tick:', e)); }, 60_000);
setInterval(() => reapMergedWorktrees().catch(() => {}), 30 * 60_000);
setInterval(() => rotateIterationLogs(), 24 * 3600_000);
// Slack intake on its own 10s beat (one indexed SELECT when idle) so a command
// from a phone lands in seconds instead of waiting out the 1-minute scheduler.
setInterval(drainSlackTriggers, 10_000);
// Close sessions abandoned by a previous supervisor BEFORE the first tick, so
// the dashboard never shows a dead process as running work.
{
  const reaped = reapOrphanSessions();
  if (reaped) console.log(`[supervisor] reaped ${reaped} orphaned session row(s) from a previous run`);
}
void tick().catch((e) => console.error('[supervisor] tick:', e));
rotateIterationLogs();
logEvent({ loop: 'supervisor', event: 'supervisor_start', detail: String(process.pid) });
{
  const parked = ALL_LOOPS.filter((l) => !LOOPS.includes(l)).map((l) => l.name);
  console.log(`[supervisor] branches — base '${branchingConfig().base}', promotion ${promotionChain()}` +
    (branchingConfig().deployGate.enabled
      ? `; QA held until a human records a '${branchingConfig().deployGate.ref}' deploy`
      : '; deploy gate OFF'));
  if (parked.length) console.log(`[supervisor] parked loops (config/loops.json): ${parked.join(', ')}`);
  if (UNKNOWN_ENABLED.length) {
    // A typo here silently parks a loop, which looks exactly like a loop that
    // is running and finding nothing.
    console.warn(`[supervisor] config/loops.json enables unknown loop(s): ${UNKNOWN_ENABLED.join(', ')}`);
    logEvent({ loop: 'supervisor', event: 'unknown_enabled_loops', detail: UNKNOWN_ENABLED.join(',') });
  }
}
{
  const cfg = quotaConfig();
  console.log(`[supervisor] up — pid ${process.pid}, ${LOOPS.length} loops; quota ` +
    `${(cfg.windowTokens / 1e6).toFixed(1)}M weighted tok / ${cfg.windowHours}h and ` +
    `${(cfg.dayTokens / 1e6).toFixed(1)}M / day, pausing at ${cfg.pauseAtFiveHourPct}% of the ` +
    'shared 5h window so interactive work keeps its headroom');
}

// Slack intake runs INSIDE the supervisor: one process, and the queue is drained
// by the thing that fills it. startListener() resolves to mode 'off' whenever
// Slack is unavailable and never rejects, so this cannot stop the fleet booting.
void startListener()
  .then((h) => {
    console.log(`[supervisor] slack intake: ${h.mode}` +
      (h.mode === 'poll' ? ' (SLACK_APP_TOKEN_MONITOR unset — polling conversations.history)' : ''));
  })
  .catch((e) => console.warn('[supervisor] slack intake unavailable:', String(e).slice(0, 200)));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    logEvent({ loop: 'supervisor', event: 'supervisor_stop', detail: sig });
    console.log(`[supervisor] ${sig} — exiting; in-flight sessions die with their AbortControllers`);
    process.exit(0);
  });
}
