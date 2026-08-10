// dashboard/server.ts — One Loop local monitor (plan Section 5.2).
//
// Plain node:http + better-sqlite3, no framework. Serves dashboard/index.html
// and /api/state (JSON snapshot the page polls every 5 s), and runs the
// blocker sweep (dashboard/blockers.ts) every 60 s in-process.
//
//   npx tsx dashboard/server.ts                     -> http://127.0.0.1:5050
//   npx tsx dashboard/server.ts --host 0.0.0.0      -> LAN/Tailscale exposure
//   DASH_HOST=0.0.0.0 DASH_PORT=5050 npx tsx dashboard/server.ts
//
// When bound non-locally, set BASIC_AUTH_USER + BASIC_AUTH_PASS in the
// environment (or .env) to require HTTP Basic auth. Prefer a Tailscale-only
// interface over 0.0.0.0 — see dashboard/README.md.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { rows, row, ROOT, DB_PATH, loadEnv, readJson, parseTs } from './db';
import { startBlockerLoop } from './blockers';

loadEnv();

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// The closed workflow-label swap set — the command surface. Agents never touch
// labels outside this set; persistent markers (Minor/Major/AI/No QA) are never
// removed and are rendered as marker chips, not board columns.
const WORKFLOW = [
  'Need discussion/confirmation',
  'Design',
  'Selected For Development',
  'In Progress',
  'In Review',
  'Ready to be Merged (Approved)',
  'In QA',
  'QA Issues',
  'Ready For Deployment',
];
const NO_LABEL_COL = '(no workflow label)';

// Expected seconds between heartbeats (poll interval + grace) — plan Section 5.
const EXPECTED_S: Record<string, number> = {
  pm: 3900, designer: 420, devloop: 420, codereview: 720,
  qa: 720, automation: 1020, orchestrator: 11400,
};

const args = process.argv.slice(2);
function argVal(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  const pref = args.find((a) => a.startsWith(flag + '='));
  return pref ? pref.slice(flag.length + 1) : undefined;
}

const HOST = argVal('--host') || process.env.DASH_HOST || '127.0.0.1';
const PORT = Number(argVal('--port') || process.env.DASH_PORT || 5050);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

// ---------------------------------------------------------------------------
// Optional Basic auth (mandatory advice when non-local; enforced when set)
// ---------------------------------------------------------------------------

const AUTH_USER = process.env.BASIC_AUTH_USER;
const AUTH_PASS = process.env.BASIC_AUTH_PASS;
const AUTH_ON = Boolean(AUTH_USER && AUTH_PASS);

if (!LOCAL_HOSTS.has(HOST) && !AUTH_ON) {
  console.warn(
    '[dashboard] WARNING: binding to a non-local address WITHOUT BASIC_AUTH_USER/BASIC_AUTH_PASS.\n' +
    '[dashboard] Only do this on a Tailscale-only interface. See dashboard/README.md.');
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();
const safeEq = (a: string, b: string) => crypto.timingSafeEqual(sha(a), sha(b)); // equal-length via hash

function authorized(req: http.IncomingMessage): boolean {
  if (!AUTH_ON) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const idx = decoded.indexOf(':');
  if (idx === -1) return false;
  return safeEq(decoded.slice(0, idx), AUTH_USER!) && safeEq(decoded.slice(idx + 1), AUTH_PASS!);
}

// ---------------------------------------------------------------------------
// State snapshot for /api/state
// ---------------------------------------------------------------------------

function lastNDays(n: number): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--)
    out.push(new Date(Date.now() - i * 864e5).toISOString().slice(0, 10));
  return out;
}

interface SessionRow {
  session_id: string; loop: string; agent: string | null; kind: string | null;
  ticket: number | null; model: string | null; started_at: string;
  turns: number; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number;
}

