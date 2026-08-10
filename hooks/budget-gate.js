#!/usr/bin/env node
'use strict';
/**
 * SessionStart quota gate: refuse a new iteration when the fleet has used up
 * its share of the SUBSCRIPTION's usage windows; warn at 80%.
 *
 * This machine runs on a Claude Max subscription, not metered API billing, so
 * dollars are not the constraint — the rolling 5-hour and 7-day usage windows
 * are, and those windows are SHARED with Hassam's own interactive Claude Code
 * and claude.ai sessions. The gate therefore counts WEIGHTED TOKENS (see
 * config/budgets.json `weights`: output ~5x input, cache reads ~0.1x) against
 * a rolling-window ceiling and a daily ceiling, per loop and fleet-wide.
 * `total_cost_usd` is a client-side list-rate estimate that Anthropic states
 * "isn't relevant for billing purposes" for subscribers, and is ignored here.
 *
 * Blocking mechanism is unchanged: '"continue": false' is a universal stop
 * valid on every hook event, including SessionStart.
 *
 * Sources (first hit wins):
 *   fleet window : ONELOOP_WINDOW_TOKENS env > budgets.window_tokens > 4e6
 *   fleet day    : ONELOOP_DAY_TOKENS   env > budgets.day_tokens    > 12e6
 *   per-loop     : budgets.loops[role].{window_tokens,day_tokens}
 *   window length: budgets.window_hours > 5
 *
 * Usage comes from the quota_usage table, written by the supervisor from each
 * session's SDK result message (src/lib/quota.ts recordUsage).
 *
 * Also honours state/PAUSE-QUOTA — the auto-clearing park the supervisor sets
 * when a session actually trips a subscription limit. (state/PAUSE, the human
 * kill switch, is handled by hooks/pause-check.js and is never touched here.)
 *
 * Fail-open: no DB / no table / no config / query failure => exit 0 silently.
 * A monitoring failure must never block an iteration (failures are logged).
 */
const fs = require('node:fs');
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();
C.readInput();   // consume stdin; we only need env + DB

function num(x) {
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string' && x.trim() !== '' && Number.isFinite(+x)) return +x;
  return null;
}

let budgets = {};
try {
  budgets = JSON.parse(
    fs.readFileSync(path.join(C.ONELOOP, 'config', 'budgets.json'), 'utf8'));
} catch (err) {
  C.logFailure('budget-gate: config/budgets.json unreadable (using defaults)', err);
}

const r = C.canonicalRole(C.role());
const WINDOW_H = num(budgets.window_hours) ?? 5;
const WARN_PCT = (num(budgets.warn_pct) ?? 80) / 100;

const FLEET_WINDOW = num(process.env.ONELOOP_WINDOW_TOKENS) ??
  num(budgets.window_tokens) ?? 4000000;
const FLEET_DAY = num(process.env.ONELOOP_DAY_TOKENS) ??
  num(budgets.day_tokens) ?? 12000000;

const loops = budgets.loops || {};
const mine = loops[r] || loops[C.role()] || {};
const LOOP_WINDOW = num(mine.window_tokens);
const LOOP_DAY = num(mine.day_tokens);

// ------------------------------------------------- machine quota park
// Set by the supervisor when a session actually hit a subscription limit;
// self-clears once the stated reset passes. Distinct from state/PAUSE.
try {
  const f = path.join(C.STATE, 'PAUSE-QUOTA');
  if (fs.existsSync(f)) {
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    const until = Date.parse(p.until);
    if (Number.isFinite(until) && until > Date.now()) {
      C.feed('quota_block', { scope: 'rate_limit', until: p.until, kind: p.kind });
      C.emit({
        continue: false,
        stopReason: 'One Loop is parked: a Claude subscription usage limit was hit ' +
          `(${p.kind || 'rate_limit'}). No new iterations until ${p.until}, when the ` +
          'window resets and the park clears itself.',
      });
      process.exit(0);
    }
  }
} catch (err) {
  C.logFailure('budget-gate: PAUSE-QUOTA', err);   // fail-open, logged
}

// ------------------------------------------------------------- usage
const WINDOW_SQL = "ts > strftime('%Y-%m-%dT%H:%M:%fZ','now','-" + WINDOW_H + " hours')";
const DAY_SQL = "date(ts, 'localtime') = date('now', 'localtime')";

function used(period, where) {
  const out = C.dbQueryOne(
    'SELECT COALESCE(SUM(weighted_tokens), 0) FROM quota_usage WHERE ' +
    period + (where || '') + ';');
  if (out === null) return null;
  const v = parseFloat(out);
  return Number.isFinite(v) ? v : null;
}

