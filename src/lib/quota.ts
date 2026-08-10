/**
 * src/lib/quota.ts — subscription quota accounting for One Loop.
 *
 * WHY THIS EXISTS
 * This fleet runs on a Claude Max 20x subscription, not metered API billing.
 * `total_cost_usd` from the SDK is a client-side estimate at list rates and,
 * per Anthropic, "isn't relevant for billing purposes" on Pro/Max — so the
 * old dollar cap measured the wrong quantity entirely. The real constraints
 * are the subscription's rolling 5-hour and 7-day usage windows, and those
 * windows are SHARED between this fleet, Hassam's interactive Claude Code,
 * and claude.ai. Every token the fleet burns is a token he cannot use.
 *
 * WHAT WE CAN AND CANNOT MEASURE
 *   - EXACT, always available: the fleet's own token usage, summed from each
 *     session's result message (`modelUsage` / `usage`). That is what the
 *     ceilings in config/budgets.json gate on. This is the load-bearing path.
 *   - ACCOUNT-WIDE window utilisation (fleet + human) is only exposed by
 *     Claude Code through the interactive status line's `rate_limits` stdin
 *     field. That is rendered by the TUI and is NOT emitted for headless /
 *     SDK sessions, so the fleet cannot self-report it. If a status-line
 *     harvester is installed (see README) we read its snapshot file; if not,
 *     we degrade to the fleet's own ceilings. Conservative choice: a missing
 *     or stale signal NEVER unblocks anything — it only ever removes an
 *     extra reason to pause.
 *   - There is no HTTP status, OTel metric, hook payload, or SDK field that
 *     reports remaining subscription quota. Verified against current docs.
 *
 * PUBLIC API: recordUsage(), windowUsage(), shouldPause(), detectRateLimit()
 * plus the PAUSE-QUOTA touch-file helpers.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT, budgetsConfig } from '../config.js';
import { db, logEvent } from './db.js';

// ---------------------------------------------------------------- config

export interface QuotaWeights {
  input: number; output: number; cache_creation: number; cache_read: number;
}
export interface QuotaConfig {
  weights: QuotaWeights;
  windowHours: number;
  windowTokens: number;
  dayTokens: number;
  warnPct: number;
  pauseAtFiveHourPct: number;
  pauseAtSevenDayPct: number;
  signalMaxAgeMin: number;
  loops: Record<string, { window_tokens: number; day_tokens: number }>;
  usdCapEstimate: number;
  sessionPauseMinutes: number;
  weeklyPauseMinutes: number;
}

const DEFAULTS: QuotaConfig = {
  weights: { input: 1, output: 5, cache_creation: 1.25, cache_read: 0.1 },
  windowHours: 5,
  windowTokens: 4_000_000,
  dayTokens: 12_000_000,
  warnPct: 80,
  pauseAtFiveHourPct: 70,
  pauseAtSevenDayPct: 70,
  signalMaxAgeMin: 90,
  loops: {},
  usdCapEstimate: 40,
  sessionPauseMinutes: 60,
  weeklyPauseMinutes: 360,
};

const num = (v: unknown, fallback: number): number =>
  (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) && +v >= 0 ? +v
      : fallback);

/** Read config/budgets.json fresh every call so live tuning applies without a restart. */
export function quotaConfig(): QuotaConfig {
  let raw: Record<string, any> = {};
  try { raw = budgetsConfig() as unknown as Record<string, any>; } catch { /* defaults */ }
  const w = raw.weights ?? {};
  const r = raw.reserve ?? {};
  const p = raw.pause_defaults ?? {};
  const loops: QuotaConfig['loops'] = {};
  for (const [name, v] of Object.entries(raw.loops ?? {})) {
    const o = v as Record<string, unknown>;
    loops[name] = {
      window_tokens: num(o?.window_tokens, 0),
      day_tokens: num(o?.day_tokens, 0),
    };
  }
  // Env overrides: quick knobs for "let the fleet have more/less rope tonight".
  return {
    weights: {
      input: num(w.input, DEFAULTS.weights.input),
      output: num(w.output, DEFAULTS.weights.output),
      cache_creation: num(w.cache_creation, DEFAULTS.weights.cache_creation),
      cache_read: num(w.cache_read, DEFAULTS.weights.cache_read),
    },
    windowHours: num(raw.window_hours, DEFAULTS.windowHours) || DEFAULTS.windowHours,
    windowTokens: num(process.env.ONELOOP_WINDOW_TOKENS, num(raw.window_tokens, DEFAULTS.windowTokens)),
    dayTokens: num(process.env.ONELOOP_DAY_TOKENS, num(raw.day_tokens, DEFAULTS.dayTokens)),
    warnPct: num(raw.warn_pct, DEFAULTS.warnPct),
    pauseAtFiveHourPct: num(process.env.ONELOOP_RESERVE_PCT,
      num(r.pause_at_five_hour_pct, DEFAULTS.pauseAtFiveHourPct)),
    pauseAtSevenDayPct: num(r.pause_at_seven_day_pct, DEFAULTS.pauseAtSevenDayPct),
    signalMaxAgeMin: num(r.signal_max_age_min, DEFAULTS.signalMaxAgeMin),
    loops,
    usdCapEstimate: num(raw.usd_cap_estimate, DEFAULTS.usdCapEstimate),
    sessionPauseMinutes: num(p.session_minutes, DEFAULTS.sessionPauseMinutes),
    weeklyPauseMinutes: num(p.weekly_minutes, DEFAULTS.weeklyPauseMinutes),
  };
}

