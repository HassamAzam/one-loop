/**
 * src/lib/db.ts — better-sqlite3 helpers for state/oneloop.db.
 *
 * Synchronous by design: hooks and the supervisor must write fast and exit.
 * WAL serializes writers; busy_timeout queues concurrent writing processes
 * (the dashboard's monitor process opens the same file read-mostly).
 *
 * Schema matches the plan: events, tickets_cache, gates, heartbeats, alerts,
 * slack_threads, slack_messages — plus a sessions table recording one row per
 * Agent SDK session (model, timings, cost, turns).
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from '../config.js';

const DB_PATH = join(ROOT, 'state', 'oneloop.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH, { timeout: 5000 });
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  loop       TEXT NOT NULL,          -- pm|designer|devloop|codereview|qa|automation|orchestrator|supervisor
  session_id TEXT,
  ticket     INTEGER,                -- GitLab issue iid in arbisoft/erp
  event      TEXT NOT NULL,          -- session_start|pre_tool|post_tool|stop|session_end|scan|
                                     --   label_swap|guard_deny|injection_flag|maintenance_block|...
  tool       TEXT,
  detail     TEXT,                   -- JSON blob, truncated to 400 chars
  cost_usd   REAL                    -- only on session_end rows (written by supervisor)
);
CREATE INDEX IF NOT EXISTS idx_events_ts        ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_loop_ts   ON events(loop, ts);
CREATE INDEX IF NOT EXISTS idx_events_ticket_ts ON events(ticket, ts);
CREATE INDEX IF NOT EXISTS idx_events_session   ON events(session_id);

CREATE TABLE IF NOT EXISTS tickets_cache (
  ticket     INTEGER PRIMARY KEY,
  labels     TEXT NOT NULL,          -- comma-joined; updated_at only bumps when the set CHANGES,
  updated_at TEXT NOT NULL           --   so (now - updated_at) = time in current workflow state
);
CREATE TABLE IF NOT EXISTS gates (   -- every point where a HUMAN must act
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gate TEXT NOT NULL,                -- design_review|qa_cases|merge|deploy|ws_go_ahead
  ticket INTEGER,
  requested_at TEXT NOT NULL,
  slack_ts TEXT,                     -- ts of the button message in #oneloop-approvals
  decided_at TEXT, decision TEXT CHECK (decision IN ('approved','rejected') OR decision IS NULL),
  actor TEXT                         -- Slack user id of the deciding human
);
CREATE TABLE IF NOT EXISTS heartbeats (
  loop TEXT PRIMARY KEY, last_run TEXT, last_ok TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS alerts (  -- blocker dedup + backoff memory
  rule TEXT NOT NULL, key TEXT NOT NULL,
  first_fired_at TEXT, last_fired_at TEXT,
  fire_count INTEGER DEFAULT 0, fires_today INTEGER DEFAULT 0, day TEXT,
  resolved_at TEXT,
  PRIMARY KEY (rule, key)
);
CREATE TABLE IF NOT EXISTS slack_threads (
  channel    TEXT NOT NULL,
  ticket     TEXT NOT NULL,          -- GitLab iid, e.g. '8441'
  thread_ts  TEXT NOT NULL,          -- root message ts (also the chat.update target in feed)
  PRIMARY KEY (channel, ticket)
);
CREATE TABLE IF NOT EXISTS slack_messages (        -- approver.js event mirror
  channel TEXT, ts TEXT, thread_ts TEXT, user TEXT, text TEXT,
  PRIMARY KEY (channel, ts)
);
CREATE TABLE IF NOT EXISTS sessions (              -- one row per Agent SDK session
  session_id            TEXT PRIMARY KEY,
  loop                  TEXT NOT NULL,
  agent                 TEXT,                      -- persona/worker identity, e.g. 'devloop:worker'
  kind                  TEXT,                      -- trigger|worker|monitor
  ticket                INTEGER,
  model                 TEXT,
  started_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at              TEXT,                      -- NULL while running
  subtype               TEXT,                      -- success | error_* from the SDK result message
  turns                 INTEGER DEFAULT 0,
  input_tokens          INTEGER DEFAULT 0,
  output_tokens         INTEGER DEFAULT 0,
  cache_read_tokens     INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cost_usd              REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_loop    ON sessions(loop, started_at);

CREATE TABLE IF NOT EXISTS quota_usage (           -- subscription quota ledger (src/lib/quota.ts)
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  loop                  TEXT NOT NULL,
  session_id            TEXT,
  kind                  TEXT,
  ticket                INTEGER,
  model                 TEXT,
  input_tokens          INTEGER DEFAULT 0,
  output_tokens         INTEGER DEFAULT 0,
  cache_read_tokens     INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  weighted_tokens       REAL    DEFAULT 0,         -- the quantity the gate compares to caps
  cost_usd_estimate     REAL    DEFAULT 0          -- list-rate estimate, NOT a charge
);
CREATE INDEX IF NOT EXISTS idx_quota_ts   ON quota_usage(ts);
CREATE INDEX IF NOT EXISTS idx_quota_loop ON quota_usage(loop, ts);

CREATE TABLE IF NOT EXISTS trigger_queue (         -- Slack intake (slack/listener.ts)
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source     TEXT NOT NULL,          -- slack_command | slack_handoff | local_handoff
  dedupe_key TEXT NOT NULL UNIQUE,   -- 'slack:<channel>:<ts>' — the replay guard
  action     TEXT NOT NULL,          -- run | status | pause | resume | deployed
  loop       TEXT,                   -- canonical loop name, '*' for the fleet, or NULL
  ticket     INTEGER,
  ref        TEXT,                   -- branch a 'deployed' command names (stage|master)
  actor      TEXT,                   -- Slack user id (human) or originating loop name
  channel    TEXT,                   -- where it came from, so the ack lands in the right place
  ts         TEXT,                   -- message ts, used as the ack's thread_ts
  claimed_at TEXT,                   -- set when the supervisor takes the row
  done_at    TEXT,
  result     TEXT
);
CREATE INDEX IF NOT EXISTS idx_trigger_pending ON trigger_queue(claimed_at, id);
CREATE INDEX IF NOT EXISTS idx_trigger_actor   ON trigger_queue(actor, created_at);

CREATE TABLE IF NOT EXISTS slack_cursors (         -- poll high-water marks (slack/listener.ts)
  channel    TEXT PRIMARY KEY,       -- Slack channel id
  last_ts    TEXT NOT NULL,          -- newest message ts already processed
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deploys (               -- human "I deployed it" record (src/lib/deploys.ts)
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ref    TEXT NOT NULL,              -- shadow branch that went out: stage | master
  ticket INTEGER,                    -- NULL = whole-branch deploy (the normal case)
  actor  TEXT,                       -- Slack user id, or 'dashboard'
  source TEXT                        -- slack | dashboard | cli
);
CREATE INDEX IF NOT EXISTS idx_deploys_ref_at ON deploys(ref, at);
`);

export interface EventRow {
  loop: string;
  session_id?: string | null;
  ticket?: number | null;
  event: string;
  tool?: string | null;
  detail?: string | null;
  cost_usd?: number | null;
}

export function logEvent(e: EventRow): void {
  db.prepare(
    `INSERT INTO events (loop, session_id, ticket, event, tool, detail, cost_usd)
     VALUES (@loop, @session_id, @ticket, @event, @tool, @detail, @cost_usd)`,
  ).run({
    session_id: null, ticket: null, tool: null, cost_usd: null,
    ...e,
    detail: e.detail != null ? String(e.detail).slice(0, 400) : null,
  });
}

export function heartbeat(loop: string, opts: { ok?: boolean; error?: string | null } = {}): void {
  const { ok = true, error = null } = opts;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO heartbeats (loop, last_run, last_ok, last_error) VALUES (?, ?, ?, ?)
     ON CONFLICT(loop) DO UPDATE SET last_run = excluded.last_run,
       last_ok = COALESCE(excluded.last_ok, heartbeats.last_ok),
       last_error = excluded.last_error`,
  ).run(loop, now, ok ? now : null, error);
}

/** Cache a ticket's label set; updated_at bumps only when the set changes. */
export function cacheTicket(ticket: number, labels: string[]): void {
  const csv = labels.join(',');
  const cur = db.prepare('SELECT labels FROM tickets_cache WHERE ticket = ?').get(ticket) as
    | { labels: string } | undefined;
  if (cur && cur.labels === csv) return;
  db.prepare(
    `INSERT INTO tickets_cache (ticket, labels, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(ticket) DO UPDATE SET labels = excluded.labels, updated_at = excluded.updated_at`,
  ).run(ticket, csv);
}

