/**
 * src/supervisor.ts — the One Loop scheduler. One long-lived process:
 *   - cadence per loop (PM hourly, worker loops every 5 min, orchestrator 3h)
 *   - per-loop semaphores (designer 5, codereview 10, devloop 3, qa 2, else 1)
 *   - PAUSE (human) / PAUSE-QUOTA (machine, auto-clearing) / DRAIN-<loop>
 *   - subscription QUOTA gates: rolling-window + daily weighted-token ceilings
 *     per loop and fleet-wide, plus the reserve held back for Hassam's own
 *     interactive Claude Code (see src/lib/quota.ts — dollars are NOT the
 *     constraint on a Max subscription)
 *   - heartbeats + events into state/oneloop.db
 *   - one fresh Agent SDK query() per iteration via run-iteration.ts
 *   - worktree reaper (30 min) + iteration-log rotation (daily, keep 14 days)
 *
 * The supervisor — not the model — enforces concurrency, and never runs two
 * workers on one ticket (inFlight keyed by loop:iid). Durable state lives in
 * GitLab labels/branches/MRs, so a crashed session is repaired by the next
 * scan from GitLab truth.
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.js';
import { logEvent, heartbeat } from './lib/db.js';
import { reportAuth } from './lib/auth.js';
import { quotaConfig, quotaPause, shouldPause, windowUsage } from './lib/quota.js';
import { reapMergedWorktrees } from './lib/worktrees.js';
import { runScan, runWorker, runOrchestrator, type WorkItem } from './run-iteration.js';
import { LOOPS, type LoopSpec } from './loops/index.js';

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

/** state/PAUSE is the HUMAN kill switch. Nothing in this process ever creates
 *  or removes it — the machine-set quota park is a separate, auto-clearing
 *  file (state/PAUSE-QUOTA) so the two can never be confused. */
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

async function iterate(loop: LoopSpec): Promise<void> {
  lastRun[loop.name] = Date.now();
  writeFileSync(lastRunFile, JSON.stringify(lastRun, null, 2));

  if (loop.singlePhase) {                              // orchestrator: no scan, no fan-out
    await runOrchestrator(loop);
    heartbeat(loop.name);
    return;
  }

  const items: WorkItem[] = await runScan(loop);       // fresh Haiku session, read-only
  heartbeat(loop.name);
  logEvent({
    loop: loop.name, event: 'scan',
    detail: JSON.stringify({ found: items.map((i) => i.iid) }),
  });

  for (const item of items) {
    const key = `${loop.name}:${item.iid}`;
    // Re-checked per item: a long scan can straddle a quota park, and each
    // worker is a fresh session drawing on the same shared windows.
    if (inFlight.has(key) || paused() || draining(loop.name) || quotaBlocked(loop)) continue;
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

function tick(): void {
  const now = Date.now();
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
if (!auth.billsToSubscription && process.env.ONELOOP_REQUIRE_SUBSCRIPTION === '1') {
  console.error('[auth] ONELOOP_REQUIRE_SUBSCRIPTION=1 and subscription auth is not clean — refusing to start.');
  process.exit(2);
}

setInterval(tick, 60_000);                             // scheduler resolution: 1 minute
setInterval(() => reapMergedWorktrees().catch(() => {}), 30 * 60_000);
setInterval(() => rotateIterationLogs(), 24 * 3600_000);
tick();
rotateIterationLogs();
logEvent({ loop: 'supervisor', event: 'supervisor_start', detail: String(process.pid) });
{
  const cfg = quotaConfig();
  console.log(`[supervisor] up — pid ${process.pid}, ${LOOPS.length} loops; quota ` +
    `${(cfg.windowTokens / 1e6).toFixed(1)}M weighted tok / ${cfg.windowHours}h and ` +
    `${(cfg.dayTokens / 1e6).toFixed(1)}M / day, pausing at ${cfg.pauseAtFiveHourPct}% of the ` +
    'shared 5h window so interactive work keeps its headroom');
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    logEvent({ loop: 'supervisor', event: 'supervisor_stop', detail: sig });
    console.log(`[supervisor] ${sig} — exiting; in-flight sessions die with their AbortControllers`);
    process.exit(0);
  });
}