// ---------------------------------------------------------------- ledger

/**
 * Own table, own DDL. Deliberately NOT a column bolted onto `events` or
 * `sessions`: those DDLs are duplicated in src/lib/db.ts, dashboard/db.ts and
 * hooks/_common.js, and whichever process opens the DB first wins — adding a
 * column there invites silent drift. Same DDL is mirrored in dashboard/db.ts
 * so the monitor can start standalone.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS quota_usage (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  loop                  TEXT NOT NULL,
  session_id            TEXT,
  kind                  TEXT,                  -- trigger|worker|monitor
  ticket                INTEGER,
  model                 TEXT,
  input_tokens          INTEGER DEFAULT 0,
  output_tokens         INTEGER DEFAULT 0,
  cache_read_tokens     INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  weighted_tokens       REAL    DEFAULT 0,     -- the gated quantity
  cost_usd_estimate     REAL    DEFAULT 0      -- list-rate estimate; NOT a charge
);
CREATE INDEX IF NOT EXISTS idx_quota_ts   ON quota_usage(ts);
CREATE INDEX IF NOT EXISTS idx_quota_loop ON quota_usage(loop, ts);
`);

export interface RawTokens {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * Normalise tokens out of an SDK result message. Two shapes exist and they
 * disagree on casing: `modelUsage[model]` is camelCase (inputTokens…) while
 * top-level `usage` is snake_case (input_tokens…, mapped from BetaUsage).
 * modelUsage wins when present because it also gives us the per-model split;
 * `usage` is the fallback. Both are read defensively — @anthropic-ai/sdk is
 * not installed here, so the compile-time types are unavailable anyway.
 */
export function tokensFromResult(result: any): { tokens: RawTokens; models: string[] } {
  const out: RawTokens = {
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
  };
  const models: string[] = [];
  const mu = result?.modelUsage;
  if (mu && typeof mu === 'object' && Object.keys(mu).length) {
    for (const [model, v] of Object.entries<any>(mu)) {
      models.push(model);
      out.input_tokens += int(v?.inputTokens);
      out.output_tokens += int(v?.outputTokens);
      out.cache_read_tokens += int(v?.cacheReadInputTokens);
      out.cache_creation_tokens += int(v?.cacheCreationInputTokens);
    }
    return { tokens: out, models };
  }
  const u = result?.usage;
  if (u && typeof u === 'object') {
    out.input_tokens = int(u.input_tokens);
    out.output_tokens = int(u.output_tokens);
    out.cache_read_tokens = int(u.cache_read_input_tokens);
    out.cache_creation_tokens = int(u.cache_creation_input_tokens);
  }
  return { tokens: out, models };
}

