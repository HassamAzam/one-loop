'use strict';
/**
 * Shared helpers for One Loop guardrail hooks.
 *
 * Dependency-free by design: node: builtins + the `sqlite3` CLI (ships with
 * macOS). If the CLI write fails for any reason, events fall back to a JSON
 * append log (state/events-fallback.jsonl) so nothing is lost silently.
 *
 * Contract invariants (fact-checked in the execution plan):
 *   - exit 0 with EMPTY stdout never blocks anything.
 *   - PreToolUse denies are exit 0 + stdout JSON:
 *       {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *        "permissionDecision":"deny","permissionDecisionReason":"..."}}
 *   - Hooks are fail-open on internal errors, but the failure is LOGGED
 *     (state/hook-errors.log) -- a broken hook must never crash a session.
 *
 * Env vars read (never written): ONELOOP_HOME, ONELOOP_ROLE,
 * ONELOOP_TICKET_IID, ONELOOP_GITLAB_TOKEN, GITLAB_READ_TOKEN, GITLAB_TOKEN,
 * ONELOOP_GITLAB_HOST, ONELOOP_GITLAB_PROJECT. Token fallback: parse the
 * mode-600 <ONELOOP_HOME>/.env for GITLAB_READ_TOKEN= / GITLAB_TOKEN=
 * (session env is scrubbed; hooks read the file directly).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { spawnSync } = require('node:child_process');

const ONELOOP = process.env.ONELOOP_HOME ||
  path.join(os.homedir(), 'Documents', 'one-loop');
const STATE = path.join(ONELOOP, 'state');
const DB = path.join(STATE, 'oneloop.db');
const PAUSE = path.join(STATE, 'PAUSE');
const FALLBACK_LOG = path.join(STATE, 'events-fallback.jsonl');
const ERROR_LOG = path.join(STATE, 'hook-errors.log');

// ---------------------------------------------------------------- role gate
function role() { return process.env.ONELOOP_ROLE || ''; }

/** Accept both short (task-spec) and long (plan) role spellings. */
function canonicalRole(r) {
  const aliases = { dev: 'devloop', review: 'codereview' };
  return aliases[r] || r;
}

/** Hooks are installed user-wide; instantly no-op for Hassam's own sessions. */
function bailIfNotOneloop() {
  if (!role()) process.exit(0);
}

// ---------------------------------------------------------------- stdin/out
function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch (_) {
    return {};
  }
}

/** Synchronous stdout write that survives an immediate process.exit. */
function emit(obj) {
  try { fs.writeSync(1, JSON.stringify(obj) + '\n'); } catch (_) { /* noop */ }
}

// ------------------------------------------------------------- failure log
function logFailure(where, err) {
  try {
    fs.mkdirSync(STATE, { recursive: true });
    const line = `${new Date().toISOString()} [${role() || 'no-role'}] ${where}: ` +
      `${err && err.message ? err.message : String(err)}\n`;
    fs.appendFileSync(ERROR_LOG, line);
  } catch (_) { /* last resort: swallow -- never crash the session */ }
}

// ------------------------------------------------------------ event feed
const EVENTS_DDL =
  "CREATE TABLE IF NOT EXISTS events (" +
  "id INTEGER PRIMARY KEY AUTOINCREMENT," +
  "ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))," +
  "loop TEXT NOT NULL, session_id TEXT, ticket INTEGER," +
  "event TEXT NOT NULL, tool TEXT, detail TEXT, cost_usd REAL);";