function runningSessions() {
  // Primary source: the sessions table the supervisor updates live.
  const sess = rows<SessionRow>(`
    SELECT session_id, loop, agent, kind, ticket, model, started_at, turns,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd
    FROM sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 20`);
  const known = new Set(sess.map((s) => s.session_id));

  // Fallback: derive open sessions from events (session_start without
  // session_end) so the pane still works if the supervisor predates the
  // sessions table or crashed before writing it.
  const derived = rows<{ session_id: string; loop: string; ticket: number | null; started: string }>(`
    SELECT session_id, loop, ticket, MIN(ts) AS started FROM events
    WHERE event = 'session_start' AND session_id IS NOT NULL AND session_id NOT IN
      (SELECT session_id FROM events WHERE event = 'session_end' AND session_id IS NOT NULL)
    GROUP BY session_id ORDER BY started DESC LIMIT 20`)
    .filter((d) => !known.has(d.session_id))
    .map((d) => ({
      session_id: d.session_id, loop: d.loop, agent: null, kind: null, ticket: d.ticket,
      model: null, started_at: d.started, turns: 0, input_tokens: 0, output_tokens: 0,
      cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 0,
    } as SessionRow));

  return [...sess, ...derived].map((s) => {
    const currentTool = row<{ tool: string }>(
      `SELECT tool FROM events WHERE session_id = ? AND tool IS NOT NULL
       ORDER BY id DESC LIMIT 1`, s.session_id)?.tool ?? null;
    const toolCalls = row<{ n: number }>(
      `SELECT COUNT(*) n FROM events WHERE session_id = ? AND event = 'post_tool'`,
      s.session_id)?.n ?? 0;
    return {
      session_id: s.session_id,
      loop: s.loop,
      agent: s.agent || (s.kind ? `${s.loop}:${s.kind}` : s.loop),
      ticket: s.ticket,
      model: s.model || '(unknown)',
      started_at: s.started_at,
      turns: s.turns || toolCalls,       // live turn count; event-derived fallback
      current_tool: currentTool,
      input_tokens: s.input_tokens || 0,
      output_tokens: s.output_tokens || 0,
      cache_read_tokens: s.cache_read_tokens || 0,
      cache_creation_tokens: s.cache_creation_tokens || 0,
      cost_usd: +(s.cost_usd || 0).toFixed(4),
    };
  });
}

// ---------------------------------------------------------------------------
// Subscription quota (config/budgets.json). Dollars are NOT the constraint on
// a Max subscription — the shared 5h/7d usage windows are. Mirrors the parsing
// in src/lib/quota.ts; kept local so the dashboard stays standalone.
// ---------------------------------------------------------------------------

interface QuotaCfg {
  weights: { input: number; output: number; cache_creation: number; cache_read: number };
  window_hours: number; window_tokens: number; day_tokens: number; warn_pct: number;
  reserve: { pause_at_five_hour_pct: number; pause_at_seven_day_pct: number; signal_max_age_min: number };
  loops: Record<string, { window_tokens?: number; day_tokens?: number }>;
  usd_cap_estimate: number;
}

const QUOTA_DEFAULTS: QuotaCfg = {
  weights: { input: 1, output: 5, cache_creation: 1.25, cache_read: 0.1 },
  window_hours: 5, window_tokens: 4e6, day_tokens: 12e6, warn_pct: 80,
  reserve: { pause_at_five_hour_pct: 70, pause_at_seven_day_pct: 70, signal_max_age_min: 90 },
  loops: {}, usd_cap_estimate: 40,
};

function quotaCfg(): QuotaCfg {
  const raw = readJson<Partial<QuotaCfg> & Record<string, any>>(
    path.join(ROOT, 'config', 'budgets.json'), {});
  const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  return {
    weights: { ...QUOTA_DEFAULTS.weights, ...(raw.weights || {}) },
    window_hours: n(raw.window_hours, QUOTA_DEFAULTS.window_hours) || QUOTA_DEFAULTS.window_hours,
    window_tokens: n(process.env.ONELOOP_WINDOW_TOKENS, n(raw.window_tokens, QUOTA_DEFAULTS.window_tokens)),
    day_tokens: n(process.env.ONELOOP_DAY_TOKENS, n(raw.day_tokens, QUOTA_DEFAULTS.day_tokens)),
    warn_pct: n(raw.warn_pct, QUOTA_DEFAULTS.warn_pct),
    reserve: { ...QUOTA_DEFAULTS.reserve, ...(raw.reserve || {}) },
    loops: raw.loops || {},
    usd_cap_estimate: n(raw.usd_cap_estimate, QUOTA_DEFAULTS.usd_cap_estimate),
  };
}

