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
 *
 * NETWORK: GitLab is only reachable over the FortiClient VPN. When a read
 * fails, WHY it failed decides what the agent should be told: "the network is
 * down, stop and end your turn" is a completely different instruction from
 * "your token is wrong" or "that ticket does not exist", and a guard that
 * blurs them teaches the model to retry in a loop against a dead link.
 * gitlabGetResult()/issueLabelsResult() carry that classification;
 * networkPause()/networkCheck() read the supervisor's state/PAUSE-NETWORK
 * circuit breaker (src/lib/reachability.ts).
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
/** Machine-set, auto-clearing network park. NEVER confused with PAUSE above. */
const NETWORK_PAUSE = path.join(STATE, 'PAUSE-NETWORK');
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

// ----------------------------------------------------------- network park
/**
 * How long state/PAUSE-NETWORK is believed without a refresh. The supervisor
 * re-stamps checked_at every tick while the circuit is open, so a file older
 * than this means the supervisor is gone -- and a dead supervisor must not
 * wedge every session's GitLab access forever. Mirrors ONELOOP_NET_STALE_MS in
 * src/lib/reachability.ts (session env is scrubbed, so the default rules).
 */
const NETWORK_PAUSE_STALE_MS =
  Number(process.env.ONELOOP_NET_STALE_MS) > 0
    ? Number(process.env.ONELOOP_NET_STALE_MS) : 15 * 60 * 1000;

/** The live network park written by the supervisor's circuit breaker, or null. */
function networkPause() {
  try {
    if (!fs.existsSync(NETWORK_PAUSE)) return null;
    const p = JSON.parse(fs.readFileSync(NETWORK_PAUSE, 'utf8'));
    const checked = Date.parse(p.checked_at || p.set_at || '');
    if (!Number.isFinite(checked) ||
        Date.now() - checked > NETWORK_PAUSE_STALE_MS) return null;
    return p;
  } catch (err) {
    logFailure('networkPause', err);   // fail-open, logged
    return null;
  }
}

/** Shared wording. One instruction, repeated identically everywhere: STOP. */
function unreachableText(detail) {
  return 'GitLab is UNREACHABLE from this machine right now' +
    (detail ? ` (${String(detail).slice(0, 160)})` : '') +
    '. This is a network partition -- the FortiClient VPN dropping is the usual ' +
    'cause -- not something you can fix, and NOT something retrying will solve. ' +
    'Do not try another GitLab call, another tool, or a workaround. STOP NOW: ' +
    'end your turn with a one-line summary saying GitLab was unreachable and ' +
    'what you had done locally up to this point. One Loop\'s supervisor is ' +
    'already polling for the connection and will re-run this work automatically ' +
    'once it is back; nothing is lost by stopping.';
}

/**
 * Deny GitLab tool calls while the circuit breaker is open. In-flight sessions
 * are deliberately NOT killed -- local work (an edit in a worktree, a test run)
 * is still worth finishing -- they just must not start new GitLab calls.
 */
