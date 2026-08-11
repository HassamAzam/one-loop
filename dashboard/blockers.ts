// dashboard/blockers.ts — blocker detection & escalation (plan Section 5.3).
//
// Every 60 s the sweep evaluates the rules below against SQLite ONLY (no
// GitLab/Slack reads — the loops already mirrored everything into the DB).
// Each firing posts ONE message to #oneloop-alerts through slack/post
// (monitor persona), mentioning the responsible human. The `alerts` table
// remembers what was already alerted; repeats follow a 2h -> 4h -> 8h backoff,
// hard-capped at 4 alerts per key per day. When a condition clears, the alert
// auto-resolves silently (the dashboard keeps the history).
//
// Rules: stuck_in_progress>4h, stale_review>12h, merge_wait>12h,
// deploy_wait>24h, gate_pending>4h, maintenance unresolved, quota80,
// quota_park, loop_dead (heartbeat older than 2x the loop's expected schedule),
// network_degraded.
//
// NETWORK OUTAGES. When the VPN drops, GitLab goes away and the supervisor's
// circuit breaker (src/lib/reachability.ts) parks the fleet behind
// state/PAUSE-NETWORK. Every fleet-health rule above then goes true at once —
// loops stop ticking, tickets stop moving — and the on-call human gets eight
// different alerts describing one cause. So while the circuit is open those
// rules are HELD: still counted as active (nothing silently auto-resolves and
// re-fires afterwards), just never posted. The outage itself is announced once
// by the supervisor at the transition, and once more on recovery; the
// network_degraded row here exists only so the dashboard's blocker strip shows
// it — this file never posts it.
//
// Runs inside dashboard/server.ts (setInterval). Standalone (for testing):
//   npx tsx dashboard/blockers.ts --once

import fs from 'node:fs';
import path from 'node:path';
import { db, rows, ROOT, loadEnv, readJson, parseTs } from './db';

loadEnv();

const H = 3600e3;
// Quieter cadence (2026-08-11 tuning): one alert when a blocker appears, one
// reminder 6h later, another 12h after that, then silence for the day. The old
// [0, 2h, 4h, 8h] × 4/day let the same blocker post 4 times in 14h, which read
// as spam even though every message was technically new. If you need noisier,
// bump these two constants — the dedup + auto-resolve logic below still holds.
const BACKOFF_MS = [0, 6 * H, 12 * H, 24 * H];
const MAX_FIRES_PER_DAY = 2;

// Expected seconds between heartbeats (poll interval + grace) — plan Section 5.
const EXPECTED_S: Record<string, number> = {
  pm: 3900, designer: 420, devloop: 420, codereview: 720,
  qa: 720, automation: 1020, orchestrator: 11400,
};

// parseTs (not Date.parse): naive SQLite UTC timestamps must not be read as
// local time — that would defeat the backoff and misfire the age rules.
const ageH = (iso: string) => (Date.now() - parseTs(iso)) / H;

interface Firing {
  rule: string;
  key: string;
  mention: (string | undefined)[];
  msg: string;
  /** false => record it for the dashboard, never post it to Slack. */
  notify?: boolean;
  /** true => keep the key active (no auto-resolve) but neither post nor touch the row. */
  hold?: boolean;
}

// ---------------------------------------------------------------------------
// Network partition state — written by the supervisor's circuit breaker.
// ---------------------------------------------------------------------------

/**
 * How long state/PAUSE-NETWORK is believed without a refresh. The supervisor
 * re-stamps checked_at every tick while degraded, so anything older means the
 * supervisor is gone — in which case the fleet is not running and suppressing
 * its own health alerts would be a lie. Mirrors ONELOOP_NET_STALE_MS in
 * src/lib/reachability.ts.
 */
const NETWORK_STALE_MS = Number(process.env.ONELOOP_NET_STALE_MS) > 0
  ? Number(process.env.ONELOOP_NET_STALE_MS) : 15 * 60_000;

export interface NetworkPauseState {
  circuit: string;
  since: string;
  checked_at: string;
  next_probe_at: string;
  consecutive_failures: number;
  kind: string;
  reason: string;
  /** Seconds the fleet has been network-parked, for the dashboard. */
  down_s: number;
}

/**
 * The live network park, or null when the link is fine. Exported so
 * dashboard/server.ts can put it in /api/state without importing anything from
 * src/ (this process only ever reads the file the supervisor writes).
 */
