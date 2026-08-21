// dashboard/server.ts — One Loop local monitor (plan Section 5.2).
//
// Plain node:http + better-sqlite3, no framework. Serves dashboard/index.html,
// the read APIs the page polls, the POST control endpoints, and runs the
// blocker sweep (dashboard/blockers.ts) every 60 s in-process.
//
//   npx tsx dashboard/server.ts                     -> http://127.0.0.1:5050
//   npx tsx dashboard/server.ts --host 0.0.0.0      -> LAN/Tailscale exposure
//   DASH_HOST=0.0.0.0 DASH_PORT=5050 npx tsx dashboard/server.ts
//
// When bound non-locally, set BASIC_AUTH_USER + BASIC_AUTH_PASS in the
// environment (or .env) to require HTTP Basic auth. Prefer a Tailscale-only
// interface over 0.0.0.0 — see dashboard/README.md.
//
// Routes:
//   GET  /                 the page
//   GET  /api/state        full JSON snapshot (5 s poll)
//   GET  /api/context      per-session context-window readings only
//   GET  /api/events       filtered event tail (?limit=&loop=&ticket=&event=)
//   GET  /api/controls     control-plane state + the CSRF token
//   GET  /api/session/<id>/transcript   what the agent actually did (?limit=)
//   GET  /api/friction     where skills/prompts are failing (?days=) — ON DEMAND
//   GET  /api/loops        every LOOP_ID seen by the trace receiver + liveness
//   GET  /api/traces       recent traces, newest first (?loop_id=&limit=)
//   GET  /api/trace/<id>   one trace as a NESTED span tree + transcript links
//   GET  /api/otlp/stats   receiver counters (is telemetry actually arriving?)
//   POST /otlp/v1/traces   OTLP/JSON ingest from the Claude Code CLI exporter
//   POST /otlp/v1/metrics  accepted and dropped (keeps the exporter quiet)
//   POST /otlp/v1/logs     accepted and dropped
//   POST /api/control/<action>   pause|resume|drain|undrain|dry_run_on|
//                                dry_run_off|clear_context|reset_all
//
// The POST surface is refused outright when the bind is non-local and Basic
// auth is unset, and every accepted action requires the per-process token from
// an authorized GET (see dashboard/controls.ts).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { rows, row, ROOT, DB_PATH, loadEnv, readJson, parseTs } from './db';
import { startBlockerLoop, networkState } from './blockers';
import { readTranscript, frictionReport } from './forensics';
import {
  handleOtlp, isLoopbackPeer, loopsSummary, otlpStats, recentTraces, traceTree,
} from './otlp';
import {
  ControlError, contextWindow as modelWindow, controlState, controlToken,
  controlsAvailability, dispatchControl, liveContexts, modelWindowTable,
  verifyControlToken, type LiveContext,
} from './controls';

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

const IS_LOCAL = LOCAL_HOSTS.has(HOST);

if (!IS_LOCAL && !AUTH_ON) {
  console.warn(
    '[dashboard] WARNING: binding to a non-local address WITHOUT BASIC_AUTH_USER/BASIC_AUTH_PASS.\n' +
    '[dashboard] Only do this on a Tailscale-only interface. See dashboard/README.md.\n' +
    '[dashboard] Control endpoints (pause / drain / clear context / DRY_RUN) are DISABLED.');
}

/** Whether the POST control surface is offered at all. Decided once, at bind
 *  time, from the same two facts the warning above is about. */
const CONTROLS = controlsAvailability({ local: IS_LOCAL, authOn: AUTH_ON });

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

/**
 * Attach the live context-window reading to a session row.
 *
 * The `sessions` token columns are cumulative totals written when the session
 * ENDS — useful for spend, useless for "how full is the context right now".
 * The context figure comes from the newest request in the session's JSONL tee:
 * input + cache_read + cache_creation. Cache reads count: they are the prompt
 * prefix being replayed, which occupies the window even though it bills at
 * ~0.1x. When no sample exists yet (session just started, or logs pruned), the
 * fields are null and the UI says "no sample yet" rather than showing a zero.
 */