function networkCheck(tool) {
  try {
    const t = String(tool || '');
    if (!t.startsWith('mcp__gitlab__')) return;
    const p = networkPause();
    if (!p) return;
    deny(unreachableText(`${p.kind || 'network'}: ${p.reason || 'no route'}; ` +
      `down since ${p.since}`), { tool, network: true });
  } catch (err) {
    logFailure('networkCheck', err);   // fail-open, logged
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
/**
 * One non-secret value out of the mode-600 .env, for settings the scrubbed
 * session env does not carry (GITLAB_PROJECT is the one that matters: a guard
 * verifying labels against the WRONG project fails closed on every swap and
 * reads exactly like an outage).
 */
function envFile(key) {
  try {
    const prefix = key + '=';
    for (const line of fs.readFileSync(path.join(ONELOOP, '.env'), 'utf8').split('\n')) {
      if (!line.startsWith(prefix)) continue;
      const val = line.slice(prefix.length).trim().replace(/^["']|["']$/g, '');
      if (val) return val;
    }
  } catch (_) { /* no .env */ }
  return null;
}

function readToken() {
  const fromEnv = process.env.ONELOOP_GITLAB_TOKEN ||
    process.env.GITLAB_READ_TOKEN || process.env.GITLAB_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const lines = fs.readFileSync(path.join(ONELOOP, '.env'), 'utf8').split('\n');
    for (const key of ['GITLAB_READ_TOKEN=', 'GITLAB_TOKEN=']) {
      for (const line of lines) {
        if (!line.startsWith(key)) continue;
        const val = line.slice(key.length).trim();
        // A DECLARED-BUT-EMPTY line must not end the search. GITLAB_READ_TOKEN
        // is optional and ships blank in .env.example, so returning '' here
        // short-circuited the fallback to GITLAB_TOKEN and left the guard with
        // no credential at all -- which, failing closed, silently blocked every
        // label swap with "cannot verify this label change". Keep looking.
        if (val) return val;
      }
    }
  } catch (_) { /* no .env -- caller handles null */ }
  return null;
}

const GITLAB_HOST = process.env.ONELOOP_GITLAB_HOST || 'gitlab.arbisoft.com';
const GITLAB_PROJECT = process.env.ONELOOP_GITLAB_PROJECT ||
  envFile('GITLAB_PROJECT') || 'arbisoft/workstreamai';

// ------------------------------------------------------------- branch policy
/**
 * config/branching.json, as the hooks see it.
 *
 * The guard and the loop prompts MUST agree about which branch is the base,
 * which branches are protected, and who may merge what — a guard that denies
 * what the prompt just instructed is a session spent arguing with itself. One
 * file, read by both (src/config.ts branchingConfig() is the TypeScript half).
 * Defaults here mirror that file so a missing/corrupt config still enforces
 * something sane rather than opening the gate.
 */
const BRANCHING_DEFAULTS = {
  base: 'dev',
  sizeRouting: false,
  protected: ['dev', 'stage', 'master', 'main'],
  promotions: [
    { from: 'dev', to: 'stage', actor: 'devloop', auto: true },
    { from: 'stage', to: 'master', actor: 'devloop', auto: false },
  ],
  ticketMerge: { actor: 'devloop', requiresLabel: 'Ready to be Merged (Approved)' },
};

/**
 * config/lane.json, the hook-side half of src/lib/lane.ts. Which fleet this
 * checkout is, and which tickets are therefore its own. Defaults to the loop
 * lane because that is the safe reading of a missing file: 'Loop' tickets are
 * the ones a human hands to the polling fleet, and treating an unconfigured
 * checkout as the agentic fleet would let it claim them.
 */
const LANE_DEFAULTS = {
  name: 'loop', tag: 'Loop', foreignTags: ['Agentic'], slack: true,
};
let laneCache = null;

function lane() {
  if (laneCache) return laneCache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(path.join(ONELOOP, 'config', 'lane.json'), 'utf8'));
  } catch (_) { /* defaults */ }
  laneCache = {
    name: typeof raw.name === 'string' && raw.name ? raw.name : LANE_DEFAULTS.name,
    tag: typeof raw.tag === 'string' && raw.tag ? raw.tag : LANE_DEFAULTS.tag,
    foreignTags: Array.isArray(raw.foreignTags)
      ? raw.foreignTags.filter((t) => typeof t === 'string' && t)
      : LANE_DEFAULTS.foreignTags,
    slack: raw.slack !== false,
  };
  return laneCache;
}

let branchingCache = null;

function branching() {
  if (branchingCache) return branchingCache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(path.join(ONELOOP, 'config', 'branching.json'), 'utf8'));
  } catch (_) { /* defaults */ }
  const arr = (v, d) => (Array.isArray(v) && v.length ? v : d);
  // `protected: []` SHOULD fall back to the defaults — an empty protected list
  // would mean "nothing is protected", and the safe reading of a config that
  // says that is that it is broken. `promotions: []` is the opposite: it is a
  // meaningful, deliberate "this fleet promotes nothing", and collapsing it
  // into the defaults would silently re-authorise the dev -> stage merge for a
  // fleet configured to own exactly one branch. Declared-vs-absent, not empty.
  const promotionsDeclared = Array.isArray(raw.promotions);
  branchingCache = {
    base: typeof raw.base === 'string' && raw.base ? raw.base : BRANCHING_DEFAULTS.base,
    sizeRouting: raw.sizeRouting === true,
    protected: arr(raw.protected, BRANCHING_DEFAULTS.protected).map(String),
    promotions: (promotionsDeclared ? raw.promotions : BRANCHING_DEFAULTS.promotions)
      .filter((p) => p && typeof p.from === 'string' && typeof p.to === 'string')
      .map((p) => ({
        from: String(p.from), to: String(p.to),
        actor: typeof p.actor === 'string' ? p.actor : 'devloop',
        auto: p.auto !== false,
      })),
    ticketMerge: {
      actor: (raw.ticketMerge && typeof raw.ticketMerge.actor === 'string')
        ? raw.ticketMerge.actor : BRANCHING_DEFAULTS.ticketMerge.actor,
      requiresLabel: (raw.ticketMerge && typeof raw.ticketMerge.requiresLabel === 'string'
        && raw.ticketMerge.requiresLabel)
        ? raw.ticketMerge.requiresLabel : null,
    },
  };
  return branchingCache;
}

/** One merge request, CLASSIFIED like issueLabelsResult. null data = unverifiable. */
async function mergeRequestResult(mrIid) {
  if (!mrIid || !/^\d+$/.test(String(mrIid))) {
    return { mr: null, kind: 'no_iid', message: 'no merge_request_iid to verify against' };
  }
  const r = await gitlabGetResult(
    'projects/' + encodeURIComponent(GITLAB_PROJECT) + '/merge_requests/' + mrIid);
  if (!r.ok) return { mr: null, kind: r.kind, message: r.message };
  if (!r.data || typeof r.data.target_branch !== 'string') {
    return { mr: null, kind: 'parse', message: 'merge request payload carried no target_branch' };
  }
  return { mr: r.data, kind: 'ok', message: '' };
}