export function networkPauseState(): NetworkPauseState | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'PAUSE-NETWORK'), 'utf8'));
    const checked = Date.parse(p.checked_at || p.set_at || '');
    if (!Number.isFinite(checked) || Date.now() - checked > NETWORK_STALE_MS) return null;
    const since = Date.parse(p.since);
    return {
      circuit: String(p.circuit || 'degraded'),
      since: String(p.since || ''),
      checked_at: String(p.checked_at || ''),
      next_probe_at: String(p.next_probe_at || ''),
      consecutive_failures: Number(p.consecutive_failures) || 0,
      kind: String(p.kind || 'network'),
      reason: String(p.reason || ''),
      down_s: Number.isFinite(since) ? Math.round((Date.now() - since) / 1000) : 0,
    };
  } catch {
    return null;                      // no file (normal) or unreadable
  }
}

/**
 * The value dashboard/server.ts should put on /api/state as `network`. Unlike
 * networkPauseState() this is ALWAYS an object: a missing key would make the
 * dashboard render "no reachability signal" instead of a green light, and the
 * absence of a park is the supervisor's own definition of a healthy link.
 */
export function networkState(): NetworkPauseState & { reachable: boolean } {
  const p = networkPauseState();
  if (p) return { ...p, reachable: false };
  return {
    circuit: 'ok', reachable: true, since: '', checked_at: '', next_probe_at: '',
    consecutive_failures: 0, kind: 'ok', reason: '', down_s: 0,
  };
}

/**
 * Rules whose trigger is "the fleet or the board stopped moving". During a
 * partition that is true of all of them, and the cause is the partition — one
 * alert, not eight. Quota rules are NOT here: they read the local ledger, stay
 * true independent of the network, and cannot spam during an outage anyway
 * (nothing is burning tokens).
 */
const HELD_WHILE_DEGRADED = new Set([
  'stuck_in_progress', 'stale_review', 'merge_wait', 'deploy_wait',
  'gate_pending', 'maintenance', 'loop_dead',
]);

interface Humans {
  owner?: string; merge?: string; deploy?: string;
  design_review?: string; qa_cases?: string; ws_go_ahead?: string;
  [k: string]: string | undefined;
}

