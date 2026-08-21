/**
 * src/run-iteration.ts — wraps Agent SDK query() for one fresh session per
 * iteration: scrubbed env, hard wall-clock timeout, per-session JSONL tee,
 * SQLite session + cost bookkeeping, defensive scan parsing, worker context
 * (worktree/port/size for devloop), gate detection from the result text, and
 * the single-phase orchestrator run.
 *
 * Network: every entry point here is a no-op while the GitLab circuit breaker
 * is open (src/lib/reachability.ts). The supervisor already gates on it, but
 * these functions are exported and a partition can also open mid-scan — and an
 * Agent SDK session spawned into a network black hole is the single most
 * expensive thing this fleet can do, so the check is repeated at the door.
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { feedPickup, feedStart, feedDone, feedDeployNeeded, feedFromResult } from './lib/feed.js';
import {
  BASE_BRANCH, BASE_ENV, GITLAB_PROJECT, READONLY_DISALLOWED, ROOT,
  branchingConfig, claudeExecutablePath, mcpServersFor, resolveModel, type LoopName,
} from './config.js';
import {
  db, logEvent, openGate, cacheTicket, sessionStart, sessionEnd,
} from './lib/db.js';
import { newIdentity, otelSpawnEnv, recordIdentity } from './lib/loopid.js';
import { recordUsage, reactToRateLimit, windowUsage, quotaPause } from './lib/quota.js';
import { issueLabels, getIssue } from './lib/gitlab.js';
import { isReachable, state as networkState } from './lib/reachability.js';
import { leaseWorktree } from './lib/worktrees.js';
import type { LoopSpec, WorkItem, WorkItemCtx } from './loops/common.js';

export type { WorkItem };

export function newRunId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

interface SessionOpts {
  loop: LoopName;
  kind: 'trigger' | 'worker' | 'monitor';
  model: string;
  maxTurns: number;
  timeoutMs: number;
  prompt: string;
  systemMd: string;
  coding?: boolean;
  cwd?: string;
  disallowedTools?: string[];
  port?: number;
  ticketIid?: number;
  sizeLabel?: string;
  worktree?: string;
  /**
   * The caller's per-work-item run id. Optional so nothing else has to change:
   * runScan has no work item, so runSession mints one. Purely identity — it is
   * put on the spans and in SQLite and is never read back to make a decision.
   */
  runId?: string;
}

export interface SessionResult {
  result: string;
  /** ESTIMATE ONLY — list-rate local computation, not a charge on a subscription. */
  cost: number;
  turns: number;
  sessionId: string;
  /** Weighted tokens booked against the subscription quota by this session. */
  weightedTokens: number;
  /** True if this session tripped a subscription usage limit (fleet is now parked). */
  rateLimited: boolean;
}

