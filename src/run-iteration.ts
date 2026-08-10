/**
 * src/run-iteration.ts — wraps Agent SDK query() for one fresh session per
 * iteration: scrubbed env, hard wall-clock timeout, per-session JSONL tee,
 * SQLite session + cost bookkeeping, defensive scan parsing, worker context
 * (worktree/port/size for devloop), gate detection from the result text, and
 * the single-phase orchestrator run.
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  BASE_ENV, READONLY_DISALLOWED, ROOT, mcpServersFor, resolveModel, type LoopName,
} from './config.js';
import {
  db, logEvent, openGate, cacheTicket, sessionStart, sessionEnd,
} from './lib/db.js';
import { issueLabels, getIssue } from './lib/gitlab.js';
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
}

export interface SessionResult { result: string; cost: number; turns: number; sessionId: string }

/** One fresh Agent SDK session. Never resumed, never continued. */
export async function runSession(o: SessionOpts): Promise<SessionResult> {
  const ac = new AbortController();
  const killer = setTimeout(() => ac.abort(), o.timeoutMs); // hard wall-clock cap
  const logDir = join(ROOT, 'logs', 'iterations', o.loop);
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const tee = join(logDir, `${stamp}-${o.ticketIid ?? 'scan'}.jsonl`);

  let result = '';
  let cost = 0;
  let turns = 0;
  let sessionId = '';
  try {
    const q = query({
      prompt: o.prompt,
      options: {
        model: o.model,
        maxTurns: o.maxTurns,
        cwd: o.cwd ?? ROOT,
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
          ONELOOP_DAILY_CAP_USD: process.env.ONELOOP_DAILY_CAP_USD ?? '25',
          ...(o.port ? { PORT: String(o.port) } : {}),
        },
        abortController: ac,
      },
    } as Parameters<typeof query>[0]);

    for await (const m of q as AsyncIterable<any>) {
      appendFileSync(tee, JSON.stringify(m) + '\n'); // full per-session message tee
      if (m.type === 'system' && m.subtype === 'init' && m.session_id && !sessionId) {
        sessionId = m.session_id;
        sessionStart({ session_id: sessionId, loop: o.loop, kind: o.kind, ticket: o.ticketIid ?? null, model: o.model });
      }
      if (m.type === 'result') {
        cost = m.total_cost_usd ?? 0;
        turns = m.num_turns ?? 0;
        sessionId = m.session_id ?? sessionId;
        result = m.subtype === 'success' ? (m.result ?? '') : '';
        if (sessionId) {
          sessionEnd({ session_id: sessionId, subtype: m.subtype ?? 'unknown', turns, cost_usd: cost });
        }
        logEvent({
          loop: o.loop,
          session_id: sessionId || null,
          ticket: o.ticketIid ?? null,
          event: 'session_end',
          cost_usd: cost,
          detail: JSON.stringify({ subtype: m.subtype, turns }),
        });
      }
    }
  } finally {
    clearTimeout(killer);
  }
  return { result, cost, turns, sessionId };
}

// ---------------------------------------------------------------------- scans

function scanSystem(loop: LoopSpec): string {
  return `You are the read-only trigger scanner for the '${loop.name}' loop of One Loop
(project arbisoft/erp on gitlab.arbisoft.com). You have no mutation tools. Inspect GitLab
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

/** Fresh Haiku scan session, structurally read-only. */
export async function runScan(loop: LoopSpec): Promise<WorkItem[]> {
  const { result } = await runSession({
    loop: loop.name,
    kind: 'trigger',
    model: resolveModel(loop.name, 'scan'),
    maxTurns: loop.scanMaxTurns,
    timeoutMs: loop.scanTimeoutMs,
    prompt: loop.scanPrompt,
    systemMd: scanSystem(loop),
    disallowedTools: READONLY_DISALLOWED,
  });
  const items = parseWorkItems(result);
  // Funnel label snapshots into tickets_cache (best-effort; scans found them anyway).
  for (const item of items) {
    try {
      cacheTicket(item.iid, await issueLabels(item.iid));
    } catch { /* cache is advisory */ }
  }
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
  if (loop === 'qa' && /MAINTENANCE_BLOCK/.test(result)) {
    logEvent({ loop, ticket: iid, event: 'maintenance_block', detail: String(iid) });
  }
}

/** Fresh tier-model worker session for one work item. */
export async function runWorker(loop: LoopSpec, item: WorkItem): Promise<void> {
  const runId = newRunId();
  const ctx: WorkItemCtx = { item, runId };

  let cwd: string | undefined;
  if (loop.name === 'devloop') {
    // Size marker decides the base branch: Minor -> stage, Major -> dev.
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
    ctx.baseBranch = ctx.sizeLabel === 'Major' ? 'dev' : 'stage';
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
  });

  handleGateMarkers(loop.name, item.iid, result);

  // Refresh the board mirror after the worker (labels may have swapped).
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
  const digest = {
    heartbeats: db.prepare('SELECT * FROM heartbeats').all(),
    board: db.prepare('SELECT ticket, labels, updated_at FROM tickets_cache').all(),
    gates: db.prepare('SELECT * FROM gates WHERE decided_at IS NULL').all(),
    blockers: db.prepare('SELECT * FROM alerts WHERE resolved_at IS NULL').all(),
    spend: db.prepare(
      `SELECT loop, ROUND(SUM(cost_usd),2) usd FROM events
       WHERE cost_usd IS NOT NULL AND date(ts)=date('now','localtime') GROUP BY loop`,
    ).all(),
    moved_24h: db.prepare(
      `SELECT ticket, detail, ts FROM events
       WHERE event='label_swap' AND ts > datetime('now','-1 day') ORDER BY ts`,
    ).all(),
  };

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
      runId: newRunId(),
    }),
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
