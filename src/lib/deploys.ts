/**
 * src/lib/deploys.ts — the deploy gate.
 *
 * The shadow branches are deployed by a HUMAN. QA therefore must not start
 * when a ticket reaches 'In QA' — at that moment the code is merged into
 * stage but nothing is running it yet, and a QA agent pointed at the previous
 * build tests the old behaviour and reports a confident, wrong verdict. That
 * is the single most expensive failure mode this loop has, so the gate is
 * deterministic and lives in the supervisor: no model is asked to judge
 * whether a deploy happened.
 *
 * The signal is one row in `deploys`, written by exactly two things:
 *   - an allowlisted human typing `deployed` in a One Loop Slack channel
 *     (slack/listener.ts grammar -> supervisor trigger), or
 *   - the dashboard's "stage deployed" button (dashboard/controls.ts).
 * Both are humans. Nothing an agent can do writes this table.
 */
import { branchingConfig } from '../config.js';
import { db, logEvent } from './db.js';

export interface DeployRow {
  id: number;
  at: string;
  ref: string;
  ticket: number | null;
  actor: string | null;
  source: string | null;
}

/**
 * SQLite timestamps in this database come in two spellings — events use
 * strftime('...T...Z') and the older tables use datetime('now') ("YYYY-MM-DD
 * HH:MM:SS", UTC, no zone marker). Comparing them as strings silently
 * mis-orders every pair that straddles the two, which for a gate means QA
 * either never runs or runs against the wrong build. Parse, never compare raw.
 */
export function parseTs(s: string | null | undefined): number {
  if (!s) return NaN;
  const t = String(s).trim();
  const iso = /[TZ]/.test(t) ? t : `${t.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

export function recordDeploy(o: {
  ref?: string; ticket?: number | null; actor?: string | null; source?: string;
}): DeployRow {
  const ref = o.ref && o.ref.trim() ? o.ref.trim() : branchingConfig().deployGate.ref;
  const info = db.prepare(
    `INSERT INTO deploys (ref, ticket, actor, source) VALUES (?, ?, ?, ?)`,
  ).run(ref, o.ticket ?? null, o.actor ?? null, o.source ?? 'slack');
  const row = db.prepare('SELECT * FROM deploys WHERE id = ?').get(info.lastInsertRowid) as DeployRow;
  logEvent({
    loop: 'supervisor', ticket: o.ticket ?? null, event: 'deploy_recorded',
    detail: JSON.stringify({ ref, actor: o.actor ?? null, source: o.source ?? 'slack' }),
  });
  return row;
}

/** Most recent deploy of `ref` (any ticket), or null. */
export function lastDeploy(ref = branchingConfig().deployGate.ref): DeployRow | null {
  return (db.prepare('SELECT * FROM deploys WHERE ref = ? ORDER BY at DESC, id DESC LIMIT 1')
    .get(ref) as DeployRow | undefined) ?? null;
}

/**
 * When the ticket's code arrived on the deployable branch — i.e. the moment
 * after which a deploy has to have happened for QA to be testing this change.
 *
 * Preference order, most to least authoritative:
 *   1. our own 'deploy_requested' event, written when devloop finished the
 *      dev -> stage promotion for this ticket;
 *   2. the label-swap event that put it In QA;
 *   3. tickets_cache.updated_at, which only bumps when the label SET changes,
 *      so it is the time the ticket entered its current state.
 * All three are local, so the gate keeps working with GitLab unreachable.
 */
function readyAt(iid: number): number {
  const ev = db.prepare(
    `SELECT ts FROM events
      WHERE ticket = ? AND event IN ('deploy_requested','promotion_merged')
      ORDER BY ts DESC LIMIT 1`,
  ).get(iid) as { ts: string } | undefined;
  if (ev) return parseTs(ev.ts);

  const swap = db.prepare(
    `SELECT ts FROM events
      WHERE ticket = ? AND event = 'label_swap' AND detail LIKE '%In QA%'
      ORDER BY ts DESC LIMIT 1`,
  ).get(iid) as { ts: string } | undefined;
  if (swap) return parseTs(swap.ts);

  const cached = db.prepare('SELECT updated_at FROM tickets_cache WHERE ticket = ?')
    .get(iid) as { updated_at: string } | undefined;
  return cached ? parseTs(cached.updated_at) : NaN;
}

export interface GateVerdict {
  open: boolean;
  /** Short, operator-facing reason. Rendered in events and the dashboard. */
  reason: string;
  deployedAt?: string;
}

/**
 * May QA work this ticket now?
 *
 * Open when a deploy of the gate's ref is NEWER than the moment the ticket's
 * code landed on it — or when a deploy names this ticket explicitly. Closed
 * with a reason otherwise. Gate disabled in config -> always open.
 */
export function deployGate(iid: number): GateVerdict {
  const cfg = branchingConfig().deployGate;
  if (!cfg.enabled) return { open: true, reason: 'deploy gate disabled' };

  const perTicket = db.prepare(
    'SELECT * FROM deploys WHERE ref = ? AND ticket = ? ORDER BY at DESC LIMIT 1',
  ).get(cfg.ref, iid) as DeployRow | undefined;
  if (perTicket) {
    return { open: true, reason: `deploy recorded for #${iid}`, deployedAt: perTicket.at };
  }

  const last = lastDeploy(cfg.ref);
  if (!last) {
    return { open: false, reason: `no ${cfg.ref} deploy has been recorded yet` };
  }
  const ready = readyAt(iid);
  // No local trace of when the ticket became deployable (a human moved it, or
  // this database is younger than the ticket). A deploy exists, so believe it:
  // holding QA hostage to a missing breadcrumb is the worse failure.
  if (!Number.isFinite(ready)) {
    return { open: true, reason: `last ${cfg.ref} deploy ${last.at} (ticket timeline unknown)`, deployedAt: last.at };
  }
  const deployedAt = parseTs(last.at);
  if (deployedAt >= ready) {
    return { open: true, reason: `${cfg.ref} deployed after the merge`, deployedAt: last.at };
  }
  return {
    open: false,
    reason: `${cfg.ref} was last deployed ${last.at}, before this ticket landed on it`,
  };
}
