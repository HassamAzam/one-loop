/**
 * src/lib/loopid.ts — durable identity for a loop and its spawns.
 *
 * Claude Code's native telemetry gives you a session and a span tree; it does
 * NOT give you "which loop is this, and which time round". One Loop needs that:
 * the dashboard groups by LOOP, and a loop is a thing that runs every five
 * minutes forever, across supervisor restarts, from several different working
 * directories. So identity has to be derived, not generated.
 *
 *   LOOP_ID         deterministic. `oneloop.<loop>` for the scheduled loops,
 *                   `oneloop.<loop>.t<iid>` for per-ticket work — so the third
 *                   attempt at ticket 8608 lands in the same bucket as the
 *                   first, and a restarted supervisor keeps writing to it.
 *                   Never random, never process-scoped.
 *   LOOP_ITERATION  a counter per LOOP_ID, incremented once per spawn and kept
 *                   in SQLite so it survives restarts (a process-local counter
 *                   would reset to 1 every time the supervisor bounced, which
 *                   is precisely when you most want to know it bounced).
 *   cwd             recorded, never inferred. Devloop workers run inside
 *                   per-ticket worktrees, so cwd genuinely varies per run and
 *                   slugifying it back into a project name is how you end up
 *                   pointing at the wrong transcript directory.
 *
 * The same identity is written twice, on purpose: onto the spans (via
 * OTEL_RESOURCE_ATTRIBUTES) and into SQLite (session_identity + an event row +
 * sessions.agent). The dashboard can therefore join a span to a session and a
 * session to its transcript WITHOUT the span store having to be the source of
 * truth — if telemetry is off, or the receiver was down, the SQLite side still
 * has the full picture.
 *
 * Nothing in here may throw into a session: every write is best-effort. This
 * file is observability, and observability that can fail a run is a downgrade.
 */
import { db, logEvent } from './db.js';
import { otelConfig, type LoopName } from '../config.js';

/**
 * DDL owned by this module. `loop_iterations` is the durable counter;
 * `session_identity` is the join table the dashboard reads to answer
 * "which loop, which iteration, which worktree?" for a given session_id.
 *
 * MIRRORED VERBATIM in dashboard/db.ts so whichever process opens
 * state/oneloop.db first creates the same objects (scripts/verify-schema.mjs
 * compares them). Change one, change the other.
 */
export const LOOP_IDENTITY_DDL = `
CREATE TABLE IF NOT EXISTS loop_iterations (
  loop_id    TEXT PRIMARY KEY,
  n          INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_identity (
  session_id   TEXT PRIMARY KEY,
  loop_id      TEXT NOT NULL,
  iteration    INTEGER NOT NULL,
  loop_name    TEXT NOT NULL,
  loop_kind    TEXT NOT NULL,
  session_kind TEXT,
  run_id       TEXT,
  ticket       INTEGER,
  cwd          TEXT,
  model        TEXT,
  started_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_session_identity_loop ON session_identity(loop_id, iteration);
CREATE INDEX IF NOT EXISTS idx_session_identity_run  ON session_identity(run_id);
`;

db.exec(LOOP_IDENTITY_DDL);

/**
 * How the LOOP_ID was derived, which is also the useful grouping on a span:
 *   scheduled — the loop itself (trigger scans, the orchestrator monitor run)
 *   ticket    — work on one GitLab issue, however many attempts it takes
 */
export type LoopKind = 'scheduled' | 'ticket';

export interface LoopIdentity {
  loopId: string;
  iteration: number;
  loopName: string;
  loopKind: LoopKind;
  /** SessionOpts.kind — trigger | worker | monitor. */
  sessionKind: string;
  runId: string;
  ticket: number | null;
  cwd: string;
  /** Persona label for the sessions table, e.g. 'devloop:worker'. */
  agent: string;
}