function decorate(s: ReturnType<typeof baseSession>, ctx: LiveContext | undefined) {
  const model = ctx?.model || s.model || null;
  const w = modelWindow(model);
  const used = ctx ? ctx.context_tokens : null;
  return {
    ...s,
    model: model || '(unknown)',
    context_tokens: used,
    context_input: ctx ? ctx.input_tokens : null,
    context_cache_read: ctx ? ctx.cache_read_tokens : null,
    context_cache_write: ctx ? ctx.cache_creation_tokens : null,
    context_max: w.max,
    context_exact: w.exact,
    context_pct: used === null ? null : Math.round((1000 * used) / w.max) / 10,
    context_delta: ctx ? ctx.delta_tokens : null,
    context_requests: ctx ? ctx.sampled_requests : 0,
    context_sampled_at: ctx ? ctx.sampled_at : null,
    context_source: ctx ? ctx.source : null,
  };
}

function baseSession(s: SessionRow, currentTool: string | null, toolCalls: number, running: boolean) {
  return {
    session_id: s.session_id,
    loop: s.loop,
    agent: s.agent || (s.kind ? `${s.loop}:${s.kind}` : s.loop),
    kind: s.kind,
    ticket: s.ticket,
    model: s.model,
    started_at: s.started_at,
    running,
    turns: s.turns || toolCalls,       // live turn count; event-derived fallback
    current_tool: currentTool,
    input_tokens: s.input_tokens || 0,
    output_tokens: s.output_tokens || 0,
    cache_read_tokens: s.cache_read_tokens || 0,
    cache_creation_tokens: s.cache_creation_tokens || 0,
    cost_usd: +(s.cost_usd || 0).toFixed(4),
  };
}

function sessionDetails(s: SessionRow, running: boolean) {
  const currentTool = row<{ tool: string }>(
    `SELECT tool FROM events WHERE session_id = ? AND tool IS NOT NULL
     ORDER BY id DESC LIMIT 1`, s.session_id)?.tool ?? null;
  const toolCalls = row<{ n: number }>(
    `SELECT COUNT(*) n FROM events WHERE session_id = ? AND event = 'post_tool'`,
    s.session_id)?.n ?? 0;
  return baseSession(s, currentTool, toolCalls, running);
}

/** Sessions that have ENDED recently — the "recent" half of the context pane,
 *  so a run that just finished (or died) is still inspectable for a while. */
function recentSessions(ctxs: Map<string, LiveContext>, limit = 12) {
  const sess = rows<SessionRow & { ended_at: string; subtype: string | null }>(`
    SELECT session_id, loop, agent, kind, ticket, model, started_at, ended_at, subtype, turns,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd
    FROM sessions WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT ?`, limit);
  return sess.map((s) => ({
    ...decorate(sessionDetails(s, false), ctxs.get(s.session_id)),
    ended_at: s.ended_at,
    subtype: s.subtype,
  }));
}

