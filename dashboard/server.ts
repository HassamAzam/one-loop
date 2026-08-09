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

function usage() {
  const days = lastNDays(7);
  const budgets = readJson<Record<string, number>>(path.join(ROOT, 'config', 'budgets.json'), {});

  // --- Per-AGENT token usage today (headline requirement). Tokens live only
  // in the sessions table; COALESCE(agent, loop:kind, loop) is the identity.
  const agentsToday = rows<{
    agent: string; loop: string; sessions: number; input: number; output: number;
    cache_read: number; cache_write: number; cost: number; models: string;
  }>(`
    SELECT COALESCE(agent, CASE WHEN kind IS NOT NULL THEN loop || ':' || kind ELSE loop END) AS agent,
           loop,
           COUNT(*) AS sessions,
           COALESCE(SUM(input_tokens), 0)          AS input,
           COALESCE(SUM(output_tokens), 0)         AS output,
           COALESCE(SUM(cache_read_tokens), 0)     AS cache_read,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_write,
           ROUND(COALESCE(SUM(cost_usd), 0), 4)    AS cost,
           GROUP_CONCAT(DISTINCT model)            AS models
    FROM sessions
    WHERE date(started_at) = date('now', 'localtime')
    GROUP BY 1 ORDER BY cost DESC`);

  // --- 7-day series per agent for the canvas sparklines.
  const series = rows<{ agent: string; day: string; tokens: number; cost: number }>(`
    SELECT COALESCE(agent, CASE WHEN kind IS NOT NULL THEN loop || ':' || kind ELSE loop END) AS agent,
           date(started_at) AS day,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
           ROUND(COALESCE(SUM(cost_usd), 0), 4)           AS cost
    FROM sessions
    WHERE started_at > datetime('now', '-7 days')
    GROUP BY 1, 2`);
  const byAgentDay = new Map<string, Map<string, { tokens: number; cost: number }>>();
  for (const r of series) {
    if (!byAgentDay.has(r.agent)) byAgentDay.set(r.agent, new Map());
    byAgentDay.get(r.agent)!.set(r.day, { tokens: r.tokens, cost: r.cost });
  }

  // Agent list = union(today, last 7 days), today's ordering (by cost) first.
  const agentNames = [...new Set([...agentsToday.map((a) => a.agent), ...byAgentDay.keys()])];
  const agents = agentNames.map((name) => {
    const today = agentsToday.find((a) => a.agent === name);
    const dayMap = byAgentDay.get(name) || new Map();
    return {
      agent: name,
      loop: today?.loop || name.split(':')[0],
      models: today?.models || '',
      sessions: today?.sessions || 0,
      input: today?.input || 0,
      output: today?.output || 0,
      cache_read: today?.cache_read || 0,
      cache_write: today?.cache_write || 0,
      cost: today?.cost || 0,
      spark_tokens: days.map((d) => dayMap.get(d)?.tokens ?? 0),
      spark_cost: days.map((d) => +(dayMap.get(d)?.cost ?? 0).toFixed(4)),
    };
  }).sort((a, b) => b.cost - a.cost || b.input + b.output - (a.input + a.output));

  // --- Per-LOOP: finalized cost from events (source of truth: session_end
  // rows carry total_cost_usd) + live cost of still-running sessions (their
  // cost is NOT yet in events, so no double count).
  const finalized = new Map(rows<{ loop: string; usd: number }>(`
    SELECT loop, ROUND(SUM(cost_usd), 2) AS usd FROM events
    WHERE cost_usd IS NOT NULL AND date(ts) = date('now', 'localtime')
    GROUP BY loop`).map((r) => [r.loop, r.usd]));
  const live = new Map(rows<{ loop: string; usd: number }>(`
    SELECT loop, ROUND(SUM(cost_usd), 2) AS usd FROM sessions
    WHERE ended_at IS NULL GROUP BY loop`).map((r) => [r.loop, r.usd]));
  const tokensByLoop = new Map(rows<{ loop: string; input: number; output: number }>(`
    SELECT loop, COALESCE(SUM(input_tokens), 0) input, COALESCE(SUM(output_tokens), 0) output
    FROM sessions WHERE date(started_at) = date('now', 'localtime') GROUP BY loop`)
    .map((r) => [r.loop, r]));

  const loopNames = [...new Set([...finalized.keys(), ...live.keys(), ...tokensByLoop.keys(),
    ...Object.keys(budgets)])];
  const loops = loopNames.map((loop) => {
    const usd = +(((finalized.get(loop) || 0) + (live.get(loop) || 0)).toFixed(2));
    const budget = budgets[loop] ?? null;
    return {
      loop, usd, budget,
      input: tokensByLoop.get(loop)?.input || 0,
      output: tokensByLoop.get(loop)?.output || 0,
      pct: budget ? Math.round((100 * usd) / budget) : null,
    };
  }).sort((a, b) => b.usd - a.usd);

  const totalUsd = +loops.reduce((s, l) => s + l.usd, 0).toFixed(2);
  const cap = Number(process.env.ONELOOP_DAILY_CAP_USD ?? 25);
  return {
    days, agents, loops,
    total_usd: totalUsd,
    global_cap: cap,
    global_pct: cap ? Math.round((100 * totalUsd) / cap) : null,
  };
}

function state() {
  const now = Date.now();

  const heartbeats = rows<{ loop: string; last_run: string | null; last_ok: string | null; last_error: string | null }>(
    'SELECT * FROM heartbeats').map((h) => {
    const age = h.last_run ? (now - parseTs(h.last_run)) / 1000 : Infinity;
    const exp = EXPECTED_S[h.loop] || 600;
    return {
      ...h,
      age_s: Number.isFinite(age) ? Math.round(age) : null,
      expected_s: exp,
      // amber past 1.25x schedule, red past 2x (matches the loop_dead rule)
      status: age < 1.25 * exp ? 'green' : age < 2 * exp ? 'amber' : 'red',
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