/** One fresh Agent SDK session. Never resumed, never continued. */
export async function runSession(o: SessionOpts): Promise<SessionResult> {
  const ac = new AbortController();
  const killer = setTimeout(() => ac.abort(), o.timeoutMs); // hard wall-clock cap
  const logDir = join(ROOT, 'logs', 'iterations', o.loop);
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const tee = join(logDir, `${stamp}-${o.ticketIid ?? 'scan'}.jsonl`);

  // Loop identity, allocated BEFORE the spawn because LOOP_ITERATION has to be
  // on the environment the session starts with. cwd is resolved here (once) so
  // the value recorded on the span is provably the one query() was given —
  // worktrees mean it varies per worker and must never be reconstructed later.
  const cwd = o.cwd ?? ROOT;
  const runId = o.runId ?? newRunId();
  const identity = newIdentity({
    loop: o.loop, sessionKind: o.kind, ticket: o.ticketIid ?? null, cwd, runId,
  });

  let result = '';
  let cost = 0;
  let turns = 0;
  let sessionId = '';
  let weightedTokens = 0;
  let rateLimited = false;
  // Anything that might name a subscription limit. Kept small and bounded:
  // assistant frames carrying `error`, system retry frames, and the result.
  const limitSignals: unknown[] = [];
  try {
    const q = query({
      prompt: o.prompt,
      options: {
        model: o.model,
        maxTurns: o.maxTurns,
        cwd,
        // Dev/QA workers get the full Claude Code harness prompt + our loop
        // prompt; trigger scans get a plain (cheaper) system prompt.
        systemPrompt: o.coding
          ? { type: 'preset' as const, preset: 'claude_code' as const, append: o.systemMd }
          : o.systemMd,
        // Deliberate: load ~/.claude/settings.json so the guardrail hooks fire
        // inside every session. They role-gate on ONELOOP_ROLE, so interactive
        // sessions on this Mac are untouched.
        settingSources: ['user'],
        mcpServers: mcpServersFor(o.loop),
        disallowedTools: o.disallowedTools,       // READONLY_DISALLOWED for scans/orchestrator
        permissionMode: 'bypassPermissions',      // the hook layer is the real gate
        env: {
          ...BASE_ENV,                            // REPLACES subprocess env — scrubbed
          ONELOOP_HOME: ROOT,                     // hooks resolve state/ + .env from this
          ONELOOP_ROLE: o.loop,
          ONELOOP_KIND: o.kind,
          ONELOOP_TICKET_IID: o.ticketIid != null ? String(o.ticketIid) : '',
          ONELOOP_SIZE_LABEL: o.sizeLabel ?? '',
          ONELOOP_WORKTREE: o.worktree ?? '',
          // Durable loop identity. LOOP_ID is derived, not random, so the same
          // logical loop keeps the same id across supervisor restarts;
          // LOOP_ITERATION comes from the SQLite counter, so it does too.
          LOOP_ID: identity.loopId,
          LOOP_ITERATION: String(identity.iteration),
          ONELOOP_RUN_ID: identity.runId,
          // OTEL_RESOURCE_ATTRIBUTES — lands on every span this session and its
          // subagents emit. {} when telemetry is off. Placed AFTER ...BASE_ENV
          // so the per-spawn value wins over any fleet-wide default.
          ...otelSpawnEnv(identity),
          ...(o.port ? { PORT: String(o.port) } : {}),
        },
        // Spawn the INSTALLED Claude Code, not the SDK's bundled cli.js — the
        // bundled build cannot emit trace spans at all. undefined = SDK default.
        pathToClaudeCodeExecutable: claudeExecutablePath(),
        abortController: ac,
      },
    } as Parameters<typeof query>[0]);

    for await (const m of q as AsyncIterable<any>) {
      appendFileSync(tee, JSON.stringify(m) + '\n'); // full per-session message tee
      if (m.type === 'system' && m.subtype === 'init' && m.session_id && !sessionId) {
        sessionId = m.session_id;
        sessionStart({ session_id: sessionId, loop: o.loop, kind: o.kind, ticket: o.ticketIid ?? null, model: o.model });
        // The session_id only exists now, so this is the first moment the
        // identity already on the spans can be joined to a session row.
        // Best-effort inside: it must never disturb the run.
        recordIdentity(sessionId, identity, o.model);
        // apiKeySource tells us which credential the spawned CLI actually
        // resolved. Recorded (not gated on) because the enum is not documented
        // to distinguish subscription OAuth from an API key — src/lib/auth.ts
        // is the authoritative check. Never carries a secret value.
        if (m.apiKeySource) {
          logEvent({
            loop: o.loop, session_id: sessionId, event: 'auth_source',
            detail: String(m.apiKeySource).slice(0, 40),
          });
        }
      }
      // Retry frames + assistant errors are the earliest rate-limit evidence.
      // Narrow on purpose: hook_response frames carry our own gate's wording
      // ("...usage limit was hit...") in stdout, and compact/status frames
      // carry conversation text — feeding either to the detector would let the
      // fleet park itself on its own prose.
      if (m.type === 'assistant' && m.error) limitSignals.push(m);
      if (m.type === 'system' && (m.subtype === 'api_retry' || m.subtype === 'api_error')) {
        limitSignals.push(m);
      }

      if (m.type === 'result') {
        cost = m.total_cost_usd ?? 0;              // ESTIMATE ONLY on a subscription
        turns = m.num_turns ?? 0;
        sessionId = m.session_id ?? sessionId;
        result = m.subtype === 'success' ? (m.result ?? '') : '';
        limitSignals.push(m);

        // Quota accounting: the exact, always-available measurement of what
        // this fleet took out of the shared subscription windows.
        const booked = recordUsage({
          loop: o.loop, sessionId: sessionId || null, kind: o.kind,
          ticket: o.ticketIid ?? null, model: o.model, result: m,
        });
        weightedTokens = booked.weighted;

        if (sessionId) {
          sessionEnd({
            session_id: sessionId, subtype: m.subtype ?? 'unknown', turns, cost_usd: cost,
            input_tokens: booked.tokens.input_tokens,
            output_tokens: booked.tokens.output_tokens,
            cache_read_tokens: booked.tokens.cache_read_tokens,
            cache_creation_tokens: booked.tokens.cache_creation_tokens,
          });
        }
        logEvent({
          loop: o.loop,
          session_id: sessionId || null,
          ticket: o.ticketIid ?? null,
          event: 'session_end',
          cost_usd: cost,
          detail: JSON.stringify({
            subtype: m.subtype, turns, weighted_tokens: Math.round(weightedTokens),
          }),
        });
      }
    }
  } catch (e) {
    // A thrown error can also be how a limit surfaces; feed it to the detector
    // before rethrowing so the fleet parks instead of retrying on schedule.
    limitSignals.push(String(e));
    throw e;
  } finally {
    clearTimeout(killer);
    // Park the whole fleet until the window resets rather than hammering it.
    rateLimited = reactToRateLimit(o.loop, limitSignals);
  }
  return { result, cost, turns, sessionId, weightedTokens, rateLimited };
}