/**
 * Read-only GitLab API GET, CLASSIFIED.
 *
 * Resolves to { ok, data, status, kind, message } and never rejects. `kind`:
 *   ok        200 with parseable JSON
 *   no_token  no PAT available to the guard at all
 *   network   never reached the server (DNS/refused/reset/unreachable) -- VPN
 *   timeout   reached nothing within the deadline -- also a partition
 *   auth      401/403: the server ANSWERED; the token is the problem
 *   not_found 404: reachable, the thing does not exist
 *   server    5xx: GitLab is up but not serving
 *   http      any other non-200
 *   parse     200 with a body we could not parse
 * The distinction is the whole point: a partition and a bad token demand
 * opposite instructions to the agent.
 */
function gitlabGetResult(apiPath) {
  return new Promise((resolve) => {
    const tok = readToken();
    if (!tok) {
      return resolve({ ok: false, data: null, status: null, kind: 'no_token',
        message: 'no GITLAB_READ_TOKEN / GITLAB_TOKEN available to the guard' });
    }
    const done = (r) => {
      if (!r.ok) logFailure('gitlabGet', new Error(r.kind + ': ' + r.message + ' for ' + apiPath));
      resolve(r);
    };
    let settled = false;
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
        if (settled) return;
        settled = true;
        const code = res.statusCode;
        if (code === 401 || code === 403) {
          return done({ ok: false, data: null, status: code, kind: 'auth',
            message: 'HTTP ' + code + ' -- the guard\'s read token was rejected' });
        }
        if (code === 404) {
          return done({ ok: false, data: null, status: code, kind: 'not_found',
            message: 'HTTP 404 -- no such resource' });
        }
        if (code >= 500) {
          return done({ ok: false, data: null, status: code, kind: 'server',
            message: 'HTTP ' + code + ' -- GitLab answered but is not serving' });
        }
        if (code !== 200) {
          return done({ ok: false, data: null, status: code, kind: 'http',
            message: 'HTTP ' + code });
        }
        try {
          return done({ ok: true, data: JSON.parse(body), status: 200, kind: 'ok', message: '' });
        } catch (err) {
          return done({ ok: false, data: null, status: 200, kind: 'parse',
            message: 'unparseable JSON body' });
        }
      });
    });
    req.on('timeout', () => { req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
    // A request-level error means we never got an answer at all: ENOTFOUND /
    // ECONNREFUSED / EHOSTUNREACH / ECONNRESET when the tunnel is gone, and
    // ETIMEDOUT when it is half-open. Anything unrecognised is treated the same
    // way -- "we could not reach GitLab" is the safe reading, and the raw code
    // is carried in the message so the deny still names the real cause.
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      const code = err && err.code ? String(err.code) : '';
      const kind = code === 'ETIMEDOUT' || /timeout/i.test(String(err && err.message))
        ? 'timeout' : 'network';
      done({ ok: false, data: null, status: null, kind,
        message: (code || 'network error') + (err && err.message ? ': ' + err.message : '') });
    });
    req.end();
  });
}

/**
 * Read-only GitLab API GET. Resolves to parsed JSON, or null on any failure.
 * UNCHANGED CONTRACT -- callers that only care "did it work" keep working;
 * callers that need to explain WHY use gitlabGetResult().
 */
async function gitlabGet(apiPath) {
  const r = await gitlabGetResult(apiPath);
  return r.ok ? r.data : null;
}

/**
 * Current label set of an issue, CLASSIFIED: { labels: Set|null, kind, message }.
 * `labels === null` always means unverifiable -- callers must fail closed.
 */
async function issueLabelsResult(iid) {
  if (!iid) {
    return { labels: null, kind: 'no_iid', message: 'no issue_iid to verify against' };
  }
  const r = await gitlabGetResult(
    'projects/' + encodeURIComponent(GITLAB_PROJECT) + '/issues/' + iid);
  if (!r.ok) return { labels: null, kind: r.kind, message: r.message };
  if (!r.data || !Array.isArray(r.data.labels)) {
    return { labels: null, kind: 'parse', message: 'issue payload carried no labels array' };
  }
  return { labels: new Set(r.data.labels.map(String)), kind: 'ok', message: '' };
}

/** Current label set of an issue in arbisoft/erp, as a Set. null = unverifiable. */
async function issueLabels(iid) {
  return (await issueLabelsResult(iid)).labels;
}

module.exports = {
  ONELOOP, STATE, DB, PAUSE, NETWORK_PAUSE,
  role, canonicalRole, bailIfNotOneloop,
  readInput, emit, feed, dbQueryOne, deny, allow,
  pauseCheck, isSideEffect, SIDE_EFFECT_PREFIXES,
  networkPause, networkCheck, unreachableText,
  asList, gitlabGet, gitlabGetResult, issueLabels, issueLabelsResult, logFailure,
  envFile, branching, lane, mergeRequestResult,
  GITLAB_HOST, GITLAB_PROJECT,
};
