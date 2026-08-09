#!/usr/bin/env node
'use strict';
/**
 * SessionStart gate: refuse a new iteration past the daily cap; warn at 80%.
 *
 * Blocking mechanism: '"continue": false' is a universal stop valid on every
 * hook event, including SessionStart. Reads spend from state/oneloop.db
 * (cost_usd is written by the supervisor from the SDK result message's
 * total_cost_usd) and caps from config/budgets.json.
 *
 * Caps resolved (first hit wins):
 *   global : ONELOOP_DAILY_CAP_USD env > budgets.daily_cap_usd | dailyCapUsd
 *            | global | total > default 25
 *   per-loop: budgets.per_loop[role] | budgets.loops[role] | budgets[role]
 *
 * Fail-open: no DB / no config / query failure => exit 0 silently -- never
 * block an iteration on a monitoring failure (failures are logged).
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
const CAP = num(process.env.ONELOOP_DAILY_CAP_USD) ??
  num(budgets.daily_cap_usd) ?? num(budgets.dailyCapUsd) ??
  num(budgets.global) ?? num(budgets.total) ?? 25;
const perLoop = budgets.per_loop || budgets.perLoop || budgets.loops || {};
const LOOP_CAP = num(perLoop[r]) ?? num(perLoop[C.role()]) ??
  (typeof budgets[r] === 'number' ? budgets[r] : null);

function spend(where) {
  const out = C.dbQueryOne(
    'SELECT COALESCE(SUM(cost_usd), 0) FROM events ' +
    "WHERE cost_usd IS NOT NULL AND date(ts) = date('now', 'localtime')" +
    (where || '') + ';');
  if (out === null) return null;
  const v = parseFloat(out);
  return Number.isFinite(v) ? v : null;
}

const globalSpent = spend('');
if (globalSpent === null) process.exit(0);   // no DB yet -- never block on monitoring failure

const roleSql = "'" + String(r).replace(/'/g, "''") + "'";
const loopSpent = LOOP_CAP !== null ? spend(' AND loop = ' + roleSql) : null;

// ------------------------------------------------------------------ deny
if (globalSpent >= CAP) {
  C.feed('budget_block', { scope: 'global', spent_usd: +globalSpent.toFixed(4), cap_usd: CAP });
  C.emit({
    continue: false,
    stopReason: `One Loop daily budget reached: $${globalSpent.toFixed(2)} of ` +
      `$${CAP.toFixed(2)}. No new iterations today; a human can raise ` +
      'ONELOOP_DAILY_CAP_USD to override.',
  });
  process.exit(0);
}
if (LOOP_CAP !== null && loopSpent !== null && loopSpent >= LOOP_CAP) {
  C.feed('budget_block', { scope: r, spent_usd: +loopSpent.toFixed(4), cap_usd: LOOP_CAP });
  C.emit({
    continue: false,
    stopReason: `One Loop '${r}' loop daily budget reached: $${loopSpent.toFixed(2)} ` +
      `of $${LOOP_CAP.toFixed(2)} (config/budgets.json). No new ${r} iterations today.`,
  });
  process.exit(0);
}

// ------------------------------------------------------------------ warn
const today = new Date().toISOString().slice(0, 10);
function warnOnce(flagName, scope, spent, cap) {
  const flag = path.join(C.STATE, flagName);
  if (fs.existsSync(flag)) return false;
  try {
    fs.mkdirSync(C.STATE, { recursive: true });
    fs.writeFileSync(flag, '');
  } catch (err) { C.logFailure('budget-gate: warn flag', err); }
  C.feed('budget_warn', { scope, spent_usd: +spent.toFixed(4), cap_usd: cap });
  // blockers.js sees budget events/spend and posts the 80% alert to #oneloop-alerts
  C.emit({
    systemMessage: `One Loop ${scope === 'global' ? '' : `'${scope}' `}spend at ` +
      `$${spent.toFixed(2)} / $${cap.toFixed(2)} (>=80%).`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `Budget note: $${spent.toFixed(2)} of $${cap.toFixed(2)} ` +
        `${scope === 'global' ? 'daily' : `'${scope}' loop daily`} budget already ` +
        'used. Be economical: no exploratory detours, finish the assigned task.',
    },
  });
  return true;
}

if (globalSpent >= 0.8 * CAP) {
  warnOnce(`.budget-warned-${today}`, 'global', globalSpent, CAP);
} else if (LOOP_CAP !== null && loopSpent !== null && loopSpent >= 0.8 * LOOP_CAP) {
  warnOnce(`.budget-warned-${r}-${today}`, r, loopSpent, LOOP_CAP);
}

process.exit(0);