// ---------------------------------------------------------------------- scans

function scanSystem(loop: LoopSpec): string {
  return `You are the read-only trigger scanner for the '${loop.name}' loop of One Loop
(project ${GITLAB_PROJECT} on gitlab.arbisoft.com). You have no mutation tools. Inspect GitLab
with the read tools available, then reply with ONLY the JSON array of work items your
instructions define. No prose, no markdown fences.`;
}

/** Defensive parse: the LAST valid JSON array anywhere in the result text. */
export function parseWorkItems(text: string): WorkItem[] {
  const tryParse = (s: string): unknown[] | null => {
    try {
      const a = JSON.parse(s);
      return Array.isArray(a) ? a : null;
    } catch {
      return null;
    }
  };
  for (let start = text.lastIndexOf('['); start !== -1; start = text.lastIndexOf('[', start - 1)) {
    for (let end = text.lastIndexOf(']'); end > start; end = text.lastIndexOf(']', end - 1)) {
      const arr = tryParse(text.slice(start, end + 1));
      if (arr) {
        return (arr as any[])
          .filter((x) => x && (typeof x.iid === 'number' || /^\d+$/.test(String(x.iid))))
          .map((x) => ({
            iid: Number(x.iid),
            kind: String(x.kind ?? 'work'),
            title: x.title != null ? String(x.title).slice(0, 200) : undefined,
            hint: x.hint != null ? String(x.hint).slice(0, 400) : undefined,
          }));
      }
    }
  }
  return [];
}

/**
 * Every loop's work comes from GitLab, so a scan with the circuit open is a
 * session that can only fail. Logged once per attempt, no Slack noise: the
 * outage was announced exactly once at the transition.
 */
function networkBlocked(loop: LoopName, ticket?: number): boolean {
  if (isReachable()) return false;
  const n = networkState();
  logEvent({
    loop, ticket: ticket ?? null, event: 'skipped_network',
    detail: JSON.stringify({ circuit: n.circuit, host: n.host, since: n.since }).slice(0, 400),
  });
  return true;
}

/** Fresh Haiku scan session, structurally read-only. */
export async function runScan(loop: LoopSpec): Promise<WorkItem[]> {
  if (networkBlocked(loop.name)) return [];
  const { result, rateLimited } = await runSession({
    loop: loop.name,
    kind: 'trigger',
    model: resolveModel(loop.name, 'scan'),
    maxTurns: loop.scanMaxTurns,
    timeoutMs: loop.scanTimeoutMs,
    prompt: loop.scanPrompt,
    systemMd: scanSystem(loop),
    disallowedTools: READONLY_DISALLOWED,
  });
  // A scan that died on a usage limit produces no work: fanning workers out
  // now would be exactly the hammering the pause exists to prevent.
  if (rateLimited) return [];
  const items = parseWorkItems(result);
  // Funnel label snapshots into tickets_cache (best-effort; scans found them
  // anyway). Skipped entirely once the circuit opens — this loop is N calls,
  // each of which would sit out its full timeout during a partition.
  for (const item of items) {
    if (!isReachable()) break;
    try {
      cacheTicket(item.iid, await issueLabels(item.iid));
    } catch { /* cache is advisory */ }
  }
  // Narrate the pickup. Silent when nothing was found — see lib/feed.ts.
  await feedPickup(loop.name, items);
  return items;
}