/** Raw counts -> the single comparable number every cap is expressed in. */
export function weigh(t: RawTokens, w: QuotaWeights = quotaConfig().weights): number {
  return t.input_tokens * w.input
    + t.output_tokens * w.output
    + t.cache_creation_tokens * w.cache_creation
    + t.cache_read_tokens * w.cache_read;
}

export interface RecordUsageInput {
  loop: string;
  sessionId?: string | null;
  kind?: string | null;
  ticket?: number | null;
  model?: string | null;
  result: any;              // the SDK result message
}

/** Persist one session's token burn. Returns the weighted total booked. */
export function recordUsage(o: RecordUsageInput): { weighted: number; tokens: RawTokens } {
  const { tokens, models } = tokensFromResult(o.result);
  const weighted = weigh(tokens);
  const costEstimate = Number(o.result?.total_cost_usd) || 0;
  try {
    db.prepare(
      `INSERT INTO quota_usage
         (loop, session_id, kind, ticket, model, input_tokens, output_tokens,
          cache_read_tokens, cache_creation_tokens, weighted_tokens, cost_usd_estimate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      o.loop, o.sessionId ?? null, o.kind ?? null, o.ticket ?? null,
      o.model ?? (models.join(',') || null),
      tokens.input_tokens, tokens.output_tokens,
      tokens.cache_read_tokens, tokens.cache_creation_tokens,
      weighted, costEstimate,
    );
  } catch (e) {
    // Accounting must never kill an iteration; a missed row only makes the
    // gate more permissive for one session, and the next one re-reads truth.
    logEvent({ loop: o.loop, event: 'quota_record_error', detail: String(e).slice(0, 200) });
  }
  return { weighted, tokens };
}

// ---------------------------------------------------------------- reads

export interface LoopUsage {
  loop: string;
  window: number;
  day: number;
  windowCap: number | null;
  dayCap: number | null;
  windowPct: number | null;
  dayPct: number | null;
}
export interface WindowUsage {
  windowHours: number;
  windowTokens: number;      // fleet burn in the rolling window
  dayTokens: number;         // fleet burn today (local day)
  windowCap: number;
  dayCap: number;
  windowPct: number;
  dayPct: number;
  usdEstimateToday: number;  // ESTIMATE ONLY — never billed
  byLoop: LoopUsage[];
  windowStart: string;       // ISO
}

const pct = (used: number, cap: number): number =>
  cap > 0 ? Math.round((100 * used) / cap) : 0;

const q = <T>(sql: string, ...params: unknown[]): T[] => {
  try { return db.prepare(sql).all(...(params as [])) as T[]; } catch { return []; }
};

/**
 * Fleet consumption in the rolling window and today.
 * Window edge is `now - window_hours`, matching the documented 5-hour
 * subscription session window. Note this is a ROLLING approximation of an
 * anchored window we cannot observe — it errs strict (a burst inside the last
 * 5 h always counts), which is the safe direction.
 */
export function windowUsage(): WindowUsage {
  const cfg = quotaConfig();
  const since = `-${cfg.windowHours} hours`;
  const win = q<{ w: number }>(
    `SELECT COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?)`, since)[0]?.w ?? 0;
  const day = q<{ w: number; usd: number }>(
    `SELECT COALESCE(SUM(weighted_tokens), 0) w, COALESCE(SUM(cost_usd_estimate), 0) usd
     FROM quota_usage WHERE date(ts, 'localtime') = date('now', 'localtime')`)[0]
    ?? { w: 0, usd: 0 };

  const winByLoop = new Map(q<{ loop: string; w: number }>(
    `SELECT loop, COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?) GROUP BY loop`, since)
    .map((r) => [r.loop, r.w]));
  const dayByLoop = new Map(q<{ loop: string; w: number }>(
    `SELECT loop, COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE date(ts, 'localtime') = date('now', 'localtime') GROUP BY loop`)
    .map((r) => [r.loop, r.w]));

  const names = [...new Set([...Object.keys(cfg.loops), ...winByLoop.keys(), ...dayByLoop.keys()])];
  const byLoop: LoopUsage[] = names.map((loop) => {
    const caps = cfg.loops[loop];
    const wv = winByLoop.get(loop) ?? 0;
    const dv = dayByLoop.get(loop) ?? 0;
    return {
      loop,
      window: Math.round(wv),
      day: Math.round(dv),
      windowCap: caps?.window_tokens ?? null,
      dayCap: caps?.day_tokens ?? null,
      windowPct: caps?.window_tokens ? pct(wv, caps.window_tokens) : null,
      dayPct: caps?.day_tokens ? pct(dv, caps.day_tokens) : null,
    };
  }).sort((a, b) => b.window - a.window || b.day - a.day);

  return {
    windowHours: cfg.windowHours,
    windowTokens: Math.round(win),
    dayTokens: Math.round(day.w),
    windowCap: cfg.windowTokens,
    dayCap: cfg.dayTokens,
    windowPct: pct(win, cfg.windowTokens),
    dayPct: pct(day.w, cfg.dayTokens),
    usdEstimateToday: +(day.usd || 0).toFixed(2),
    byLoop,
    windowStart: new Date(Date.now() - cfg.windowHours * 3600e3).toISOString(),
  };
}

// -------------------------------------------------- account-wide signal

export interface RateLimitSignal {
  fiveHourPct: number | null;
  fiveHourResetsAt: number | null;   // unix seconds
  sevenDayPct: number | null;
  sevenDayResetsAt: number | null;
  ageMinutes: number;
  stale: boolean;
  source: string;
}

/** Where a status-line harvester is expected to drop its stdin snapshot. */
export const SIGNAL_PATH = process.env.ONELOOP_RATELIMIT_SIGNAL
  ?? join(homedir(), '.claude', 'state', 'ratelimit.json');

/**
 * The ONLY first-party signal for account-wide (fleet + human) window
 * utilisation is `rate_limits` on the status-line stdin payload, which is
 * emitted for Pro/Max only, only after the first API response, and only in
 * interactive sessions — the fleet cannot produce it. If Hassam installs the
 * harvester documented in the README, we read it here. Absent/unreadable/
 * stale => null, and shouldPause() simply loses one reason to pause.
 */
export function readRateLimitSignal(): RateLimitSignal | null {
  try {
    if (!existsSync(SIGNAL_PATH)) return null;
    const raw = JSON.parse(readFileSync(SIGNAL_PATH, 'utf8'));
    const rl = raw?.rate_limits ?? raw;
    const five = rl?.five_hour ?? null;
    const seven = rl?.seven_day ?? null;
    if (!five && !seven) return null;
    // Prefer an explicit harvest timestamp; fall back to the newest resets_at
    // minus its window, and finally to file mtime semantics via `captured_at`.
    const capturedMs = Number(raw?.captured_at_ms)
      || (Number(raw?.captured_at) ? Number(raw.captured_at) * 1000 : 0)
      || 0;
    const ageMinutes = capturedMs ? (Date.now() - capturedMs) / 60000 : 0;
    const cfg = quotaConfig();
    return {
      fiveHourPct: Number.isFinite(Number(five?.used_percentage)) ? Number(five.used_percentage) : null,
      fiveHourResetsAt: Number(five?.resets_at) || null,
      sevenDayPct: Number.isFinite(Number(seven?.used_percentage)) ? Number(seven.used_percentage) : null,
      sevenDayResetsAt: Number(seven?.resets_at) || null,
      ageMinutes: Math.round(ageMinutes),
      stale: capturedMs ? ageMinutes > cfg.signalMaxAgeMin : false,
      source: SIGNAL_PATH,
    };
  } catch {
    return null;                     // never let a bad file stop the fleet
  }
}

// ---------------------------------------------------------- quota pause

/**
 * state/PAUSE-QUOTA — machine-set, auto-clearing. DELIBERATELY a different
 * file from state/PAUSE: PAUSE is the human's kill switch and nothing here
 * ever creates, touches, or removes it.
 */
export const QUOTA_PAUSE = join(ROOT, 'state', 'PAUSE-QUOTA');

export interface QuotaPause { until: string; reason: string; kind: string; set_at: string }

export function quotaPause(): QuotaPause | null {
  try {
    if (!existsSync(QUOTA_PAUSE)) return null;
    const p = JSON.parse(readFileSync(QUOTA_PAUSE, 'utf8')) as QuotaPause;
    const until = Date.parse(p.until);
    if (!Number.isFinite(until)) return null;          // unparseable => ignore
    if (until <= Date.now()) {                          // window reset: auto-clear
      clearQuotaPause('expired');
      return null;
    }
    return p;
  } catch {
    return null;
  }
}

export function setQuotaPause(untilMs: number, reason: string, kind = 'rate_limit'): void {
  try {
    mkdirSync(join(ROOT, 'state'), { recursive: true });
    const p: QuotaPause = {
      until: new Date(untilMs).toISOString(),
      reason: reason.slice(0, 300),
      kind,
      set_at: new Date().toISOString(),
    };
    writeFileSync(QUOTA_PAUSE, JSON.stringify(p, null, 2));
    logEvent({ loop: 'supervisor', event: 'quota_pause', detail: JSON.stringify(p).slice(0, 400) });
    console.warn(`[quota] fleet PAUSED until ${p.until} — ${p.reason}`);
  } catch (e) {
    logEvent({ loop: 'supervisor', event: 'quota_pause_error', detail: String(e).slice(0, 200) });
  }
}

export function clearQuotaPause(why = 'manual'): void {
  try {
    if (!existsSync(QUOTA_PAUSE)) return;
    rmSync(QUOTA_PAUSE, { force: true });
    logEvent({ loop: 'supervisor', event: 'quota_resume', detail: why });
    console.log(`[quota] quota pause cleared (${why}) — fleet may claim work again`);
  } catch { /* next check retries */ }
}

// ------------------------------------------------------ the gate itself

export interface PauseDecision {
  pause: boolean;
  reason: string | null;
  scope: 'none' | 'quota_pause' | 'reserve_5h' | 'reserve_7d' | 'window' | 'day' | 'loop';
  until?: string;
}

/**
 * Should the fleet (optionally: this one loop) hold off claiming new work?
 * Checked in precedence order, most authoritative first. Everything here is
 * about NEW work — sessions already running are untouched, exactly like the
 * old budget gate.
 */
export function shouldPause(loop?: string): PauseDecision {
  const cfg = quotaConfig();

  const qp = quotaPause();
  if (qp) {
    return { pause: true, scope: 'quota_pause', until: qp.until,
      reason: `subscription limit hit (${qp.kind}); parked until ${qp.until} — ${qp.reason}` };
  }

  // Account-wide reserve. Only fires when a fresh harvested signal exists.
  const sig = readRateLimitSignal();
  if (sig && !sig.stale) {
    if (sig.fiveHourPct != null && sig.fiveHourPct >= cfg.pauseAtFiveHourPct) {
      return { pause: true, scope: 'reserve_5h',
        until: sig.fiveHourResetsAt ? new Date(sig.fiveHourResetsAt * 1000).toISOString() : undefined,
        reason: `5h window ${sig.fiveHourPct.toFixed(1)}% used account-wide (pause at ` +
          `${cfg.pauseAtFiveHourPct}%) — the rest is reserved for interactive work` };
    }
    if (sig.sevenDayPct != null && sig.sevenDayPct >= cfg.pauseAtSevenDayPct) {
      return { pause: true, scope: 'reserve_7d',
        until: sig.sevenDayResetsAt ? new Date(sig.sevenDayResetsAt * 1000).toISOString() : undefined,
        reason: `7-day window ${sig.sevenDayPct.toFixed(1)}% used account-wide (pause at ` +
          `${cfg.pauseAtSevenDayPct}%) — the rest is reserved for interactive work` };
    }
  }

  const u = windowUsage();
  if (u.windowTokens >= u.windowCap) {
    return { pause: true, scope: 'window',
      reason: `fleet used ${u.windowTokens.toLocaleString()} weighted tokens in the last ` +
        `${cfg.windowHours}h of its ${u.windowCap.toLocaleString()} allowance` };
  }
  if (u.dayTokens >= u.dayCap) {
    return { pause: true, scope: 'day',
      reason: `fleet used ${u.dayTokens.toLocaleString()} weighted tokens today of its ` +
        `${u.dayCap.toLocaleString()} allowance` };
  }
  if (loop) {
    const l = u.byLoop.find((x) => x.loop === loop);
    if (l && l.windowCap && l.window >= l.windowCap) {
      return { pause: true, scope: 'loop',
        reason: `'${loop}' used ${l.window.toLocaleString()} of ${l.windowCap.toLocaleString()} ` +
          `weighted tokens in the last ${cfg.windowHours}h` };
    }
    if (l && l.dayCap && l.day >= l.dayCap) {
      return { pause: true, scope: 'loop',
        reason: `'${loop}' used ${l.day.toLocaleString()} of ${l.dayCap.toLocaleString()} ` +
          'weighted tokens today' };
    }
  }
  return { pause: false, scope: 'none', reason: null };
}

// -------------------------------------------------- rate-limit detection

export interface RateLimitHit {
  hit: boolean;
  kind: 'session' | 'weekly' | 'opus' | 'rate_limit' | 'unknown';
  resetAtMs: number | null;
  evidence: string;
}

/**
 * Reset-time parsing for the documented strings:
 *   "You've hit your session limit · resets 3:45pm"
 *   "You've hit your weekly limit · resets Mon 12:00am"
 * Times are LOCAL and have no date, so we resolve to the next future
 * occurrence. Anything we cannot parse returns null and the caller falls back
 * to config pause_defaults — we never guess a reset time optimistically.
 */
export function parseResetAt(text: string, now = new Date()): number | null {
  if (!text) return null;
  // ISO / epoch forms first (future-proofing: some surfaces emit these).
  const iso = text.match(/resets?(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i);
  if (iso) {
    const t = Date.parse(iso[1]);
    if (Number.isFinite(t)) return t;
  }
  const epoch = text.match(/resets_at["'\s:]+(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;

  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const m = text.match(
    /resets?\s+(?:at\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  const [, dayName, hh, mm, ampm] = m;
  let hour = Number(hh);
  if (ampm) {
    const pm = ampm.toLowerCase() === 'pm';
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  if (hour > 23) return null;
  const d = new Date(now);
  d.setHours(hour, mm ? Number(mm) : 0, 0, 0);
  if (dayName) {
    const target = DAYS.indexOf(dayName.toLowerCase().slice(0, 3));
    let delta = (target - d.getDay() + 7) % 7;
    if (delta === 0 && d.getTime() <= now.getTime()) delta = 7;
    d.setDate(d.getDate() + delta);
  } else if (d.getTime() <= now.getTime()) {
    d.setDate(d.getDate() + 1);      // next occurrence of that clock time
  }
  return d.getTime();
}

// Deliberately generous. Exact strings are documented, but they are UI text
// that can be reworded, and the SDK does not expose a rate-limit result
// subtype — so match structurally where possible and broadly on text.
const LIMIT_PATTERNS: { re: RegExp; kind: RateLimitHit['kind'] }[] = [
  { re: /you'?ve\s+hit\s+your\s+opus\s+limit/i, kind: 'opus' },
  { re: /you'?ve\s+hit\s+your\s+weekly\s+limit/i, kind: 'weekly' },
  { re: /you'?ve\s+hit\s+your\s+session\s+limit/i, kind: 'session' },
  { re: /you'?ve\s+hit\s+your\s+[\w\s-]{0,24}limit/i, kind: 'unknown' },
  { re: /claude\s+(ai\s+)?usage\s+limit\s+reached/i, kind: 'session' },
  { re: /\b(usage|weekly|session|opus)\s+limit\s+(reached|exceeded|hit)\b/i, kind: 'unknown' },
  { re: /\bquota\s+(exceeded|exhausted|reached)\b/i, kind: 'unknown' },
  { re: /\brate[\s_-]?limit(ed|_error)?\b/i, kind: 'rate_limit' },
  { re: /\brequest\s+rejected\s+\(429\)/i, kind: 'rate_limit' },
  { re: /\b429\b/, kind: 'rate_limit' },
  { re: /upgrade\s+to\s+increase\s+your\s+usage\s+limit/i, kind: 'unknown' },
  { re: /usage\s+credits\s+required/i, kind: 'unknown' },
];

// 529 / transient capacity is NOT a quota event — the docs are explicit that
// it does not count against quota and is retried automatically. Parking the
// fleet for an hour on a 529 would be a self-inflicted outage.
const NOT_QUOTA = [
  /\b529\b/,
  /overloaded/i,
  /temporarily\s+limiting\s+requests\s+\(not\s+your\s+usage\s+limit\)/i,
];

/**
 * Look for a subscription limit in anything a session produced: result
 * message (subtype/errors/result text), assistant messages carrying
 * `error: 'rate_limit'`, and system retry frames (`api_retry`, whose
 * `error`/`error_status` fields are documented for newer CLIs and simply
 * absent on older ones).
 */
export function detectRateLimit(signals: unknown[]): RateLimitHit {
  const miss: RateLimitHit = { hit: false, kind: 'unknown', resetAtMs: null, evidence: '' };
  const texts: string[] = [];
  let structural: RateLimitHit['kind'] | null = null;

  for (const s of signals) {
    if (s == null) continue;
    if (typeof s === 'string') { texts.push(s); continue; }
    const m = s as any;
    // Structural: assistant/system frames name the error class directly.
    if (m.error === 'rate_limit' || m.error?.type === 'rate_limit_error') structural = 'rate_limit';
    if (m.error_status === 429 || m.status === 429) structural = 'rate_limit';
    if (m.subtype === 'api_retry' && typeof m.error === 'string') texts.push(m.error);
    if (typeof m.error === 'string') texts.push(m.error);
    if (Array.isArray(m.errors)) texts.push(...m.errors.map(String));
    if (typeof m.message === 'string') texts.push(m.message);
    if (typeof m.stopReason === 'string') texts.push(m.stopReason);

    // A SUCCEEDED session by definition did not hit a limit, and its own prose
    // may legitimately discuss rate limits (the orchestrator digest literally
    // contains quota state). Never scan agent-authored text on success —
    // that would park the whole fleet because a report mentioned the words.
    const succeeded = m.type === 'result' && m.subtype === 'success' && !m.is_error;
    if (succeeded) continue;
    if (typeof m.result === 'string') texts.push(m.result);
    if (m.message?.content) {
      try { texts.push(JSON.stringify(m.message.content)); } catch { /* ignore */ }
    }
  }

  const blob = texts.filter(Boolean).join('\n').slice(0, 20000);
  if (blob && NOT_QUOTA.some((re) => re.test(blob)) && !/you'?ve\s+hit\s+your/i.test(blob)) {
    return miss;                                    // transient capacity, not quota
  }
  for (const { re, kind } of LIMIT_PATTERNS) {
    const m = blob.match(re);
    if (m) {
      return {
        hit: true, kind,
        resetAtMs: parseResetAt(blob),
        evidence: blob.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 160).trim(),
      };
    }
  }
  if (structural) return { hit: true, kind: structural, resetAtMs: null, evidence: 'error=rate_limit' };
  return miss;
}

/**
 * Detector + reaction in one call: park the fleet until the window resets.
 * Returns true if a pause was set.
 */
export function reactToRateLimit(loop: string, signals: unknown[]): boolean {
  const hit = detectRateLimit(signals);
  if (!hit.hit) return false;
  const cfg = quotaConfig();
  const fallbackMin = hit.kind === 'weekly' ? cfg.weeklyPauseMinutes : cfg.sessionPauseMinutes;
  // Clamp: a weekly reset legitimately lands up to 7 days out, but a
  // mis-parsed clock time must never be able to park the fleet indefinitely.
  // A human can always resume immediately by deleting state/PAUSE-QUOTA.
  const MAX_PARK_MS = 7 * 24 * 3600_000;
  const until = Math.min(
    hit.resetAtMs && hit.resetAtMs > Date.now()
      ? hit.resetAtMs + 60_000                   // +1 min slack past the stated reset
      : Date.now() + fallbackMin * 60_000,
    Date.now() + MAX_PARK_MS,
  );
  const existing = quotaPause();
  // Never shorten an existing pause — later evidence only extends the park.
  if (existing && Date.parse(existing.until) >= until) return true;
  logEvent({
    loop, event: 'rate_limit_hit',
    detail: JSON.stringify({ kind: hit.kind, evidence: hit.evidence.slice(0, 200) }).slice(0, 400),
  });
  setQuotaPause(until, `${loop}: ${hit.evidence || hit.kind}`, hit.kind);
  return true;
}
