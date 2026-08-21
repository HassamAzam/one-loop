// dashboard/db.ts — SQLite access for the One Loop monitor (plan Section 5).
// Read-mostly: the dashboard renders what the loops/hooks/supervisor wrote.
// The only table the dashboard WRITES is `alerts` (blocker dedup/backoff state).
//
// Schema is created IF NOT EXISTS so the dashboard works standalone before the
// supervisor has ever run; the DDL matches the canonical schema in the plan so
// whichever process opens the DB first produces the same tables.
//
// WAL note (from the plan): one writer at a time, busy_timeout queues a second
// writing process instead of failing with SQLITE_BUSY; readers run freely.
// Same-host filesystem only — WAL breaks on network filesystems.

import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT =
  process.env.ONELOOP_ROOT || process.env.ONE_LOOP_ROOT ||
  (fs.existsSync(path.join(__dirname, '..', 'config'))
    ? path.resolve(__dirname, '..')
    : path.join(os.homedir(), 'Documents', 'one-loop'));
export const DB_PATH = path.join(ROOT, 'state', 'oneloop.db');

/** Tiny dependency-free .env loader. Never overrides values already in the
 *  environment. Values stay in-process; nothing is ever printed. */
export function loadEnv(file: string = path.join(ROOT, '.env')): void {
  let txt: string;
  try {
    txt = fs.readFileSync(file, 'utf8');
  } catch {
    return; // no .env yet — fine
  }
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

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
  event      TEXT NOT NULL,          -- session_start|pre_tool|post_tool|stop|session_end|
                                     --   label_swap|guard_deny|injection_flag|maintenance_block|...
  tool       TEXT,
  detail     TEXT,                   -- JSON blob, truncated to 400 chars
  cost_usd   REAL                    -- only on session_end rows (written by supervisor)
);
CREATE INDEX IF NOT EXISTS idx_events_ts        ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_loop_ts   ON events(loop, ts);
CREATE INDEX IF NOT EXISTS idx_events_ticket_ts ON events(ticket, ts);
CREATE INDEX IF NOT EXISTS idx_events_session   ON events(session_id);

CREATE TABLE IF NOT EXISTS sessions (            -- one row per Agent SDK session (supervisor-written)
  session_id            TEXT PRIMARY KEY,
  loop                  TEXT NOT NULL,
  agent                 TEXT,                    -- persona/worker identity, e.g. 'devloop:worker', 'pm:trigger'
  kind                  TEXT,                    -- trigger|worker|monitor
  ticket                INTEGER,
  model                 TEXT,                    -- model id actually used (config/models.json tier)
  started_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at              TEXT,                    -- NULL while running
  subtype               TEXT,                    -- success | error_* from the SDK result message
  turns                 INTEGER DEFAULT 0,       -- updated live by the supervisor stream tee
  input_tokens          INTEGER DEFAULT 0,
  output_tokens         INTEGER DEFAULT 0,
  cache_read_tokens     INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cost_usd              REAL DEFAULT 0           -- live estimate; final = total_cost_usd on result
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_loop    ON sessions(loop, started_at);

-- Durable loop identity. MIRRORED VERBATIM from LOOP_IDENTITY_DDL in
-- src/lib/loopid.ts (which is what actually populates them) so the dashboard
-- can open the DB first on a clean machine and still find the tables. Change
-- one, change the other — scripts/verify-schema.mjs compares them.
--   loop_iterations  LOOP_ID -> monotonic spawn counter, survives restarts
--   session_identity session_id -> loop id/iteration/run id/cwd, i.e. the join
--                    from an OTLP span's resource attributes to a session row
--                    and from there to its archived transcript
CREATE TABLE IF NOT EXISTS loop_iterations (
  loop_id    TEXT PRIMARY KEY,
  n          INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_identity (
  session_id   TEXT PRIMARY KEY,
  loop_id      TEXT NOT NULL,
  iteration    INTEGER NOT NULL,
  loop_name    TEXT NOT NULL,
  loop_kind    TEXT NOT NULL,
  session_kind TEXT,
  run_id       TEXT,
  ticket       INTEGER,
  cwd          TEXT,
  model        TEXT,
  started_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_session_identity_loop ON session_identity(loop_id, iteration);
CREATE INDEX IF NOT EXISTS idx_session_identity_run  ON session_identity(run_id);

CREATE TABLE IF NOT EXISTS quota_usage (         -- subscription quota ledger (src/lib/quota.ts)
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  loop                  TEXT NOT NULL,
  session_id            TEXT,
  kind                  TEXT,                    -- trigger|worker|monitor
  ticket                INTEGER,
  model                 TEXT,
  input_tokens          INTEGER DEFAULT 0,
  output_tokens         INTEGER DEFAULT 0,
  cache_read_tokens     INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  weighted_tokens       REAL    DEFAULT 0,       -- input-token-equivalents; what the gate compares
  cost_usd_estimate     REAL    DEFAULT 0        -- list-rate ESTIMATE, never a real charge
);
CREATE INDEX IF NOT EXISTS idx_quota_ts   ON quota_usage(ts);
CREATE INDEX IF NOT EXISTS idx_quota_loop ON quota_usage(loop, ts);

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
  slack_ts TEXT,
  decided_at TEXT, decision TEXT CHECK (decision IN ('approved','rejected') OR decision IS NULL),
  actor TEXT
);
CREATE TABLE IF NOT EXISTS heartbeats (
  loop TEXT PRIMARY KEY, last_run TEXT, last_ok TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS alerts (  -- blocker dedup + backoff memory (dashboard/blockers.ts writes this)
  rule TEXT NOT NULL, key TEXT NOT NULL,
  first_fired_at TEXT, last_fired_at TEXT,
  fire_count INTEGER DEFAULT 0, fires_today INTEGER DEFAULT 0, day TEXT,
  resolved_at TEXT,
  PRIMARY KEY (rule, key)
);
CREATE TABLE IF NOT EXISTS slack_threads (
  channel    TEXT NOT NULL,
  ticket     TEXT NOT NULL,
  thread_ts  TEXT NOT NULL,
  PRIMARY KEY (channel, ticket)
);
CREATE TABLE IF NOT EXISTS slack_messages (
  channel TEXT, ts TEXT, thread_ts TEXT, user TEXT, text TEXT,
  PRIMARY KEY (channel, ts)
);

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

/** Parse a DB timestamp to epoch ms. SQLite's datetime('now') emits naive
 *  UTC ("YYYY-MM-DD HH:MM:SS") which Date.parse would treat as LOCAL time —
 *  off by the UTC offset (5 h here). Writers vary (some use toISOString(),
 *  some strftime with Z, some datetime('now')), so normalize: a timestamp
 *  with no zone marker is assumed UTC. */
export function parseTs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  let s = String(ts).trim().replace(' ', 'T');
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  return Date.parse(s);
}

/** Defensive query: another agent owns the writers, so a schema drift must
 *  degrade a pane to empty, never crash the monitor. */
export function rows<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  try {
    return db.prepare(sql).all(...(params as [])) as T[];
  } catch {
    return [];
  }
}

/** Defensive single-row query. */
export function row<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
  try {
    return db.prepare(sql).get(...(params as [])) as T | undefined;
  } catch {
    return undefined;
  }
}

/** Read a JSON config file; missing/broken file degrades to the fallback. */
export function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