function runningSessions(ctxs: Map<string, LiveContext>) {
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

  return [...sess, ...derived]
    .map((s) => decorate(sessionDetails(s, true), ctxs.get(s.session_id)));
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

/**
 * The recent tool calls of a single session, newest first.
 *
 * Tool INPUT is what makes this readable — "Bash" tells you nothing, whereas
 * `sleep 240; tail -12 /tmp/devserver-3000.log` tells you instantly that a run
 * is idling on a dev server. Inputs are truncated and never rendered as HTML by
 * the page; they contain model-written text and ticket content.
 */
function sessionActivity(sessionId: string) {
  const meta = row<{
    loop: string; agent: string | null; kind: string | null; ticket: number | null;
    model: string | null; started_at: string; ended_at: string | null; turns: number;
  }>(`SELECT loop, agent, kind, ticket, model, started_at, ended_at, turns
      FROM sessions WHERE session_id = ?`, sessionId);

  const steps = rows<{ ts: string; event: string; tool: string | null; detail: string | null }>(
    `SELECT ts, event, tool, detail FROM events
     WHERE session_id = ? AND event IN ('pre_tool','post_tool','guard_deny','label_swap',
       'feed_blocked','worker_error','session_end','stop')
     ORDER BY id DESC LIMIT 40`, sessionId);

  return {
    generated_at: new Date().toISOString(),
    session_id: sessionId,
    found: Boolean(meta),
    ...(meta ?? {}),
    running: Boolean(meta && !meta.ended_at),
    steps: steps.map((s) => ({
      ts: s.ts,
      event: s.event,
      tool: s.tool,
      // One readable line: the command, path, or label change being acted on.
      summary: summariseToolInput(s.detail),
    })),
  };
}

/** Pull the human-meaningful field out of a tool-input blob. */
function summariseToolInput(detail: string | null): string {
  if (!detail) return '';
  let o: Record<string, unknown>;
  try { o = JSON.parse(detail) as Record<string, unknown>; } catch { return detail.slice(0, 160); }
  const pick = (o.command ?? o.file_path ?? o.pattern ?? o.reason ?? o.prompt
    ?? o.description ?? o.path) as string | undefined;
  if (typeof pick === 'string') return pick.slice(0, 200);
  if (o.removed || o.added) return `-${JSON.stringify(o.removed)} +${JSON.stringify(o.added)}`;
  if (o.project_id) {
    const bits = Object.entries(o)
      .filter(([k]) => k !== 'project_id')
      .map(([k, v]) => `${k}=${String(Array.isArray(v) ? v.join('|') : v).slice(0, 40)}`);
    return bits.join(' ').slice(0, 200);
  }
  return JSON.stringify(o).slice(0, 160);
}

/**
 * Loops config/loops.json enables, or null when the file is missing/invalid
 * (in which case the supervisor schedules everything, so nothing is parked).
 * Re-read per call: parking a loop should show up without a dashboard restart.
 */
function enabledLoopNames(): Set<string> | null {
  const cfg = readJson<{ enabled?: unknown }>(path.join(ROOT, 'config', 'loops.json'), {});
  return Array.isArray(cfg.enabled) && cfg.enabled.length
    ? new Set(cfg.enabled.map(String))
    : null;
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

  // A PARKED loop (absent from config/loops.json) is not scheduled at all, so
  // judging it against its cadence paints it red for a silence that is the
  // configuration working. "Overdue" and "switched off" must not look alike.
  const enabledLoops = enabledLoopNames();

  const heartbeats = rows<{ loop: string; last_run: string | null; last_ok: string | null; last_error: string | null }>(
    'SELECT * FROM heartbeats').map((h) => {
    const age = h.last_run ? (now - parseTs(h.last_run)) / 1000 : Infinity;
    const exp = EXPECTED_S[h.loop] || 600;
    const ranThisProcess = h.last_run ? parseTs(h.last_run) >= supStartMs : false;
    const parked = enabledLoops !== null && !enabledLoops.has(h.loop);
    return {
      ...h,
      age_s: Number.isFinite(age) ? Math.round(age) : null,
      expected_s: exp,
      parked,
      // amber past 1.25x schedule, red past 2x (matches the loop_dead rule)
      status: parked ? 'dim' : age < 1.25 * exp ? 'green' : age < 2 * exp ? 'amber' : 'red',
      stale: !parked && !ranThisProcess,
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

  // One tee scan per snapshot, shared by the running and recent panes.
  const ctxs = liveContexts();

  return {
    generated_at: new Date().toISOString(),
    db_path: DB_PATH,
    paused: fs.existsSync(path.join(ROOT, 'state', 'PAUSE')),
    dry_run: fs.existsSync(path.join(ROOT, 'state', 'DRY_RUN')),
    // GitLab reachability, read from the state/PAUSE-NETWORK park the
    // supervisor's circuit breaker writes. ALWAYS an object — the page
    // distinguishes "circuit: ok" from a missing key, and a missing key must
    // never be rendered as healthy.
    network: networkState(),
    drains,
    heartbeats,
    board,
    sessions: runningSessions(ctxs),
    sessions_recent: recentSessions(ctxs),
    usage: usage(),
    gates,
    events,
    blockers,
    // Control-plane state + the token the page needs to POST anything. Both
    // ride on this authorized GET; a cross-site request can read neither.
    control: { ...controlState(CONTROLS), token: CONTROLS.enabled ? controlToken() : null },
    model_windows: modelWindowTable(),
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

/**
 * Snapshot the /simple page polls every 3s. Three sections, one round trip:
 *   running — one card per active session with the transcript tail (the "what
 *             is this agent SAYING right now" question)
 *   loops   — one row per loop with running-or-idle state + the previous
 *             finished session for context
 *   done    — recent completed tickets (session ended in last 24h)
 *
 * Reuses liveContexts() for the context-window reading and readTranscript()
 * for the tail. Both are used by the full dashboard already; borrowing them
 * keeps /simple cheap and consistent with what /api/state reports.
 */
const LOOP_ORDER = ['pm', 'designer', 'devloop', 'codereview', 'qa', 'automation', 'orchestrator'];

function transcriptTail(sessionId: string, n = 5): { ts: string; kind: string; line: string }[] {
  const t = readTranscript(sessionId, 40);
  if (!t.found) return [];
  const lines: { ts: string; kind: string; line: string }[] = [];
  for (const e of t.entries) {
    if (e.kind === 'text') lines.push({ ts: e.ts, kind: 'text', line: e.text.split('\n')[0].slice(0, 200) });
    else if (e.kind === 'tool') lines.push({ ts: e.ts, kind: 'tool', line: `${e.name}  ${e.summary.slice(0, 160)}` });
    else if (e.kind === 'tool_error') lines.push({ ts: e.ts, kind: 'tool_error', line: `${e.name} ERR  ${e.text.slice(0, 160)}` });
    else if (e.kind === 'user') lines.push({ ts: e.ts, kind: 'user', line: e.text.split('\n')[0].slice(0, 200) });
  }
  return lines.slice(-n);
}

function simpleSnapshot() {
  const ctxMap = liveContexts();

  const activeRows = rows<{
    session_id: string; loop: string; ticket: number | null;
    model: string | null; started_at: string; turns: number;
  }>(`SELECT session_id, loop, ticket, model, started_at, turns
      FROM sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 20`);

  const running = activeRows.map((s) => {
    const ctx = ctxMap.get(s.session_id);
    const model = ctx?.model || s.model || null;
    const w = modelWindow(model);
    const used = ctx ? ctx.context_tokens : null;
    return {
      session_id: s.session_id,
      loop: s.loop,
      ticket: s.ticket,
      model: model || '(unknown)',
      started_at: s.started_at,
      turns: s.turns,
      context_tokens: used,
      context_max: w.max,
      context_pct: used === null ? null : Math.round((100 * used) / w.max),
      tail: transcriptTail(s.session_id, 6),
    };
  });

  const doneRows = rows<{
    session_id: string; loop: string; ticket: number | null; model: string | null;
    started_at: string; ended_at: string; turns: number; subtype: string | null;
  }>(`SELECT session_id, loop, ticket, model, started_at, ended_at, turns, subtype
      FROM sessions WHERE ended_at IS NOT NULL AND ticket IS NOT NULL
      AND ended_at > datetime('now', '-24 hour')
      ORDER BY ended_at DESC LIMIT 30`);
  const done = doneRows.map((s) => ({
    session_id: s.session_id, loop: s.loop, ticket: s.ticket, model: s.model,
    ended_at: s.ended_at, turns: s.turns, subtype: s.subtype || 'unknown',
    duration_s: Math.max(1, Math.round((parseTs(s.ended_at) - parseTs(s.started_at)) / 1000)),
  }));

  const loops = LOOP_ORDER.map((loop) => {
    const cur = running.find((r) => r.loop === loop);
    const prev = rows<{
      session_id: string; ticket: number | null; ended_at: string; subtype: string | null; turns: number;
    }>(`SELECT session_id, ticket, ended_at, subtype, turns FROM sessions
        WHERE loop = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1`, loop)[0];
    return {
      loop,
      running: Boolean(cur),
      current_ticket: cur?.ticket ?? null,
      current_model: cur?.model ?? null,
      current_context_pct: cur?.context_pct ?? null,
      current_started_at: cur?.started_at ?? null,
      last_ticket: prev?.ticket ?? null,
      last_ended_at: prev?.ended_at ?? null,
      last_subtype: prev?.subtype ?? null,
      last_turns: prev?.turns ?? null,
    };
  });

  return { generated_at: new Date().toISOString(), running, loops, done };
}

const INDEX_PATH = path.join(ROOT, 'dashboard', 'index.html');
const MAX_BODY = 64 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      // Drain rather than destroy: killing the socket mid-upload gives the
      // client a connection reset instead of a readable 413.
      if (size > MAX_BODY) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => (over
      ? reject(new ControlError('request body too large', 413))
      : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

/**
 * Shape checks that run BEFORE the body is parsed, so a cross-site form post is
 * refused as such rather than as malformed JSON:
 *   1. controls must be enabled at all (local bind, or Basic auth set);
 *   2. content-type must be JSON — a cross-site <form> cannot send that;
 *   3. Origin, when present, must match Host — blocks cross-site fetch.
 * Basic auth, when configured, has already been applied to every request; the
 * per-process token is checked in handleControlPost once the body is available.
 */
function assertRequestShape(req: http.IncomingMessage): void {
  if (!CONTROLS.enabled) throw new ControlError(CONTROLS.reason, 403);

  const ctype = String(req.headers['content-type'] || '');
  if (!ctype.toLowerCase().startsWith('application/json')) {
    throw new ControlError('control requests must be content-type: application/json', 415);
  }

  // An Origin we cannot parse is refused outright rather than compared. The
  // previous sentinel-string form fell through to the comparison below, which
  // happened to refuse too -- except when Host was itself absent, where two
  // empty strings would have matched and let the request through.
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin && origin !== 'null') {
    let originHost: string | null = null;
    try { originHost = new URL(origin).host; } catch { originHost = null; }
    if (originHost === null || originHost !== String(req.headers.host || '')) {
      throw new ControlError('cross-origin control request refused', 403);
    }
  }
}

async function handleControlPost(
  req: http.IncomingMessage, res: http.ServerResponse, action: string,
): Promise<void> {
  assertRequestShape(req);

  let body: Record<string, unknown> = {};
  const raw = await readBody(req);
  if (raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ControlError('body must be a JSON object', 400);
      }
      body = parsed as Record<string, unknown>;
    } catch (e) {
      if (e instanceof ControlError) throw e;
      throw new ControlError('body is not valid JSON', 400);
    }
  }
  // The per-process token, obtainable only from an authorized GET.
  const token = req.headers['x-oneloop-control'] ?? body.token;
  if (!verifyControlToken(token)) {
    throw new ControlError('missing or stale control token — reload the dashboard', 403);
  }

  sendJson(res, 200, dispatchControl(action, body));
}

const server = http.createServer((req, res) => {
  const fail = (err: unknown): void => {
    if (err instanceof ControlError) return sendJson(res, err.status, { ok: false, error: err.message });
    const e = err as { stack?: string };
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e?.stack || err));
  };

  try {
    const [url, qs] = (req.url || '/').split('?');
    const q = new URLSearchParams(qs || '');

    // ---- OTLP ingest (POST, loopback only) ----
    //
    // Deliberately ABOVE the Basic-auth gate. The emitter is the Claude Code
    // child process launched by src/run-iteration.ts; its OTel exporter is
    // configured entirely through env vars and has no way to carry HTTP
    // credentials. Loopback peers only, so binding the dashboard to a LAN or
    // Tailscale interface never turns this into an open write surface — and
    // spans are write-only here, they cannot read anything back out.
    if (url === '/otlp' || url.startsWith('/otlp/')) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'OTLP endpoints are POST only' }));
      }
      if (!isLoopbackPeer(req)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'OTLP ingest accepts loopback peers only' }));
      }
      handleOtlp(req, res, url).catch(fail);
      return;
    }

    if (!authorized(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="one-loop monitor"' });
      return res.end('auth required');
    }

    // ---- control plane (POST only) ----
    if (url.startsWith('/api/control/')) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'control endpoints are POST only' }));
      }
      handleControlPost(req, res, url.slice('/api/control/'.length)).catch(fail);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET' });
      return res.end('method not allowed');
    }

    if (url === '/api/state') return sendJson(res, 200, state());

    // The full readable timeline of ONE session — the agent's own text,
    // every tool call with its meaningful input, and the closing report.
    // /api/session/<id> says what it TOUCHED; this says what it DID and why,
    // which is what you need to judge whether the skill or prompt was any good.
    // Bounded server-side (newest N entries, each text block truncated) so a
    // 200k-token transcript cannot wedge the page. Must precede the
    // /api/session/ route below, whose id pattern rejects the /transcript tail.
    if (url.startsWith('/api/session/') && url.endsWith('/transcript')) {
      const id = decodeURIComponent(url.slice('/api/session/'.length, -'/transcript'.length));
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) {
        return sendJson(res, 400, { error: 'bad session id' });
      }
      const limit = Math.min(1000, Math.max(20, Number(q.get('limit')) || 300));
      return sendJson(res, 200, readTranscript(id, limit));
    }

    // Where the skills and prompts are failing: guard denials that keep firing,
    // runs that hog turns, wall-clock burned on waits, retry storms, tool mix,
    // and tool-result overflows — each finding naming the artefact to edit.
    //
    // Deliberately NOT on the 5 s poll: it scans a multi-day event window.
    // Cheap enough to hit on demand (tens of ms) and memoised for 20 s.
    if (url === '/api/friction') {
      const days = Math.min(90, Math.max(1, Number(q.get('days')) || 7));
      return sendJson(res, 200, frictionReport(days));
    }

    // Live activity for ONE session: what is this agent actually doing right
    // now? The session list answers "is it alive"; this answers "and doing
    // what", which is the question you actually have when a run looks stuck.
    if (url.startsWith('/api/session/')) {
      const id = decodeURIComponent(url.slice('/api/session/'.length));
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) {
        return sendJson(res, 400, { error: 'bad session id' });
      }
      return sendJson(res, 200, sessionActivity(id));
    }

    // ---- trace telemetry (dashboard/otlp.ts) ----

    // "All my loops at once": one row per LOOP_ID with its latest iteration,
    // span/trace/error counts and a live|idle|dead status from recency. This is
    // the entry point of the drill-down — loop -> trace -> span -> transcript.
    if (url === '/api/loops') return sendJson(res, 200, loopsSummary());

    // Recent traces, newest first, optionally narrowed to one LOOP_ID.
    if (url === '/api/traces') {
      return sendJson(res, 200, recentTraces({
        loop_id: q.get('loop_id'),
        limit: Number(q.get('limit')) || undefined,
      }));
    }

    // One trace, ALREADY NESTED into children[] server-side: orchestrator span
    // at the root, worker and subagent spans beneath, each node carrying the
    // resolved transcript path when its session has one.
    if (url.startsWith('/api/trace/')) {
      const id = decodeURIComponent(url.slice('/api/trace/'.length));
      if (!/^[0-9a-fA-F]{1,64}$/.test(id)) {
        return sendJson(res, 400, { error: 'bad trace id' });
      }
      return sendJson(res, 200, traceTree(id));
    }

    // Is telemetry actually arriving? Counters for the receiver itself —
    // the first thing to check when /api/loops is empty.
    if (url === '/api/otlp/stats') return sendJson(res, 200, otlpStats());

    if (url === '/api/controls') {
      return sendJson(res, 200, {
        generated_at: new Date().toISOString(),
        ...controlState(CONTROLS),
        token: CONTROLS.enabled ? controlToken() : null,
      });
    }

    // Context readings on their own — cheap enough to poll faster than
    // /api/state when watching an agent approach its window.
    if (url === '/api/context') {
      const ctxs = liveContexts();
      return sendJson(res, 200, {
        generated_at: new Date().toISOString(),
        sessions: runningSessions(ctxs),
        recent: recentSessions(ctxs),
        model_windows: modelWindowTable(),
      });
    }

    // Filtered event tail — the Events tab narrows without refetching /api/state.
    if (url === '/api/events') {
      const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 100));
      const where: string[] = [];
      const args: unknown[] = [];
      for (const [col, val] of [['loop', q.get('loop')], ['event', q.get('event')]] as const) {
        if (val) { where.push(`${col} = ?`); args.push(val); }
      }
      if (q.get('ticket')) { where.push('ticket = ?'); args.push(Number(q.get('ticket'))); }
      const sql = `SELECT ts, loop, session_id, ticket, event, tool, detail FROM events
                   ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                   ORDER BY id DESC LIMIT ?`;
      return sendJson(res, 200, { events: rows(sql, ...args, limit) });
    }

    if (url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }

    // Uncluttered live view (dashboard/simple.html). One page, one poll, no
    // controls. Exists because the main dashboard has grown 6 tabs and the
    // "what is the fleet doing RIGHT NOW" question deserves its own surface.
    if (url === '/simple' || url === '/simple.html') {
      const page = fs.readFileSync(path.join(ROOT, 'dashboard', 'simple.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(page);
    }
    if (url === '/api/simple') return sendJson(res, 200, simpleSnapshot());

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(INDEX_PATH));
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    fail(err);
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
  console.log(`[dashboard] controls: ${CONTROLS.enabled ? 'ON' : 'OFF'} (${CONTROLS.reason})`);
  if (fs.existsSync(path.join(ROOT, 'state', 'DRY_RUN'))) {
    console.log('[dashboard] DRY_RUN is ON — no GitLab writes will leave this machine');
  }
});

// Blocker detection: every minute, off the same SQLite data. Never fatal.
//
// DASH_BLOCKERS=off skips it. Two sweepers race the alerts dedup table and can
// double-post to Slack (dashboard/README.md), so a second dashboard instance —
// a spare port for testing, or a read-only viewer — must run with it off.
if (String(process.env.DASH_BLOCKERS || '').toLowerCase() === 'off') {
  console.log('[dashboard] blocker sweep: OFF (DASH_BLOCKERS=off)');
} else {
  startBlockerLoop(60_000);
}