export function openGate(gate: string, ticket: number | null, slack_ts: string | null = null): void {
  db.prepare(
    `INSERT INTO gates (gate, ticket, requested_at, slack_ts) VALUES (?, ?, datetime('now'), ?)`,
  ).run(gate, ticket, slack_ts);
}

export function decideGate(
  gate: string, ticket: number | null, decision: 'approved' | 'rejected',
  actor: string, slack_ts: string | null = null,
): void {
  db.prepare(
    `UPDATE gates SET decided_at = datetime('now'), decision = ?, actor = ?,
       slack_ts = COALESCE(?, slack_ts)
     WHERE gate = ? AND ticket = ? AND decided_at IS NULL`,
  ).run(decision, actor, slack_ts, gate, ticket);
}

/**
 * Local list-rate cost ESTIMATE for today across all loops. Not a bill: on a
 * Max/Pro subscription nothing here is charged. Retained for the dashboard's
 * labelled secondary figure only — quota enforcement lives in src/lib/quota.ts.
 */
export function todaySpendEstimate(): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(cost_usd), 0) usd FROM events
     WHERE cost_usd IS NOT NULL AND date(ts, 'localtime') = date('now', 'localtime')`,
  ).get() as { usd: number };
  return row.usd;
}

export function sessionStart(o: {
  session_id: string; loop: string; kind: string; ticket?: number | null; model: string;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO sessions (session_id, loop, kind, ticket, model, started_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`,
  ).run(o.session_id, o.loop, o.kind, o.ticket ?? null, o.model);
}