/** Harvested status-line `rate_limits` snapshot — the ONLY account-wide signal
 *  (fleet + human). Interactive sessions only; absent unless the harvester in
 *  the README is installed. Missing => the pane says so rather than lying. */
function accountSignal(cfg: QuotaCfg) {
  const p = process.env.ONELOOP_RATELIMIT_SIGNAL
    || path.join(process.env.HOME || '', '.claude', 'state', 'ratelimit.json');
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const rl = raw?.rate_limits ?? raw;
    if (!rl?.five_hour && !rl?.seven_day) return null;
    const capturedMs = Number(raw?.captured_at_ms)
      || (Number(raw?.captured_at) ? Number(raw.captured_at) * 1000 : 0);
    const ageMin = capturedMs ? Math.round((Date.now() - capturedMs) / 60000) : null;
    return {
      path: p,
      age_min: ageMin,
      stale: ageMin !== null && ageMin > cfg.reserve.signal_max_age_min,
      five_hour_pct: Number(rl?.five_hour?.used_percentage) || null,
      five_hour_resets_at: Number(rl?.five_hour?.resets_at) || null,
      seven_day_pct: Number(rl?.seven_day?.used_percentage) || null,
      seven_day_resets_at: Number(rl?.seven_day?.resets_at) || null,
    };
  } catch {
    return null;
  }
}

function quotaPauseState() {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'PAUSE-QUOTA'), 'utf8'));
    const until = Date.parse(p.until);
    if (!Number.isFinite(until) || until <= Date.now()) return null;
    return { until: p.until, kind: p.kind, reason: p.reason, in_s: Math.round((until - Date.now()) / 1000) };
  } catch {
    return null;
  }
}