const fleetWindow = used(WINDOW_SQL, '');
// null = no DB / no quota_usage table yet -> never block on a monitoring gap.
if (fleetWindow === null) process.exit(0);
const fleetDay = used(DAY_SQL, '') ?? 0;

const roleSql = " AND loop = '" + String(r).replace(/'/g, "''") + "'";
const loopWindow = LOOP_WINDOW !== null ? (used(WINDOW_SQL, roleSql) ?? 0) : null;
const loopDay = LOOP_DAY !== null ? (used(DAY_SQL, roleSql) ?? 0) : null;

const tok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M'
  : n >= 1e3 ? (n / 1e3).toFixed(0) + 'k' : String(Math.round(n)));

// ------------------------------------------------------------------ deny
function block(scope, usedTok, cap, what) {
  C.feed('quota_block', {
    scope, used_tokens: Math.round(usedTok), cap_tokens: cap, period: what,
  });
  const when = what === 'daily' ? 'until tomorrow' : `until the ${WINDOW_H}h window rolls over`;
  C.emit({
    continue: false,
    stopReason: `One Loop ${scope === 'fleet' ? 'fleet' : `'${scope}' loop`} ${what} quota ` +
      `reached: ${tok(usedTok)} of ${tok(cap)} weighted tokens. That allowance is a share of a ` +
      'Claude subscription usage window which the human also needs for his own interactive ' +
      `sessions — no new ${scope === 'fleet' ? '' : scope + ' '}iterations ${when}. ` +
      'Raise config/budgets.json (or ONELOOP_WINDOW_TOKENS/ONELOOP_DAY_TOKENS) to override.',
  });
  process.exit(0);
}

if (fleetWindow >= FLEET_WINDOW) block('fleet', fleetWindow, FLEET_WINDOW, `${WINDOW_H}h-window`);
if (fleetDay >= FLEET_DAY) block('fleet', fleetDay, FLEET_DAY, 'daily');
if (LOOP_WINDOW !== null && loopWindow >= LOOP_WINDOW) {
  block(r, loopWindow, LOOP_WINDOW, `${WINDOW_H}h-window`);
}
if (LOOP_DAY !== null && loopDay >= LOOP_DAY) block(r, loopDay, LOOP_DAY, 'daily');

// ------------------------------------------------------------------ warn
const today = new Date().toISOString().slice(0, 10);
function warnOnce(flagName, scope, usedTok, cap, what) {
  const flag = path.join(C.STATE, flagName);
  if (fs.existsSync(flag)) return false;
  try {
    fs.mkdirSync(C.STATE, { recursive: true });
    fs.writeFileSync(flag, '');
  } catch (err) { C.logFailure('budget-gate: warn flag', err); }
  C.feed('quota_warn', {
    scope, used_tokens: Math.round(usedTok), cap_tokens: cap, period: what,
  });
  const pct = Math.round((100 * usedTok) / cap);
  // blockers.ts sees quota events and posts the 80% alert to #oneloop-alerts
  C.emit({
    systemMessage: `One Loop ${scope === 'fleet' ? '' : `'${scope}' `}${what} quota at ` +
      `${tok(usedTok)} / ${tok(cap)} weighted tokens (${pct}%).`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `Quota note: ${pct}% of the ${what} ${scope === 'fleet' ? 'fleet' : `'${scope}' loop`} ` +
        'token allowance is already used. This allowance is a slice of a Claude subscription ' +
        'window shared with the human\'s own interactive sessions. Be economical: no ' +
        'exploratory detours, no re-reading files you already read, finish the assigned task.',
    },
  });
  return true;
}

const hour = new Date().toISOString().slice(0, 13).replace(/:/g, '');
if (fleetWindow >= WARN_PCT * FLEET_WINDOW) {
  warnOnce(`.quota-warned-fleet-w-${hour}`, 'fleet', fleetWindow, FLEET_WINDOW, `${WINDOW_H}h-window`);
} else if (fleetDay >= WARN_PCT * FLEET_DAY) {
  warnOnce(`.quota-warned-fleet-d-${today}`, 'fleet', fleetDay, FLEET_DAY, 'daily');
} else if (LOOP_WINDOW !== null && loopWindow >= WARN_PCT * LOOP_WINDOW) {
  warnOnce(`.quota-warned-${r}-w-${hour}`, r, loopWindow, LOOP_WINDOW, `${WINDOW_H}h-window`);
} else if (LOOP_DAY !== null && loopDay >= WARN_PCT * LOOP_DAY) {
  warnOnce(`.quota-warned-${r}-d-${today}`, r, loopDay, LOOP_DAY, 'daily');
}

process.exit(0);