function sq(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

/**
 * Append one row to state/oneloop.db events table (schema owned by the
 * monitor; DDL here is IF NOT EXISTS so hooks work before first --init).
 * WAL + busy_timeout serialize concurrent writers. Monitoring must never
 * break a guard: on any failure, fall back to a JSONL append and log it.
 */
function feed(event, detail, opts) {
  const o = opts || {};
  const row = {
    loop: role() || 'unknown',
    session_id: o.sessionId || null,
    ticket: process.env.ONELOOP_TICKET_IID
      ? Number(process.env.ONELOOP_TICKET_IID) : null,
    event,
    tool: o.tool || null,
    detail: detail === null || detail === undefined
      ? null : JSON.stringify(detail).slice(0, 400),
    cost_usd: typeof o.costUsd === 'number' ? o.costUsd : null,
  };
  try {
    fs.mkdirSync(STATE, { recursive: true });
    const sql =
      'PRAGMA busy_timeout=5000;\n' + EVENTS_DDL + '\n' +
      'INSERT INTO events (loop, session_id, ticket, event, tool, detail, cost_usd) VALUES (' +
      [sq(row.loop), sq(row.session_id), sq(row.ticket), sq(row.event),
       sq(row.tool), sq(row.detail), sq(row.cost_usd)].join(', ') + ');\n';
    const res = spawnSync('sqlite3', [DB], { input: sql, timeout: 5000, encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      throw res.error || new Error('sqlite3 exit ' + res.status + ': ' +
        String(res.stderr || '').slice(0, 200));
    }
  } catch (err) {
    logFailure('feed(' + event + ')', err);
    try {
      fs.mkdirSync(STATE, { recursive: true });
      fs.appendFileSync(FALLBACK_LOG,
        JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
    } catch (err2) {
      logFailure('feed-fallback(' + event + ')', err2);
    }
  }
}

/** Read-only query against the events DB via the sqlite3 CLI. null on failure. */
function dbQueryOne(sql) {
  try {
    if (!fs.existsSync(DB)) return null;
    const res = spawnSync('sqlite3', ['-readonly', DB, sql],
      { timeout: 5000, encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      throw res.error || new Error('sqlite3 exit ' + res.status + ': ' +
        String(res.stderr || '').slice(0, 200));
    }
    return String(res.stdout || '').trim();
  } catch (err) {
    logFailure('dbQueryOne', err);
    return null;
  }
}

// -------------------------------------------------------------- deny/allow
/**
 * PreToolUse deny: exit 0 + stdout JSON (Claude Code parses stdout JSON on
 * exit 0 and honors the deny). The reason is fed back to the model, so it
 * doubles as in-context teaching.
 */
function deny(reason, opts) {
  const o = opts || {};
  const detail = { reason };
  for (const k of Object.keys(o)) if (k !== 'tool') detail[k] = o[k];
  feed('guard_deny', detail, { tool: o.tool || null });
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
  process.exit(0);
}

function allow() { process.exit(0); }   // empty stdout on exit 0 = allow unchanged

// ------------------------------------------------------------- pause check
const SIDE_EFFECT_PREFIXES = [
  'mcp__gitlab__create', 'mcp__gitlab__update', 'mcp__gitlab__delete',
  'mcp__gitlab__merge', 'mcp__gitlab__push', 'mcp__gitlab__protect',
  'mcp__gitlab__unprotect', 'mcp__gitlab__approve', 'mcp__gitlab__publish',
  'mcp__gitlab__resolve', 'mcp__gitlab__upload', 'mcp__gitlab__mark',
  'Bash', 'Write', 'Edit', 'NotebookEdit',
];

function isSideEffect(tool) {
  const t = String(tool || '');
  return SIDE_EFFECT_PREFIXES.some((p) => t.startsWith(p));
}

/** state/PAUSE freezes side-effectful calls even mid-session, safely. */
function pauseCheck(tool) {
  try {
    if (fs.existsSync(PAUSE) && isSideEffect(tool)) {
      deny('One Loop is PAUSED (state/PAUSE present). No side-effectful calls ' +
        'until a human removes the pause file. Stop working and end the turn.',
        { tool });
    }
  } catch (err) {
    logFailure('pauseCheck', err);   // fail-open, logged
  }
}

// ------------------------------------------------------------------- misc
function asList(v) {
  if (v === null || v === undefined) return [];
  if (typeof v === 'string') {
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(v)) return v.map((x) => String(x).trim());
  return [String(v).trim()];
}

// ----------------------------------------------------------- GitLab reads
/**
 * Session env is scrubbed (no tokens) -- hooks read the mode-600 .env
 * directly. Var names: ONELOOP_GITLAB_TOKEN / GITLAB_READ_TOKEN (a separate
 * read_api-scope PAT) / GITLAB_TOKEN. NEVER write a token anywhere.
 */
function readToken() {
  const fromEnv = process.env.ONELOOP_GITLAB_TOKEN ||
    process.env.GITLAB_READ_TOKEN || process.env.GITLAB_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const lines = fs.readFileSync(path.join(ONELOOP, '.env'), 'utf8').split('\n');
    for (const key of ['GITLAB_READ_TOKEN=', 'GITLAB_TOKEN=']) {
      for (const line of lines) {
        if (line.startsWith(key)) return line.slice(key.length).trim();
      }
    }
  } catch (_) { /* no .env -- caller handles null */ }
  return null;
}

const GITLAB_HOST = process.env.ONELOOP_GITLAB_HOST || 'gitlab.arbisoft.com';
const GITLAB_PROJECT = process.env.ONELOOP_GITLAB_PROJECT || 'arbisoft/erp';

/** Read-only GitLab API GET. Resolves to parsed JSON, or null on any failure. */
function gitlabGet(apiPath) {
  return new Promise((resolve) => {
    const tok = readToken();
    if (!tok) return resolve(null);
    const req = https.request({
      host: GITLAB_HOST,
      path: '/api/v4/' + apiPath,
      method: 'GET',
      headers: { 'PRIVATE-TOKEN': tok },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          logFailure('gitlabGet', new Error('HTTP ' + res.statusCode + ' for ' + apiPath));
          return resolve(null);
        }
        try { resolve(JSON.parse(body)); }
        catch (err) { logFailure('gitlabGet-parse', err); resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => { logFailure('gitlabGet', err); resolve(null); });
    req.end();
  });
}

/** Current label set of an issue in arbisoft/erp, as a Set. null = unverifiable. */
async function issueLabels(iid) {
  if (!iid) return null;
  const data = await gitlabGet(
    'projects/' + encodeURIComponent(GITLAB_PROJECT) + '/issues/' + iid);
  if (!data || !Array.isArray(data.labels)) return null;
  return new Set(data.labels.map(String));
}

module.exports = {
  ONELOOP, STATE, DB, PAUSE,
  role, canonicalRole, bailIfNotOneloop,
  readInput, emit, feed, dbQueryOne, deny, allow,
  pauseCheck, isSideEffect, SIDE_EFFECT_PREFIXES,
  asList, gitlabGet, issueLabels, logFailure,
  GITLAB_HOST, GITLAB_PROJECT,
};