function usage() {
  const days = lastNDays(7);
  const cfg = quotaCfg();
  const winSince = `-${cfg.window_hours} hours`;

  // --- HEADLINE: fleet consumption of the shared subscription windows.
  const winTotal = row<{ w: number }>(
    `SELECT COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?)`, winSince)?.w ?? 0;
  const dayTotal = row<{ w: number; usd: number }>(
    `SELECT COALESCE(SUM(weighted_tokens), 0) w, COALESCE(SUM(cost_usd_estimate), 0) usd
     FROM quota_usage WHERE date(ts, 'localtime') = date('now', 'localtime')`)
    ?? { w: 0, usd: 0 };

  const qWin = new Map(rows<{ loop: string; w: number; inp: number; out: number; cr: number; cw: number }>(
    `SELECT loop, COALESCE(SUM(weighted_tokens),0) w, COALESCE(SUM(input_tokens),0) inp,
            COALESCE(SUM(output_tokens),0) out, COALESCE(SUM(cache_read_tokens),0) cr,
            COALESCE(SUM(cache_creation_tokens),0) cw
     FROM quota_usage WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?) GROUP BY loop`, winSince)
    .map((r) => [r.loop, r]));
  const qDay = new Map(rows<{ loop: string; w: number; usd: number }>(
    `SELECT loop, COALESCE(SUM(weighted_tokens),0) w, COALESCE(SUM(cost_usd_estimate),0) usd
     FROM quota_usage WHERE date(ts, 'localtime') = date('now','localtime') GROUP BY loop`)
    .map((r) => [r.loop, r]));

  const pct = (used: number, cap: number) => (cap > 0 ? Math.round((100 * used) / cap) : null);

  // --- Per-AGENT usage today, straight off the same quota ledger the gate
  // reads (loop:kind is the agent identity there). Ordered by WEIGHTED tokens,
  // because that — not dollars — is what consumes the subscription window.
  const agentsToday = rows<{
    agent: string; loop: string; sessions: number; weighted: number; input: number;
    output: number; cache_read: number; cache_write: number; usd_est: number; models: string;
  }>(`
    SELECT CASE WHEN kind IS NOT NULL THEN loop || ':' || kind ELSE loop END AS agent,
           loop,
           COUNT(*) AS sessions,
           ROUND(COALESCE(SUM(weighted_tokens), 0))     AS weighted,
           COALESCE(SUM(input_tokens), 0)               AS input,
           COALESCE(SUM(output_tokens), 0)              AS output,
           COALESCE(SUM(cache_read_tokens), 0)          AS cache_read,
           COALESCE(SUM(cache_creation_tokens), 0)      AS cache_write,
           ROUND(COALESCE(SUM(cost_usd_estimate), 0), 4) AS usd_est,
           GROUP_CONCAT(DISTINCT model)                 AS models
    FROM quota_usage
    WHERE date(ts, 'localtime') = date('now', 'localtime')
    GROUP BY 1 ORDER BY weighted DESC`);

  // --- 7-day weighted-token series per agent for the canvas sparklines.
  const series = rows<{ agent: string; day: string; weighted: number }>(`
    SELECT CASE WHEN kind IS NOT NULL THEN loop || ':' || kind ELSE loop END AS agent,
           date(ts, 'localtime') AS day,
           ROUND(COALESCE(SUM(weighted_tokens), 0)) AS weighted
    FROM quota_usage
    WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
    GROUP BY 1, 2`);
  const byAgentDay = new Map<string, Map<string, number>>();
  for (const r of series) {
    if (!byAgentDay.has(r.agent)) byAgentDay.set(r.agent, new Map());
    byAgentDay.get(r.agent)!.set(r.day, r.weighted);
  }

  const agentNames = [...new Set([...agentsToday.map((a) => a.agent), ...byAgentDay.keys()])];
  const agents = agentNames.map((name) => {
    const today = agentsToday.find((a) => a.agent === name);
    const dayMap = byAgentDay.get(name) || new Map<string, number>();
    return {
      agent: name,
      loop: today?.loop || name.split(':')[0],
      models: today?.models || '',
      sessions: today?.sessions || 0,
      weighted: today?.weighted || 0,
      input: today?.input || 0,
      output: today?.output || 0,
      cache_read: today?.cache_read || 0,
      cache_write: today?.cache_write || 0,
      usd_est: today?.usd_est || 0,
      spark_tokens: days.map((d) => dayMap.get(d) ?? 0),
    };
  }).sort((a, b) => b.weighted - a.weighted);

  // --- Per-LOOP against its slice of the window/day allowance.
  const loopNames = [...new Set([...qWin.keys(), ...qDay.keys(), ...Object.keys(cfg.loops)])];
  const loops = loopNames.map((loop) => {
    const w = qWin.get(loop);
    const d = qDay.get(loop);
    const caps = cfg.loops[loop] || {};
    const winCap = Number(caps.window_tokens) || null;
    const dayCap = Number(caps.day_tokens) || null;
    return {
      loop,
      window: Math.round(w?.w || 0),
      day: Math.round(d?.w || 0),
      window_cap: winCap,
      day_cap: dayCap,
      window_pct: winCap ? pct(w?.w || 0, winCap) : null,
      day_pct: dayCap ? pct(d?.w || 0, dayCap) : null,
      input: w?.inp || 0,
      output: w?.out || 0,
      cache_read: w?.cr || 0,
      cache_write: w?.cw || 0,
      usd_est: +((d?.usd || 0).toFixed(2)),
    };
  }).sort((a, b) => b.window - a.window || b.day - a.day);

  const sig = accountSignal(cfg);
  return {
    days,
    agents,
    loops,
    // Everything below is the SUBSCRIPTION reality; usd_* is a labelled estimate.
    window: {
      hours: cfg.window_hours,
      used: Math.round(winTotal),
      cap: cfg.window_tokens,
      pct: pct(winTotal, cfg.window_tokens),
      reserve_pct: cfg.reserve.pause_at_five_hour_pct,
      warn_pct: cfg.warn_pct,
      // Rolling window: the oldest burn currently counted ages out at this time.
      rolls_off_at: row<{ t: string }>(
        `SELECT MIN(ts) t FROM quota_usage
         WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?)`, winSince)?.t ?? null,
    },
    day: {
      used: Math.round(dayTotal.w),
      cap: cfg.day_tokens,
      pct: pct(dayTotal.w, cfg.day_tokens),
    },
    account: sig,                                  // null when no harvester installed
    quota_pause: quotaPauseState(),
    usd_estimate_today: +((dayTotal.usd || 0).toFixed(2)),
    usd_cap_estimate: cfg.usd_cap_estimate,
  };
}

