// slack/db.js — the Slack layer's handle on state/oneloop.db (better-sqlite3,
// synchronous, WAL). Creates ONLY the tables the Slack layer touches; the
// schemas are byte-identical to the canonical monitor db module from the
// execution plan, so CREATE TABLE IF NOT EXISTS makes whichever module runs
// first authoritative and the rest no-ops.
//
// CommonJS on purpose: hooks and monitor-side code in this repo are CJS and
// package.json is expected NOT to set "type": "module".
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.env.ONE_LOOP_ROOT || process.env.ONELOOP_ROOT || path.join(__dirname, '..');
try { require('dotenv').config({ path: path.join(ROOT, '.env') }); } catch (_) { /* dotenv not installed yet — env may come from the shell */ }

const Database = require('better-sqlite3');
const DB_PATH = path.join(ROOT, 'state', 'oneloop.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH, { timeout: 5000 });
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS gates (               -- every point where a HUMAN must act
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gate TEXT NOT NULL,                            -- design_review|qa_cases|merge|deploy|ws_go_ahead
  ticket INTEGER,
  requested_at TEXT NOT NULL,
  slack_ts TEXT,                                 -- ts of the button message in #oneloop-approvals
  decided_at TEXT, decision TEXT CHECK (decision IN ('approved','rejected') OR decision IS NULL),
  actor TEXT                                     -- Slack user id of the deciding human
);
CREATE TABLE IF NOT EXISTS slack_threads (
  channel    TEXT NOT NULL,
  ticket     TEXT NOT NULL,                      -- GitLab iid, e.g. '8441'
  thread_ts  TEXT NOT NULL,                      -- root message ts (also the chat.update target in feed)
  PRIMARY KEY (channel, ticket)
);
CREATE TABLE IF NOT EXISTS slack_messages (      -- approver event mirror
  channel TEXT, ts TEXT, thread_ts TEXT, user TEXT, text TEXT,
  PRIMARY KEY (channel, ts)
);`);

const getThread = db.prepare('SELECT thread_ts FROM slack_threads WHERE channel = ? AND ticket = ?');
const putThread = db.prepare('INSERT OR REPLACE INTO slack_threads (channel, ticket, thread_ts) VALUES (?, ?, ?)');
const delThread = db.prepare('DELETE FROM slack_threads WHERE channel = ? AND ticket = ?');

function openGate(gate, ticket, slack_ts = null) {
  db.prepare(`INSERT INTO gates (gate, ticket, requested_at, slack_ts)
              VALUES (?, ?, datetime('now'), ?)`).run(gate, Number(ticket), slack_ts);
}

function decideGate(gate, ticket, decision, actor, slack_ts = null) {
  db.prepare(`UPDATE gates SET decided_at = datetime('now'), decision = ?, actor = ?,
                slack_ts = COALESCE(?, slack_ts)
              WHERE gate = ? AND ticket = ? AND decided_at IS NULL`)
    .run(decision, actor, slack_ts, gate, Number(ticket));
}

// Latest decision for a gate/ticket pair — what waiting loop runners poll.
function gateDecision(gate, ticket) {
  return db.prepare(`SELECT decision, actor, decided_at FROM gates
    WHERE gate = ? AND ticket = ? AND decided_at IS NOT NULL
    ORDER BY id DESC LIMIT 1`).get(gate, Number(ticket));
}

function undecidedGates() {
  return db.prepare('SELECT * FROM gates WHERE decided_at IS NULL').all();
}

function gateByTs(slack_ts) {
  return db.prepare(`SELECT * FROM gates WHERE slack_ts = ? AND decided_at IS NULL
                     ORDER BY id DESC LIMIT 1`).get(slack_ts);
}

module.exports = {
  ROOT, db,
  getThread, putThread, delThread,
  openGate, decideGate, gateDecision, undecidedGates, gateByTs,
};