/**
 * Close out a session row. Token columns were previously left at 0 (nothing
 * ever wrote them), which made the dashboard's per-agent token pane blank —
 * they are now filled from the SDK result message, and are the same numbers
 * quota.ts weighs and gates on.
 */
/**
 * Close out sessions that no supervisor is running any more.
 *
 * A session row is opened when a query() starts and closed when it ends — so a
 * supervisor that is killed (Ctrl-C, a restart, a crash) leaves every in-flight
 * session open forever. Those rows are indistinguishable from live work in the
 * dashboard: after a day of restarts the monitor claimed 11 running sessions
 * when the true answer was zero, and every one of them showed "no context
 * sample" because the process behind it had been dead for hours.
 *
 * Called at supervisor startup. Anything still open that began BEFORE this
 * process did cannot belong to it, so it is marked 'orphaned' rather than
 * deleted — the token and turn figures already recorded stay in the ledger,
 * and the event row leaves a trace of how much was orphaned.
 *
 * Returns the number of rows closed.
 */
export function reapOrphanSessions(): number {
  const orphans = db.prepare(
    `SELECT session_id, loop, ticket FROM sessions WHERE ended_at IS NULL`,
  ).all() as { session_id: string; loop: string; ticket: number | null }[];
  if (!orphans.length) return 0;

  db.prepare(
    `UPDATE sessions SET ended_at = datetime('now'), subtype = 'orphaned'
     WHERE ended_at IS NULL`,
  ).run();

  logEvent({
    loop: 'supervisor', event: 'sessions_reaped',
    detail: JSON.stringify({
      count: orphans.length,
      loops: [...new Set(orphans.map((o) => o.loop))],
      note: 'left open by a previous supervisor; no process behind them',
    }),
  });
  return orphans.length;
}

export function sessionEnd(o: {
  session_id: string; subtype: string; turns: number; cost_usd: number;
  input_tokens?: number; output_tokens?: number;
  cache_read_tokens?: number; cache_creation_tokens?: number;
}): void {
  db.prepare(
    `UPDATE sessions SET ended_at = datetime('now'), subtype = ?, turns = ?, cost_usd = ?,
       input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_creation_tokens = ?
     WHERE session_id = ?`,
  ).run(
    o.subtype, o.turns, o.cost_usd,
    o.input_tokens ?? 0, o.output_tokens ?? 0,
    o.cache_read_tokens ?? 0, o.cache_creation_tokens ?? 0,
    o.session_id,
  );
}