// -------------------------------------------------------------------- workers

function slugify(s: string | undefined): string {
  const slug = (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 4)
    .join('-');
  return slug || 'work';
}

/** Detect human-gate markers in a worker's final message. */
function handleGateMarkers(loop: LoopName, iid: number, result: string): void {
  if (loop === 'designer' && /DESIGN_REVIEW_REQUESTED/.test(result)) {
    openGate('design_review', iid);
    logEvent({ loop, ticket: iid, event: 'gate_opened', detail: 'design_review' });
  }
  if (loop === 'codereview' && /MERGE_GATE_REQUESTED/.test(result)) {
    openGate('merge', iid);
    logEvent({ loop, ticket: iid, event: 'gate_opened', detail: 'merge' });
  }
  // The promotion landed and a human now has to deploy the shadow branch. This
  // event is also the clock the QA deploy gate compares against, so it is
  // written here — from the worker's own report — rather than inferred later.
  if (loop === 'devloop' && /DEPLOY_REQUESTED:/.test(result)) {
    const ref = /DEPLOY_REQUESTED:\s*([A-Za-z0-9._\-/]{1,60})/.exec(result)?.[1] ?? 'stage';
    openGate('deploy', iid);
    logEvent({ loop, ticket: iid, event: 'deploy_requested', detail: JSON.stringify({ ref }) });
  }
  if (loop === 'qa' && /MAINTENANCE_BLOCK/.test(result)) {
    logEvent({ loop, ticket: iid, event: 'maintenance_block', detail: String(iid) });
  }
}

/** Fresh tier-model worker session for one work item. */
export async function runWorker(loop: LoopSpec, item: WorkItem): Promise<void> {
  // Checked before the worktree lease: a lease taken for a session that cannot
  // push, comment, or swap a label is a port and a directory held for nothing.
  if (networkBlocked(loop.name, item.iid)) return;
  const runId = newRunId();
  const ctx: WorkItemCtx = { item, runId };

  let cwd: string | undefined;
  if (loop.name === 'devloop') {
    // The size marker is still read (reviewers use it, and the guard can fall
    // back to it) but it no longer picks the base branch: config/branching.json
    // does. In this repo everything is cut from and merged into `dev`, then
    // promoted dev -> stage -> master.
    let labels: string[] = [];
    let title = item.title;
    try {
      const issue = await getIssue(item.iid);
      labels = issue.labels;
      title = title ?? issue.title;
    } catch (e) {
      logEvent({ loop: loop.name, ticket: item.iid, event: 'issue_fetch_failed', detail: String(e) });
    }
    ctx.sizeLabel = labels.includes('Major') ? 'Major' : labels.includes('Minor') ? 'Minor' : undefined;
    ctx.baseBranch = branchingConfig().sizeRouting
      ? (ctx.sizeLabel === 'Major' ? 'dev' : 'stage')
      : BASE_BRANCH;
    const lease = leaseWorktree(item.iid, slugify(title), ctx.baseBranch);
    ctx.worktree = lease.dir;
    ctx.port = lease.port;
    ctx.branch = lease.branch;
    cwd = lease.dir;
  }

  logEvent({
    loop: loop.name, ticket: item.iid, event: 'worker_start',
    detail: JSON.stringify({ kind: item.kind, runId }),
  });
  await feedStart(loop.name, item.iid, {
    title: item.title, branch: ctx.branch, baseBranch: ctx.baseBranch,
    sizeLabel: ctx.sizeLabel, port: ctx.port,
  });

  const { result } = await runSession({
    loop: loop.name,
    kind: 'worker',
    model: resolveModel(loop.name, 'worker'),
    maxTurns: loop.maxTurns,
    timeoutMs: loop.timeoutMs,
    prompt: loop.buildPrompt(ctx),
    systemMd: loop.systemPrompt(),
    coding: loop.coding,
    cwd,
    ticketIid: item.iid,
    sizeLabel: ctx.sizeLabel,
    worktree: ctx.worktree,
    port: ctx.port,
    runId,                                   // same id the prompt's claim note carries
  });

  handleGateMarkers(loop.name, item.iid, result);
  await feedDone(loop.name, item.iid, result);
  // Ask a human to deploy. Posted separately from feedDone because it is the
  // one message in the feed that someone has to ACT on, and it must not be
  // one line inside a run summary nobody reads to the end.
  if (loop.name === 'devloop' && /DEPLOY_REQUESTED:/.test(result)) {
    await feedDeployNeeded(item.iid, result);
  }
  // BLOCKED: / HANDOFF: markers from the worker's own final message (contract in
  // src/loops/common.ts). A handoff is only ever an ACCELERATOR — it queues a
  // trigger the supervisor may refuse, and the receiving loop's next scan would
  // find the same work regardless. Advisory: never fail the iteration over it.
  try {
    await feedFromResult(loop.name, item.iid, result);
  } catch (e) {
    logEvent({
      loop: loop.name, ticket: item.iid,
      event: 'feed_marker_error', detail: String(e).slice(0, 200),
    });
  }

  // Refresh the board mirror after the worker (labels may have swapped). The
  // network can have dropped DURING the session, so re-check before spending a
  // timeout on it; the next scan repairs the mirror from GitLab truth anyway.
  if (!isReachable()) return;
  try {
    cacheTicket(item.iid, await issueLabels(item.iid));
  } catch { /* advisory */ }
}