function firings(): Firing[] {
  // Re-read configs each sweep so edits (Slack IDs, budget tuning) apply live.
  const humans = readJson<Humans>(path.join(ROOT, 'config', 'humans.json'), {});
  // Env override for the primary owner mention — makes it possible to run the
  // fleet with real @mentions before every humans.json placeholder is filled.
  // Without this, humans.owner stays as "U_HASSAM_FILL_IN", the "skip U_*"
  // filter below strips it, and every blocker post ends up unmentioned.
  const envOwner = (process.env.HASSAM_SLACK_ID || '').trim();
  if (envOwner) humans.owner = envOwner;
  // config/budgets.json is the QUOTA budget: token ceilings + reserve, not USD.
  const budgets = readJson<Record<string, any>>(path.join(ROOT, 'config', 'budgets.json'), {});
  const out: Firing[] = [];
  const has = (t: { labels: string }, l: string) => t.labels.split(',').includes(l);

  for (const t of rows<{ ticket: number; labels: string; updated_at: string }>(
    'SELECT * FROM tickets_cache')) {
    const stateAge = ageH(t.updated_at);

    if (has(t, 'In Progress')) {
      const last = rows<{ m: string | null }>(
        'SELECT MAX(ts) m FROM events WHERE ticket = ?', t.ticket)[0]?.m;
      if (!last || ageH(last) > 4)
        out.push({ rule: 'stuck_in_progress', key: String(t.ticket), mention: [humans.owner],
          msg: `#${t.ticket}: In Progress with no agent event for >4h — dev agent wedged or crashed` });
    }
    if (has(t, 'In Review') && stateAge > 12)
      out.push({ rule: 'stale_review', key: String(t.ticket), mention: [humans.owner],
        msg: `#${t.ticket}: In Review for ${stateAge.toFixed(0)}h — review/dev-fix loop stalled` });
    if (has(t, 'Ready to be Merged (Approved)') && stateAge > 12)
      out.push({ rule: 'merge_wait', key: String(t.ticket), mention: [humans.merge],
        msg: `#${t.ticket}: approved and waiting on merge for ${stateAge.toFixed(0)}h` });
    if (has(t, 'QA Issues') && stateAge > 24)
      out.push({ rule: 'deploy_wait', key: String(t.ticket), mention: [humans.deploy],
        msg: `#${t.ticket}: QA Issues for ${stateAge.toFixed(0)}h — waiting on dev-to-stage deploy + label swap back to In QA` });
    else if (has(t, 'Ready For Deployment') && stateAge > 24)
      out.push({ rule: 'deploy_wait', key: String(t.ticket), mention: [humans.deploy],
        msg: `#${t.ticket}: Ready For Deployment for ${stateAge.toFixed(0)}h — waiting on the deploy human` });
  }

  for (const g of rows<{ gate: string; ticket: number; requested_at: string }>(
    'SELECT * FROM gates WHERE decided_at IS NULL'))
    if (ageH(g.requested_at) > 4)
      out.push({ rule: 'gate_pending', key: `${g.gate}:${g.ticket}`,
        mention: [humans[g.gate] || humans.owner],
        msg: `human gate "${g.gate}" on #${g.ticket} pending ${ageH(g.requested_at).toFixed(0)}h` });

  for (const e of rows<{ loop: string; ticket: number | null }>(
    `SELECT * FROM events WHERE event = 'maintenance_block' AND ts > datetime('now', '-1 day')`))
    out.push({ rule: 'maintenance', key: `${e.loop}:${e.ticket}`, mention: [humans.deploy, humans.owner],
      msg: `${e.loop} hit the under-maintenance page on #${e.ticket} and exhausted its 5-min retry` });

  // ---- subscription quota, NOT dollars. On a Max plan the shared 5h/7d usage
  // windows are the constraint; the numbers below are weighted tokens (see
  // config/budgets.json). SessionStart hook refuses at 100%; we warn at warn_pct.
  const winHours = Number(budgets.window_hours) || 5;
  const warnFrac = (Number(budgets.warn_pct) || 80) / 100;
  const fleetWinCap = Number(process.env.ONELOOP_WINDOW_TOKENS) || Number(budgets.window_tokens) || 4e6;
  const fleetDayCap = Number(process.env.ONELOOP_DAY_TOKENS) || Number(budgets.day_tokens) || 12e6;
  const loopCaps = (budgets.loops || {}) as Record<string, { window_tokens?: number; day_tokens?: number }>;
  const tok = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.round(n / 1e3) + 'k');

  const winRows = rows<{ loop: string; w: number }>(
    `SELECT loop, COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE ts > strftime('%Y-%m-%dT%H:%M:%fZ','now',?) GROUP BY loop`, `-${winHours} hours`);
  let fleetWin = 0;
  for (const s of winRows) {
    fleetWin += s.w;
    const cap = Number(loopCaps[s.loop]?.window_tokens) || 0;
    if (cap && s.w >= warnFrac * cap)
      out.push({ rule: 'quota80', key: `${s.loop}:window`, mention: [humans.owner],
        msg: `${s.loop} at ${tok(s.w)} of ${tok(cap)} weighted tokens in its ${winHours}h share ` +
          `(${Math.round(100 * s.w / cap)}%)` });
  }
  if (fleetWinCap > 0 && fleetWin >= warnFrac * fleetWinCap)
    out.push({ rule: 'quota80', key: 'fleet:window', mention: [humans.owner],
      msg: `fleet at ${tok(fleetWin)} of ${tok(fleetWinCap)} weighted tokens in the rolling ` +
        `${winHours}h window (${Math.round(100 * fleetWin / fleetWinCap)}%) — the rest of that ` +
        'window is shared with your own interactive Claude Code' });

  const fleetDay = rows<{ w: number }>(
    `SELECT COALESCE(SUM(weighted_tokens), 0) w FROM quota_usage
     WHERE date(ts, 'localtime') = date('now', 'localtime')`)[0]?.w ?? 0;
  if (fleetDayCap > 0 && fleetDay >= warnFrac * fleetDayCap)
    out.push({ rule: 'quota80', key: 'fleet:day', mention: [humans.owner],
      msg: `fleet at ${tok(fleetDay)} of ${tok(fleetDayCap)} weighted tokens today ` +
        `(${Math.round(100 * fleetDay / fleetDayCap)}%)` });

  // ---- the fleet actually tripped a subscription limit and parked itself.
  try {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'PAUSE-QUOTA'), 'utf8'));
    const until = Date.parse(p.until);
    if (Number.isFinite(until) && until > Date.now())
      out.push({ rule: 'quota_park', key: String(p.kind || 'rate_limit'), mention: [humans.owner],
        msg: `Claude subscription usage limit hit (${p.kind}); One Loop parked itself until ` +
          `${p.until}. It resumes on its own — no action needed unless you want the window back sooner.` });
  } catch { /* no park file — normal */ }

  // loop_dead — heartbeat older than 2x the loop's expected schedule.
  for (const h of rows<{ loop: string; last_run: string | null }>('SELECT * FROM heartbeats')) {
    const exp = EXPECTED_S[h.loop];
    if (!exp) continue;
    if (!h.last_run || (Date.now() - parseTs(h.last_run)) / 1000 > 2 * exp)
      out.push({ rule: 'loop_dead', key: h.loop, mention: [humans.owner],
        msg: `${h.loop} heartbeat is stale (last run ${h.last_run || 'never'})` });
  }

  // ---- network partition. The supervisor owns the Slack narration (exactly
  // one message on the way down, one on the way back up, with the downtime);
  // this row exists for the dashboard, and it is what holds the rules above.
  const net = networkPauseState();
  if (net) {
    for (const f of out) if (HELD_WHILE_DEGRADED.has(f.rule)) f.hold = true;
    const mins = Math.round(net.down_s / 60);
    out.push({
      rule: 'network_degraded',
      // Keyed by the outage's start, so a NEW outage is a new row rather than
      // a re-fire of the old one.
      key: net.since || 'unknown',
      mention: [humans.owner],
      notify: false,
      msg: `GitLab unreachable for ${mins}m (${net.kind}: ${net.reason}) — fleet dispatch ` +
        `parked, next probe ${net.next_probe_at}. Other blocker rules held meanwhile.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Posting. Alerts go through ../slack/post (monitor persona) so there is ONE
// Slack egress path. slack/ is another agent's directory — tolerate absence or
// a different export shape at runtime and fall back to console.
// ---------------------------------------------------------------------------

type Poster = (text: string, mentions: string[]) => Promise<void>;
let poster: Poster | null = null;

const consolePoster: Poster = async (text, mentions) => {
  const pre = mentions.map((u) => `<@${u}>`).join(' ');
  console.log(`[oneloop-alert] ${new Date().toISOString()} ${pre ? pre + ' ' : ''}${text}`);
};

async function resolvePoster(): Promise<Poster> {
  if (poster) return poster;
  for (const spec of ['../slack/post', '../slack/post.js']) {
    try {
      const imported: any = await import(spec);
      const mod = imported?.default && typeof imported.default === 'object'
        ? { ...imported.default, ...imported } : imported;
      if (typeof mod.postAlert === 'function') {
        // slack/post.js purpose-built entry: postAlert(text, mentions) ->
        // #oneloop-alerts under the monitor persona (resolves the channel itself).
        poster = async (text, mentions) => { await mod.postAlert(text, mentions); };
        return poster;
      }
      if (typeof mod.slackCall === 'function') {
        // Raw fallback: slackCall(persona, method, payload) + our channel env.
        poster = async (text, mentions) => {
          const pre = mentions.map((u) => `<@${u}>`).join(' ');
          await mod.slackCall('monitor', 'chat.postMessage', {
            channel: process.env.ONELOOP_ALERTS_CHANNEL || '',
            text: pre ? `${pre} ${text}` : text,
          });
        };
        return poster;
      }
      if (typeof imported?.default === 'function') {      // default-export function(text)
        poster = async (text, mentions) => {
          const pre = mentions.map((u) => `<@${u}>`).join(' ');
          await imported.default(pre ? `${pre} ${text}` : text);
        };
        return poster;
      }
    } catch {
      // module missing or failed to load — try next spec, then console
    }
  }
  console.warn('[blockers] ../slack/post not available — alerts fall back to console');
  poster = consolePoster;
  return poster;
}

async function post(text: string, mentions: string[]): Promise<void> {
  try {
    await (await resolvePoster())(text, mentions);
  } catch (err) {
    // Slack failed (bad token, offline, ...): never lose the alert entirely.
    console.error('[blockers] slack post failed:', err);
    await consolePoster(text, mentions);
  }
}

// ---------------------------------------------------------------------------
// The sweep: dedup + backoff + daily cap + silent auto-resolve.
// ---------------------------------------------------------------------------

export async function runBlockerSweep(database = db): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const active = firings();
  const activeKeys = new Set(active.map((f) => `${f.rule}|${f.key}`));

  // Condition cleared -> silent auto-resolve (dashboard keeps the history).
  for (const a of rows<{ rule: string; key: string }>(
    'SELECT * FROM alerts WHERE resolved_at IS NULL'))
    if (!activeKeys.has(`${a.rule}|${a.key}`))
      database.prepare(`UPDATE alerts SET resolved_at = datetime('now') WHERE rule = ? AND key = ?`)
        .run(a.rule, a.key);

  for (const f of active) {
    // HELD by a network partition: the key stayed in activeKeys above, so the
    // alert neither resolves nor re-fires — it simply waits out the outage with
    // its backoff state untouched.
    if (f.hold) continue;

    const a = rows<{
      rule: string; key: string; last_fired_at: string;
      fire_count: number; fires_today: number; day: string; resolved_at: string | null;
    }>('SELECT * FROM alerts WHERE rule = ? AND key = ?', f.rule, f.key)[0];

    if (a && !a.resolved_at) {
      if (f.notify === false) continue;   // already on the dashboard; never posted
      // Dedup: already alerted -> backoff + daily cap.
      const firesToday = a.day === today ? a.fires_today : 0;
      const wait = BACKOFF_MS[Math.min(a.fire_count, BACKOFF_MS.length - 1)];
      if (firesToday >= MAX_FIRES_PER_DAY || Date.now() - parseTs(a.last_fired_at) < wait) continue;
      database.prepare(`UPDATE alerts SET last_fired_at = datetime('now'), fire_count = fire_count + 1,
                        fires_today = ?, day = ? WHERE rule = ? AND key = ?`)
        .run(firesToday + 1, today, f.rule, f.key);
    } else {
      database.prepare(`INSERT INTO alerts (rule, key, first_fired_at, last_fired_at, fire_count, fires_today, day)
                        VALUES (?, ?, datetime('now'), datetime('now'), 1, 1, ?)
                        ON CONFLICT(rule, key) DO UPDATE SET first_fired_at = datetime('now'),
                          last_fired_at = datetime('now'), fire_count = 1, fires_today = 1,
                          day = excluded.day, resolved_at = NULL`).run(f.rule, f.key, today);
    }
    // Recorded for the dashboard, but somebody else owns the narration — the
    // supervisor posts the network transitions itself, exactly once each.
    if (f.notify === false) continue;
    const mentions = [...new Set(f.mention.filter((u): u is string =>
      Boolean(u) && !String(u).startsWith('U_')))];   // skip unfilled placeholder ids
    await post(`BLOCKER [${f.rule}] ${f.msg}`, mentions);
  }
}

/** Start the 60 s evaluator loop (called by server.ts). Never fatal. */
export function startBlockerLoop(intervalMs = 60_000): NodeJS.Timeout {
  runBlockerSweep().catch((e) => console.error('blocker sweep:', e));
  const t = setInterval(
    () => runBlockerSweep().catch((e) => console.error('blocker sweep:', e)),
    intervalMs,
  );
  t.unref?.();
  return t;
}

// Standalone invocation: `npx tsx dashboard/blockers.ts [--once]`.
// Do NOT run a standalone loop alongside server.ts — the two processes would
// race the dedup table and can double-post; use --once for testing.
if (process.argv[1] && /blockers\.(ts|js|mts|cts)$/.test(process.argv[1])) {
  if (process.argv.includes('--once')) {
    runBlockerSweep()
      .then(() => console.log('[blockers] single sweep done'))
      .catch((e) => { console.error('blocker sweep:', e); process.exitCode = 1; });
  } else {
    console.log('[blockers] standalone loop every 60s (prefer server.ts; --once for one sweep)');
    setInterval(() => runBlockerSweep().catch((e) => console.error('blocker sweep:', e)), 60_000);
    runBlockerSweep().catch((e) => console.error('blocker sweep:', e));
  }
}