/** Only [a-z0-9._-] survives, so a LOOP_ID is safe in a var, a URL and a filename. */
function slug(s: string): string {
  return String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

/**
 * The deterministic part. Same loop + same ticket -> same string, forever,
 * on any machine, with no state consulted.
 */
export function loopIdFor(loop: LoopName | string, ticket?: number | null): string {
  const base = `oneloop.${slug(loop) || 'unknown'}`;
  return ticket != null && Number.isFinite(ticket) && ticket > 0 ? `${base}.t${Math.trunc(ticket)}` : base;
}

export function loopKindFor(ticket?: number | null): LoopKind {
  return ticket != null && Number.isFinite(ticket) && ticket > 0 ? 'ticket' : 'scheduled';
}

/**
 * Bump and read the persistent counter for one LOOP_ID.
 *
 * IMMEDIATE transaction: the supervisor, the dashboard and the Slack listener
 * all hold handles on this file, so the write lock is taken up front rather
 * than upgraded mid-transaction (that is the shape that produces SQLITE_BUSY
 * under WAL). Returns 0 on failure — a counter is not worth failing a run for.
 */
const bumpIteration = db.transaction((loopId: string): number => {
  db.prepare(
    `INSERT INTO loop_iterations (loop_id, n, updated_at)
     VALUES (?, 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(loop_id) DO UPDATE SET
       n = loop_iterations.n + 1,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  ).run(loopId);
  const row = db.prepare('SELECT n FROM loop_iterations WHERE loop_id = ?').get(loopId) as
    | { n: number } | undefined;
  return row?.n ?? 0;
});

export function nextIteration(loopId: string): number {
  try {
    return bumpIteration.immediate(loopId);
  } catch {
    return 0;
  }
}

/** Read the counter without touching it (dashboard/read paths). */
export function currentIteration(loopId: string): number {
  try {
    const row = db.prepare('SELECT n FROM loop_iterations WHERE loop_id = ?').get(loopId) as
      | { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Identity for ONE spawn. Call once, before query(), because the iteration
 * number must be allocated by the thing doing the spawning.
 */
export function newIdentity(o: {
  loop: LoopName | string;
  sessionKind: string;
  ticket?: number | null;
  cwd: string;
  runId: string;
}): LoopIdentity {
  const ticket = o.ticket != null && Number.isFinite(o.ticket) && o.ticket > 0
    ? Math.trunc(o.ticket) : null;
  const loopId = loopIdFor(o.loop, ticket);
  return {
    loopId,
    iteration: nextIteration(loopId),
    loopName: String(o.loop),
    loopKind: loopKindFor(ticket),
    sessionKind: String(o.sessionKind ?? ''),
    runId: String(o.runId ?? ''),
    ticket,
    cwd: String(o.cwd ?? ''),
    agent: `${String(o.loop)}:${String(o.sessionKind ?? '')}`,
  };
}

// ------------------------------------------------- OTEL_RESOURCE_ATTRIBUTES

/** Per-value cap before encoding. Long enough for any worktree path. */
const MAX_ATTR_LEN = 240;
/** Whole-variable cap. Resource attributes ride on EVERY span; keep it small. */
const MAX_ATTRS_LEN = 3_000;

/**
 * OTEL_RESOURCE_ATTRIBUTES is `k=v,k=v` — comma and equals are the separators,
 * so an unescaped one in a value silently reshapes the variable into different
 * attributes. A GitLab ticket title is model-adjacent, human-written text
 * ("Fix: leaves, TOIL and comp-offs"), which is exactly the string that breaks
 * it. Percent-encode per the OTel/W3C-Baggage rule: encodeURIComponent turns
 * ',' into %2C and '=' into %3D and leaves nothing structural behind. Control
 * characters are flattened first so a newline cannot start a bogus pair.
 */
export function sanitizeAttrValue(v: unknown): string {
  // Control characters are flattened WITHOUT a control-char regex literal:
  // raw C0 bytes in a source file break editors, diffs and greps.
  let flat = '';
  for (const ch of String(v ?? '')) {
    const c = ch.codePointAt(0) ?? 0;
    flat += c < 0x20 || c === 0x7f ? ' ' : ch;
  }
  // Truncate on a CODE POINT boundary. slice() counts UTF-16 units, so a cap
  // landing mid-emoji leaves a lone surrogate — and encodeURIComponent THROWS
  // URIError on one. That throw would happen inside runSession, one line before
  // query(), and would kill a worker over a character in a ticket title.
  let s = flat.replace(/\s+/g, ' ').trim().slice(0, MAX_ATTR_LEN);
  s = s.replace(/[\uD800-\uDBFF]$/, '').replace(/^[\uDC00-\uDFFF]/, '');
  try {
    return encodeURIComponent(s);
  } catch {
    // Malformed input somewhere upstream. An attribute is never worth a throw.
    return '';
  }
}

/** Attribute KEYS are ours, but normalise anyway — config/otel.json is editable. */
function sanitizeAttrKey(k: string): string {
  return String(k).replace(/[^A-Za-z0-9_.\-/]+/g, '_').slice(0, 64);
}

/**
 * Join pairs into the wire format. Empty values are dropped rather than sent
 * as `k=`, and the total is capped by dropping WHOLE pairs — never by slicing
 * mid-pair, which would emit a truncated percent-escape.
 */
export function encodeResourceAttributes(attrs: Record<string, unknown>): string {
  const parts: string[] = [];
  let len = 0;
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    const key = sanitizeAttrKey(rawKey);
    const val = sanitizeAttrValue(rawVal);
    if (!key || !val) continue;
    const pair = `${key}=${val}`;
    if (len + pair.length + (parts.length ? 1 : 0) > MAX_ATTRS_LEN) continue;
    parts.push(pair);
    len += pair.length + (parts.length > 1 ? 1 : 0);
  }
  return parts.join(',');
}

/**
 * The per-spawn telemetry env: loop identity on every span's Resource.
 *
 * Returns {} when telemetry is off, so the caller can spread it unconditionally
 * and a disabled fleet gets a session env with no OTEL_* keys whatsoever.
 * config/otel.json `resourceAttributes` are merged underneath — a deployment
 * attribute can be added there without touching this file.
 */
export function otelSpawnEnv(id: LoopIdentity, extra: Record<string, unknown> = {}): Record<string, string> {
  try {
    return otelSpawnEnvInner(id, extra);
  } catch {
    // Last line of defence: this is spread straight into the session env one
    // statement before query(). Losing the attributes costs a nice trace;
    // throwing here would cost the whole iteration.
    return {};
  }
}

function otelSpawnEnvInner(id: LoopIdentity, extra: Record<string, unknown>): Record<string, string> {
  const c = otelConfig();
  if (!c.enabled) return {};
  const value = encodeResourceAttributes({
    ...c.resourceAttributes,
    ...extra,
    'loop.id': id.loopId,
    'loop.iteration': id.iteration,
    'loop.name': id.loopName,
    'loop.kind': id.loopKind,
    'oneloop.run_id': id.runId,
    'oneloop.ticket': id.ticket ?? '',
    'oneloop.cwd': id.cwd,
    'oneloop.session_kind': id.sessionKind,
  });
  return value ? { OTEL_RESOURCE_ATTRIBUTES: value } : {};
}

// ------------------------------------------------------------- SQLite mirror

/**
 * Persist the identity against the real session_id, once the SDK has told us
 * what it is. Three writes, because three different dashboard questions:
 *   session_identity  — the join table: span -> session -> transcript
 *   sessions.agent    — the persona column that existed but was never written,
 *                       so a session row finally says 'devloop:worker'
 *   events            — a timeline row, which is what the feed and forensics
 *                       panes already read
 *
 * Wholly best-effort. A failure here must never surface in the session.
 */
export function recordIdentity(sessionId: string, id: LoopIdentity, model?: string): void {
  if (!sessionId) return;
  try {
    db.prepare(
      `INSERT INTO session_identity
         (session_id, loop_id, iteration, loop_name, loop_kind, session_kind, run_id, ticket, cwd, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         loop_id = excluded.loop_id, iteration = excluded.iteration,
         loop_name = excluded.loop_name, loop_kind = excluded.loop_kind,
         session_kind = excluded.session_kind, run_id = excluded.run_id,
         ticket = excluded.ticket, cwd = excluded.cwd, model = excluded.model`,
    ).run(
      sessionId, id.loopId, id.iteration, id.loopName, id.loopKind,
      id.sessionKind, id.runId, id.ticket, id.cwd, model ?? null,
    );
  } catch { /* advisory */ }

  try {
    db.prepare('UPDATE sessions SET agent = ? WHERE session_id = ?').run(id.agent, sessionId);
  } catch { /* advisory */ }

  try {
    logEvent({
      loop: id.loopName,
      session_id: sessionId,
      ticket: id.ticket,
      event: 'loop_identity',
      detail: JSON.stringify({
        loop_id: id.loopId,
        iteration: id.iteration,
        kind: id.loopKind,
        session_kind: id.sessionKind,
        run_id: id.runId,
        cwd: id.cwd,
      }),
    });
  } catch { /* advisory */ }
}