// --------------------------------------------------------------- orchestrator

/** Best-effort post via the slack layer if it exists; otherwise no-op. */
async function tryPostToManagement(text: string): Promise<boolean> {
  try {
    const mod: any = await import(join(ROOT, 'slack', 'post.js'));
    const slackCall = mod.slackCall ?? mod.default?.slackCall;
    if (typeof slackCall === 'function' && process.env.ONELOOP_MANAGEMENT_CHANNEL) {
      await slackCall('monitor', 'chat.postMessage', {
        channel: process.env.ONELOOP_MANAGEMENT_CHANNEL,
        text,
      });
      return true;
    }
  } catch { /* slack layer not built yet — fall through */ }
  return false;
}

/** Single-phase, structurally read-only Opus monitor run. */
export async function runOrchestrator(loop: LoopSpec): Promise<void> {
  if (networkBlocked('orchestrator')) return;
  const digest = {
    heartbeats: db.prepare('SELECT * FROM heartbeats').all(),
    board: db.prepare('SELECT ticket, labels, updated_at FROM tickets_cache').all(),
    gates: db.prepare('SELECT * FROM gates WHERE decided_at IS NULL').all(),
    blockers: db.prepare('SELECT * FROM alerts WHERE resolved_at IS NULL').all(),
    // Quota, not dollars: this fleet runs on a Max subscription and shares its
    // 5h/7d windows with Hassam's own Claude Code work.
    quota: windowUsage(),
    quota_pause: quotaPause(),
    // So a report written just after an outage explains the hole in the day
    // instead of reading it as six loops that mysteriously stopped working.
    network: networkState(),
    network_events_24h: db.prepare(
      `SELECT event, ts, detail FROM events
       WHERE event IN ('network_degraded','network_recovered')
         AND ts > datetime('now','-1 day') ORDER BY ts`,
    ).all(),
    moved_24h: db.prepare(
      `SELECT ticket, detail, ts FROM events
       WHERE event='label_swap' AND ts > datetime('now','-1 day') ORDER BY ts`,
    ).all(),
  };

  // Hoisted (was inline in buildPrompt) so the run id in the prompt is the same
  // one recorded on the spans. Identical value, one binding.
  const runId = newRunId();
  const { result } = await runSession({
    loop: 'orchestrator',
    kind: 'monitor',
    model: resolveModel('orchestrator', 'worker'),
    maxTurns: loop.maxTurns,
    timeoutMs: loop.timeoutMs,
    disallowedTools: READONLY_DISALLOWED,          // structurally read-only
    systemMd: loop.systemPrompt(),
    prompt: loop.buildPrompt({
      item: { iid: 0, kind: 'report', hint: JSON.stringify(digest, null, 2) },
      runId,
    }),
    runId,
  });

  if (!result.trim()) return;

  // The RUNNER posts/persists — the agent has no write tools by design.
  const reportsDir = join(ROOT, 'state', 'orchestrator', 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const file = join(reportsDir, `${new Date().toISOString().replace(/:/g, '-')}.md`);
  writeFileSync(file, result);
  const posted = await tryPostToManagement(result);
  logEvent({
    loop: 'orchestrator', event: 'report',
    detail: JSON.stringify({ file, posted }),
  });
}