function state() {
  const now = Date.now();

  // A loop's last_error survives until its NEXT run overwrites it. The
  // orchestrator only runs every ~3h, so after a restart that fixed the cause
  // its old error sits on the dashboard looking live for hours. Anything whose
  // last_run predates the current supervisor process is reported as stale, so
  // "failed before the restart, not retried yet" cannot be misread as "failing".
  const supStart = row<{ ts: string }>(
    "SELECT ts FROM events WHERE event = 'supervisor_start' ORDER BY id DESC LIMIT 1");
  const supStartMs = supStart ? parseTs(supStart.ts) : 0;

  const heartbeats = rows<{ loop: string; last_run: string | null; last_ok: string | null; last_error: string | null }>(
    'SELECT * FROM heartbeats').map((h) => {
    const age = h.last_run ? (now - parseTs(h.last_run)) / 1000 : Infinity;
    const exp = EXPECTED_S[h.loop] || 600;
    const ranThisProcess = h.last_run ? parseTs(h.last_run) >= supStartMs : false;
    return {
      ...h,
      age_s: Number.isFinite(age) ? Math.round(age) : null,
      expected_s: exp,
      // amber past 1.25x schedule, red past 2x (matches the loop_dead rule)
      status: age < 1.25 * exp ? 'green' : age < 2 * exp ? 'amber' : 'red',
      stale: !ranThisProcess,
      // Only surface an error the CURRENT process actually produced.
      last_error: ranThisProcess ? h.last_error : null,
      pre_restart_error: !ranThisProcess && h.last_error ? h.last_error : null,
    };
  });

  const board: Record<string, { ticket: number; labels: string; in_state_h: number }[]> = {};
  for (const w of WORKFLOW) board[w] = [];
  for (const t of rows<{ ticket: number; labels: string; updated_at: string }>(
    'SELECT * FROM tickets_cache')) {
    const labels = t.labels.split(',');
    const key = WORKFLOW.find((x) => labels.includes(x)) || NO_LABEL_COL;
    (board[key] ||= []).push({
      ticket: t.ticket, labels: t.labels,
      in_state_h: +(((now - parseTs(t.updated_at)) / 3.6e6).toFixed(1)),
    });
  }
  for (const col of Object.values(board)) col.sort((a, b) => b.in_state_h - a.in_state_h);

  const gates = rows(`
    SELECT gate, ticket, requested_at,
           ROUND((julianday('now') - julianday(requested_at)) * 24, 1) AS age_h
    FROM gates WHERE decided_at IS NULL ORDER BY requested_at`);

  const events = rows(`
    SELECT ts, loop, session_id, ticket, event, tool, detail
    FROM events ORDER BY id DESC LIMIT 50`);

  const blockers = rows(`
    SELECT rule, key, first_fired_at, last_fired_at, fire_count
    FROM alerts WHERE resolved_at IS NULL ORDER BY first_fired_at`);

  let drains: string[] = [];
  try {
    drains = fs.readdirSync(path.join(ROOT, 'state')).filter((f) => f.startsWith('DRAIN-'));
  } catch { /* state/ missing — empty */ }

  return {
    generated_at: new Date().toISOString(),
    db_path: DB_PATH,
    paused: fs.existsSync(path.join(ROOT, 'state', 'PAUSE')),
    drains,
    heartbeats,
    board,
    sessions: runningSessions(),
    usage: usage(),
    gates,
    events,
    blockers,
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const INDEX_PATH = path.join(ROOT, 'dashboard', 'index.html');

const server = http.createServer((req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="one-loop monitor"' });
      return res.end('auth required');
    }
    const url = (req.url || '/').split('?')[0];
    if (url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(state()));
    }
    if (url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(INDEX_PATH));
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err: any) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(err?.stack || err));
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[dashboard] ${HOST}:${PORT} already in use — is another monitor running?`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  console.log(`one-loop monitor on http://${HOST}:${PORT} (db: ${DB_PATH})`);
  if (AUTH_ON) console.log('[dashboard] basic auth: ON');
});

// Blocker detection: every minute, off the same SQLite data. Never fatal.
startBlockerLoop(60_000);
