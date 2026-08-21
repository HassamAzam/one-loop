// dashboard/controls.ts — context measurement + the dashboard's write surface.
//
// Two jobs, deliberately in one dependency-free module:
//
//   1. CONTEXT WINDOW measurement. The `sessions` table only learns token
//      counts when a session ENDS, and those are cumulative totals across the
//      whole run — they are NOT the size of the current context. The only live,
//      accurate measure is the newest request's usage in the per-session JSONL
//      tee that run-iteration.ts writes to logs/iterations/<loop>/. For one
//      request, context = input_tokens + cache_read_input_tokens +
//      cache_creation_input_tokens (cache reads ARE context — they are the
//      prompt prefix, served cheaply, not absent). That number against the
//      model's context window answers "is this agent about to run out of room".
//
//   2. CONTROLS. Real POST-backed actions over the touch-file mechanisms the
//      supervisor and hooks already honour (state/PAUSE, state/DRAIN-<loop>,
//      state/DRY_RUN) plus an honestly-scoped "clear context". Every action
//      writes an events row, so the dashboard can never mutate the fleet
//      without leaving an audit trail.
//
// Nothing here ever touches state/PAUSE-QUOTA: that file is the machine's
// auto-clearing park and src/lib/quota.ts owns it exclusively.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, db, readJson } from './db';

// ---------------------------------------------------------------------------
// Loops
// ---------------------------------------------------------------------------

/** The scheduled loops. Mirrors src/loops/index.ts; kept local so the
 *  dashboard stays standalone (it must render with the supervisor stopped). */
export const LOOP_NAMES = [
  'pm', 'designer', 'devloop', 'codereview', 'qa', 'automation', 'orchestrator',
] as const;
export type LoopName = (typeof LOOP_NAMES)[number];

const STATE_DIR = path.join(ROOT, 'state');
const LOGS_DIR = path.join(ROOT, 'logs', 'iterations');

// ---------------------------------------------------------------------------
// Model context windows
// ---------------------------------------------------------------------------

export interface ModelWindow {
  /** Max input tokens the model accepts (the context window). */
  max: number;
  /** false => this is a fallback guess, and the UI must say so. */
  exact: boolean;
  /** Which table key matched, or '(default)'. */
  matched: string;
}

/**
 * Context windows keyed by model id, date suffix stripped.
 *
 * Values are the published max-input-token figures for the models this fleet
 * can actually resolve through config/models.json. `exact: false` marks a
 * fallback — the UI renders those with a "~ est." marker rather than implying
 * a measured limit. Override or extend without editing this file by dropping a
 * config/model-windows.json of {"<model-id>": {"max": N, "exact": true}}.
 *
 * The authoritative live source is the Models API (`max_input_tokens`), which
 * a headless fleet has no reason to call on every poll — hence the table.
 */
const MODEL_WINDOWS: Record<string, { max: number; exact: boolean }> = {
  // 1M-context generation
  'claude-opus-5': { max: 1_000_000, exact: true },
  'claude-sonnet-5': { max: 1_000_000, exact: true },
  'claude-fable-5': { max: 1_000_000, exact: true },
  'claude-mythos-5': { max: 1_000_000, exact: true },
  'claude-opus-4-8': { max: 1_000_000, exact: true },
  'claude-opus-4-7': { max: 1_000_000, exact: true },
  'claude-opus-4-6': { max: 1_000_000, exact: true },
  'claude-sonnet-4-6': { max: 1_000_000, exact: true },
  // 200k generation
  'claude-haiku-4-5': { max: 200_000, exact: true },
  // Older aliases the fleet could still be pinned to — sizes not re-verified,
  // so they are flagged as estimates.
  'claude-opus-4-5': { max: 200_000, exact: false },
  'claude-sonnet-4-5': { max: 200_000, exact: false },
  'claude-opus-4-1': { max: 200_000, exact: false },
  'claude-opus-4-0': { max: 200_000, exact: false },
  'claude-sonnet-4-0': { max: 200_000, exact: false },
};

/** Unknown model => assume the SMALLER window. An over-read bar warns early;
 *  an under-read one would hide an agent that is genuinely about to run out. */
const DEFAULT_WINDOW = { max: 200_000, exact: false };

let windowOverrides: Record<string, { max: number; exact?: boolean }> | null = null;
function overrides(): Record<string, { max: number; exact?: boolean }> {
  if (windowOverrides === null) {
    windowOverrides = readJson<Record<string, { max: number; exact?: boolean }>>(
      path.join(ROOT, 'config', 'model-windows.json'), {});
  }
  return windowOverrides;
}

/** Strip a trailing -YYYYMMDD snapshot suffix: claude-haiku-4-5-20251001 -> claude-haiku-4-5. */
function baseModelId(model: string): string {
  return model.trim().toLowerCase().replace(/-\d{8}$/, '');
}

export function contextWindow(model: string | null | undefined): ModelWindow {
  if (!model) return { ...DEFAULT_WINDOW, matched: '(unknown model)' };
  const base = baseModelId(model);
  const ov = overrides()[base] ?? overrides()[model];
  if (ov && Number.isFinite(Number(ov.max))) {
    return { max: Number(ov.max), exact: ov.exact !== false, matched: `${base} (config)` };
  }
  const hit = MODEL_WINDOWS[base];
  if (hit) return { ...hit, matched: base };
  return { ...DEFAULT_WINDOW, matched: '(default)' };
}

/** The whole table, for the UI's "how do you know?" disclosure. */
export function modelWindowTable(): { model: string; max: number; exact: boolean }[] {
  const merged: Record<string, { max: number; exact: boolean }> = { ...MODEL_WINDOWS };
  for (const [k, v] of Object.entries(overrides())) {
    if (Number.isFinite(Number(v.max))) merged[k] = { max: Number(v.max), exact: v.exact !== false };
  }
  return Object.entries(merged)
    .map(([model, w]) => ({ model, ...w }))
    .sort((a, b) => b.max - a.max || a.model.localeCompare(b.model));
}

// ---------------------------------------------------------------------------
// Live context sampling from the per-session JSONL tee
// ---------------------------------------------------------------------------

export interface LiveContext {
  session_id: string;
  model: string | null;
  /** input + cache_read + cache_creation of the NEWEST request = context size. */
  context_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  /** context growth between the last two sampled requests (null if only one). */
  delta_tokens: number | null;
  /** requests observed in the sampled tail — a floor, not a total. */
  sampled_requests: number;
  /** true if a result frame was seen: the session has finished. */
  finished: boolean;
  /** mtime of the tee file — how fresh this reading is. */
  sampled_at: string;
  /** tee path relative to ROOT, for debugging. */
  source: string;
}

interface CacheEntry { mtimeMs: number; size: number; value: LiveContext | null }
const teeCache = new Map<string, CacheEntry>();

/** Read the last `maxBytes` of a file, dropping the leading partial line. */
function readTail(file: string, maxBytes = 512 * 1024): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return '';
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    const txt = buf.toString('utf8');
    if (start === 0) return txt;
    const nl = txt.indexOf('\n');
    return nl === -1 ? '' : txt.slice(nl + 1);
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

interface Usage { input: number; read: number; create: number; out: number }

function usageOf(u: unknown): Usage | null {
  if (!u || typeof u !== 'object') return null;
  const o = u as Record<string, unknown>;
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const usage = {
    input: n(o.input_tokens),
    read: n(o.cache_read_input_tokens),
    create: n(o.cache_creation_input_tokens),
    out: n(o.output_tokens),
  };
  // A frame with no token fields at all is not a usage record.
  return usage.input || usage.read || usage.create || usage.out ? usage : null;
}

/** Parse one tee file into a context reading. Never throws. */
function parseTee(file: string, mtimeMs: number): LiveContext | null {
  const txt = readTail(file);
  if (!txt) return null;

  let sessionId = '';
  let model: string | null = null;
  let finished = false;
  let sampled = 0;
  let last: Usage | null = null;
  let prev: Usage | null = null;

  for (const line of txt.split('\n')) {
    if (!line || line[0] !== '{') continue;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof m.session_id === 'string' && m.session_id) sessionId = m.session_id;
    if (m.type === 'system' && m.subtype === 'init' && typeof m.model === 'string') model = m.model;
    if (m.type === 'assistant') {
      const msg = (m.message ?? {}) as Record<string, unknown>;
      if (typeof msg.model === 'string') model = msg.model;
      const u = usageOf(msg.usage);
      // The SDK emits several assistant frames per request as the message
      // streams; they repeat identical input/cache counts and only grow
      // output_tokens. Count a NEW request only when the prompt side changes.
      if (u) {
        const sameRequest = last
          && last.input === u.input && last.read === u.read && last.create === u.create;
        if (!sameRequest) { prev = last; sampled++; }
        last = u;
      }
    }
    if (m.type === 'result') finished = true;
  }

  if (!sessionId || !last) return null;
  const ctx = last.input + last.read + last.create;
  const prevCtx = prev ? prev.input + prev.read + prev.create : null;
  return {
    session_id: sessionId,
    model,
    context_tokens: ctx,
    input_tokens: last.input,
    cache_read_tokens: last.read,
    cache_creation_tokens: last.create,
    output_tokens: last.out,
    delta_tokens: prevCtx === null ? null : ctx - prevCtx,
    sampled_requests: sampled,
    finished,
    sampled_at: new Date(mtimeMs).toISOString(),
    source: path.relative(ROOT, file),
  };
}

/**
 * Sample every recent tee file and index the readings by session id.
 *
 * Bounded on purpose: newest `perLoop` files per loop, and only those touched
 * inside `maxAgeMs`. Unchanged files are served from cache (keyed on
 * mtime+size), so a 5 s poll re-reads only what the fleet actually wrote.
 */
export function liveContexts(opts: { perLoop?: number; maxAgeMs?: number } = {}): Map<string, LiveContext> {
  const perLoop = opts.perLoop ?? 8;
  const maxAgeMs = opts.maxAgeMs ?? 12 * 3600_000;
  const cutoff = Date.now() - maxAgeMs;
  const out = new Map<string, LiveContext>();

  let loopDirs: string[];
  try {
    loopDirs = fs.readdirSync(LOGS_DIR);
  } catch {
    return out;                                   // no logs yet — pane says so
  }

  const seen = new Set<string>();
  for (const loop of loopDirs) {
    const dir = path.join(LOGS_DIR, loop);
    let files: { p: string; mtimeMs: number; size: number }[];
    try {
      files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const p = path.join(dir, f);
          try {
            const st = fs.statSync(p);
            return { p, mtimeMs: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        })
        .filter((x): x is { p: string; mtimeMs: number; size: number } => x !== null)
        .filter((x) => x.mtimeMs >= cutoff)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, perLoop);
    } catch {
      continue;
    }

    for (const f of files) {
      seen.add(f.p);
      const hit = teeCache.get(f.p);
      let value: LiveContext | null;
      if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) {
        value = hit.value;
      } else {
        value = parseTee(f.p, f.mtimeMs);
        teeCache.set(f.p, { mtimeMs: f.mtimeMs, size: f.size, value });
      }
      if (!value) continue;
      // Same session can appear in >1 file only pathologically; newest wins.
      const cur = out.get(value.session_id);
      if (!cur || cur.sampled_at < value.sampled_at) out.set(value.session_id, value);
    }
  }

  // Bound the cache to what we still look at.
  for (const key of [...teeCache.keys()]) if (!seen.has(key)) teeCache.delete(key);
  return out;
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/** Every control action lands in `events` before it is reported as done. */
function logControl(action: string, detail: unknown, ticket: number | null = null): void {
  try {
    db.prepare(
      `INSERT INTO events (loop, session_id, ticket, event, tool, detail)
       VALUES ('dashboard', NULL, ?, 'control', ?, ?)`,
    ).run(ticket, action, JSON.stringify(detail ?? {}).slice(0, 400));
  } catch { /* the action still happened; never fail a control on logging */ }
}

// ---------------------------------------------------------------------------
// Control-plane authorisation
// ---------------------------------------------------------------------------

/** Per-process token. Only obtainable by an authorized GET, so a cross-site
 *  POST cannot forge one. Rotates on restart. */
const CONTROL_TOKEN = crypto.randomBytes(24).toString('hex');
export function controlToken(): string { return CONTROL_TOKEN; }

export function verifyControlToken(t: unknown): boolean {
  if (typeof t !== 'string' || t.length !== CONTROL_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(t, 'utf8'), Buffer.from(CONTROL_TOKEN, 'utf8'));
}

export interface ControlAvailability { enabled: boolean; reason: string }

/**
 * Destructive controls are refused outright when the server is reachable from
 * off-box without Basic auth. A read-only dashboard on a trusted LAN is a
 * judgement call; an unauthenticated "stop the fleet / delete accumulated
 * state" button on 0.0.0.0 is not.
 */
export function controlsAvailability(o: { local: boolean; authOn: boolean }): ControlAvailability {
  if (String(process.env.DASH_CONTROLS || '').toLowerCase() === 'off') {
    return { enabled: false, reason: 'controls disabled by DASH_CONTROLS=off' };
  }
  if (!o.local && !o.authOn) {
    return {
      enabled: false,
      reason: 'refused: bound to a non-local address without BASIC_AUTH_USER/BASIC_AUTH_PASS. '
        + 'Set both (or bind 127.0.0.1 and use an SSH tunnel) to enable controls.',
    };
  }
  return { enabled: true, reason: o.authOn ? 'basic auth' : 'local bind' };
}

export class ControlError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Touch-file helpers
// ---------------------------------------------------------------------------

function touch(file: string, body: Record<string, unknown>): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...body, set_at: new Date().toISOString() }, null, 2));
}

function fileSince(file: string): string | null {
  try {
    return new Date(fs.statSync(file).mtimeMs).toISOString();
  } catch {
    return null;
  }
}

function exists(file: string): boolean {
  try { return fs.existsSync(file); } catch { return false; }
}

const PAUSE_FILE = path.join(STATE_DIR, 'PAUSE');
const DRYRUN_FILE = path.join(STATE_DIR, 'DRY_RUN');
const drainFile = (loop: string) => path.join(STATE_DIR, `DRAIN-${loop}`);

function assertLoop(v: unknown): LoopName {
  const s = String(v ?? '');
  if (!(LOOP_NAMES as readonly string[]).includes(s)) {
    throw new ControlError(`unknown loop '${s}' (expected one of ${LOOP_NAMES.join(', ')})`);
  }
  return s as LoopName;
}

/** Most recent recorded deploy, or null. Rendered next to the deploy button. */
function lastDeployRow(): { at: string; ref: string; ticket: number | null; actor: string | null } | null {
  try {
    return (db.prepare('SELECT at, ref, ticket, actor FROM deploys ORDER BY at DESC, id DESC LIMIT 1')
      .get() as { at: string; ref: string; ticket: number | null; actor: string | null } | undefined) ?? null;
  } catch {
    return null;                                   // table not created yet
  }
}

/** Current control-plane state, for the UI's always-visible status pills. */
export function controlState(avail: ControlAvailability) {
  return {
    last_deploy: lastDeployRow(),
    paused: exists(PAUSE_FILE),
    paused_since: fileSince(PAUSE_FILE),
    dry_run: exists(DRYRUN_FILE),
    dry_run_since: fileSince(DRYRUN_FILE),
    drains: LOOP_NAMES.filter((l) => exists(drainFile(l)))
      .map((loop) => ({ loop, since: fileSince(drainFile(loop)) })),
    loops: [...LOOP_NAMES],
    enabled: avail.enabled,
    reason: avail.reason,
  };
}

// ---------------------------------------------------------------------------
// "Clear context" — defined honestly
// ---------------------------------------------------------------------------
//
// Agent sessions are already fresh per iteration (run-iteration.ts spawns one
// query() and never resumes), so there is no conversation to wipe. What DOES
// accumulate and get re-read on later iterations is:
//   (a) the per-loop / per-ticket notes, design docs, QA cases and reports the
//       loops write under state/<loop>/ (the only place write-scope.js lets
//       them write);
//   (b) tickets_cache — the label/board mirror the loops and orchestrator read
//       instead of re-querying GitLab;
//   (c) optionally the archived transcripts under state/transcripts/.
// Clearing removes exactly that and nothing else. It never touches the events
// ledger, the quota ledger, worktrees, branches, GitLab, or the supervisor's
// schedule — those are either audit or live infrastructure.

/** Never deletable, whatever the scope: switches, live infra, and the ledger. */
function isProtectedName(name: string): boolean {
  return name === 'PAUSE' || name === 'PAUSE-QUOTA' || name === 'PAUSE-NETWORK'
    || name === 'DRY_RUN' || name === 'ports.json' || name === 'last-run.json'
    || name === '.env'
    || name.startsWith('oneloop.db') || name.startsWith('DRAIN-')
    || name.startsWith('.quota-warned-');
}

/** Resolve `p` and assert it stays under state/ — defeats ../ and symlinks. */
function underState(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      head = fs.realpathSync(head);
      break;
    } catch {
      const parent = path.dirname(head);
      if (parent === head) break;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
  const real = path.join(head, ...tail);
  let base: string;
  try { base = fs.realpathSync(STATE_DIR); } catch { base = path.resolve(STATE_DIR); }
  if (real !== base && !real.startsWith(base + path.sep)) {
    throw new ControlError(`refusing to touch a path outside state/: ${p}`, 400);
  }
  if (real === base) throw new ControlError('refusing to delete state/ itself', 400);
  if (isProtectedName(path.basename(real))) {
    throw new ControlError(`refusing to delete protected file ${path.basename(real)}`, 400);
  }
  return real;
}

export interface ClearTarget { path: string; kind: 'dir' | 'file'; files: number; bytes: number }

function measure(p: string): { kind: 'dir' | 'file'; files: number; bytes: number } | null {
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { return null; }
  if (!st.isDirectory()) return { kind: 'file', files: 1, bytes: st.size };
  let files = 0;
  let bytes = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const child = path.join(dir, e.name);
      if (e.isDirectory()) { walk(child, depth + 1); continue; }
      files++;
      try { bytes += fs.statSync(child).size; } catch { /* raced */ }
    }
  };
  walk(p, 0);
  return { kind: 'dir', files, bytes };
}

/** Collect entries under `dir` (bounded depth) whose basename names `iid`. */
function ticketMatches(dir: string, iid: number): string[] {
  // (^|non-digit) iid (non-digit|$) — so 8608 never matches 18608 or 86081.
  const re = new RegExp(`(^|[^0-9])${iid}([^0-9]|$)`);
  const hits: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > 3) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const child = path.join(d, e.name);
      if (re.test(e.name)) { hits.push(child); continue; }   // matched: take whole subtree
      if (e.isDirectory()) walk(child, depth + 1);
    }
  };
  walk(dir, 0);
  return hits;
}

export interface ClearPlan {
  scope: string;
  preview: boolean;
  targets: ClearTarget[];
  tickets_cache_rows: number;
  totals: { files: number; bytes: number };
  notes: string[];
  untouched: string[];
}

interface ClearOpts {
  loop?: string;
  ticket?: number;
  all?: boolean;
  preview?: boolean;
  include_transcripts?: boolean;
}

function transcriptTargets(loopFilter: string | null): string[] {
  const base = path.join(STATE_DIR, 'transcripts');
  if (!exists(base)) return [];
  if (!loopFilter) return [base];
  const hits: string[] = [];
  let days: fs.Dirent[];
  try { days = fs.readdirSync(base, { withFileTypes: true }); } catch { return []; }
  for (const d of days) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    let files: string[];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) if (f.startsWith(`${loopFilter}-`)) hits.push(path.join(dir, f));
  }
  return hits;
}

/**
 * Build (and optionally execute) a clear plan. `preview: true` returns exactly
 * what WOULD be removed without touching anything — the UI shows that before
 * the button commits, so "clear context" is never a blind action.
 */
export function clearContext(o: ClearOpts): ClearPlan {
  const preview = o.preview === true;
  const notes: string[] = [];
  const untouched = [
    'events + quota_usage ledgers (audit history)',
    'git worktrees, branches, and everything on GitLab',
    'state/ports.json worktree port leases and state/last-run.json schedule',
    'state/PAUSE, PAUSE-QUOTA, DRY_RUN, DRAIN-* switches',
  ];

  let scope: string;
  const candidates: string[] = [];
  let ticketRows = 0;
  let ticketIid: number | null = null;

  if (o.all) {
    scope = 'every loop (fleet reset)';
    for (const l of LOOP_NAMES) candidates.push(path.join(STATE_DIR, l));
    ticketRows = countTickets(null);
    notes.push('Removes every loop\'s accumulated notes/docs/reports under state/<loop>/.');
    notes.push(`Empties tickets_cache (${ticketRows} row(s)) — the board mirror rebuilds on the next scan of each loop.`);
  } else if (o.ticket !== undefined && o.ticket !== null && String(o.ticket) !== '') {
    const iid = Number(o.ticket);
    if (!Number.isInteger(iid) || iid <= 0) throw new ControlError('ticket must be a positive integer');
    ticketIid = iid;
    scope = `ticket #${iid}`;
    for (const l of LOOP_NAMES) {
      const dir = path.join(STATE_DIR, l);
      if (exists(dir)) candidates.push(...ticketMatches(dir, iid));
    }
    ticketRows = countTickets(iid);
    notes.push(`Removes files/dirs naming #${iid} under every state/<loop>/ (notes, design docs, QA cases).`);
    notes.push(`Drops its tickets_cache row (${ticketRows}) so the next scan re-reads labels from GitLab.`);
    notes.push('The ticket\'s worktree, branch, and MR are NOT touched.');
  } else if (o.loop) {
    const loop = assertLoop(o.loop);
    scope = `loop ${loop}`;
    candidates.push(path.join(STATE_DIR, loop));
    notes.push(`Removes state/${loop}/ — everything this loop accumulated and re-reads on later iterations.`);
    notes.push('tickets_cache is shared across loops and is left alone for a single-loop clear.');
  } else {
    throw new ControlError('clear_context needs one of: loop, ticket, or all');
  }

  if (o.include_transcripts) {
    candidates.push(...transcriptTargets(o.all ? null : (o.loop ? assertLoop(o.loop) : null)));
    notes.push('Also removes archived session transcripts under state/transcripts/ (audit data).');
  } else {
    untouched.push('state/transcripts/ archives and state/subagents/ captures');
  }

  const targets: ClearTarget[] = [];
  let files = 0;
  let bytes = 0;
  for (const c of candidates) {
    const real = underState(c);                     // throws on anything unsafe
    const m = measure(real);
    if (!m) continue;                               // already gone
    targets.push({ path: path.relative(ROOT, real), kind: m.kind, files: m.files, bytes: m.bytes });
    files += m.files;
    bytes += m.bytes;
    if (!preview) {
      try { fs.rmSync(real, { recursive: true, force: true }); } catch (e) {
        throw new ControlError(`failed to remove ${path.relative(ROOT, real)}: ${String(e)}`, 500);
      }
    }
  }

  if (!preview && ticketRows > 0) {
    try {
      if (ticketIid === null) db.prepare('DELETE FROM tickets_cache').run();
      else db.prepare('DELETE FROM tickets_cache WHERE ticket = ?').run(ticketIid);
    } catch (e) {
      throw new ControlError(`failed to clear tickets_cache: ${String(e)}`, 500);
    }
  }

  const plan: ClearPlan = {
    scope,
    preview,
    targets,
    tickets_cache_rows: ticketRows,
    totals: { files, bytes },
    notes,
    untouched,
  };
  if (!preview) {
    logControl('clear_context', {
      scope,
      paths: targets.map((t) => t.path).slice(0, 12),
      files,
      bytes,
      tickets_cache_rows: ticketRows,
      transcripts: o.include_transcripts === true,
    }, ticketIid);
  }
  return plan;
}

function countTickets(iid: number | null): number {
  try {
    const r = iid === null
      ? db.prepare('SELECT COUNT(*) n FROM tickets_cache').get() as { n: number }
      : db.prepare('SELECT COUNT(*) n FROM tickets_cache WHERE ticket = ?').get(iid) as { n: number };
    return r?.n ?? 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Action dispatch
// ---------------------------------------------------------------------------

export interface ControlResult {
  ok: true;
  action: string;
  message: string;
  detail?: unknown;
}

type Params = Record<string, unknown>;

/**
 * Run one control action. Throws ControlError (with an HTTP status) on refusal.
 * The caller (server.ts) has already checked method, auth, and the CSRF token.
 */
export function dispatchControl(action: string, p: Params): ControlResult {
  switch (action) {
    case 'pause': {
      if (exists(PAUSE_FILE)) return { ok: true, action, message: 'already paused' };
      touch(PAUSE_FILE, { by: 'dashboard', note: String(p.note ?? '') });
      logControl('pause', { note: String(p.note ?? '') });
      return {
        ok: true, action,
        message: 'FLEET PAUSED — state/PAUSE written. No loop claims new work, and '
          + 'side-effectful tools are denied inside already-running sessions.',
      };
    }

    case 'resume': {
      if (!exists(PAUSE_FILE)) return { ok: true, action, message: 'not paused' };
      try { fs.rmSync(PAUSE_FILE, { force: true }); } catch (e) {
        throw new ControlError(`failed to remove state/PAUSE: ${String(e)}`, 500);
      }
      logControl('resume', {});
      return { ok: true, action, message: 'Fleet resumed — state/PAUSE removed.' };
    }

    case 'drain': {
      const loop = assertLoop(p.loop);
      touch(drainFile(loop), { by: 'dashboard', loop });
      logControl('drain', { loop });
      return {
        ok: true, action,
        message: `${loop} draining — state/DRAIN-${loop} written. It finishes in-flight work `
          + 'and claims nothing new; the other loops keep running.',
      };
    }

    case 'undrain': {
      const loop = assertLoop(p.loop);
      try { fs.rmSync(drainFile(loop), { force: true }); } catch (e) {
        throw new ControlError(`failed to remove state/DRAIN-${loop}: ${String(e)}`, 500);
      }
      logControl('undrain', { loop });
      return { ok: true, action, message: `${loop} resumed — state/DRAIN-${loop} removed.` };
    }

    case 'dry_run_on': {
      if (exists(DRYRUN_FILE)) return { ok: true, action, message: 'DRY RUN already on' };
      touch(DRYRUN_FILE, { by: 'dashboard' });
      logControl('dry_run_on', {});
      return {
        ok: true, action,
        message: 'DRY RUN ON — every GitLab write and forge Bash call is denied. Local work continues.',
      };
    }

    case 'dry_run_off': {
      // Turning DRY_RUN off is the single most consequential switch here: the
      // fleet starts mutating real tickets, branches and MRs. Typed confirm.
      if (String(p.confirm ?? '') !== 'GO LIVE') {
        throw new ControlError('turning DRY RUN off requires confirm="GO LIVE"', 400);
      }
      if (!exists(DRYRUN_FILE)) return { ok: true, action, message: 'DRY RUN already off' };
      try { fs.rmSync(DRYRUN_FILE, { force: true }); } catch (e) {
        throw new ControlError(`failed to remove state/DRY_RUN: ${String(e)}`, 500);
      }
      logControl('dry_run_off', { confirmed: true });
      return {
        ok: true, action,
        message: 'DRY RUN OFF — the fleet is LIVE. Label swaps, comments, branches, '
          + 'pushes and MRs now reach gitlab.arbisoft.com.',
      };
    }

    // The other half of Slack's `deployed`. QA is held until a HUMAN says the
    // shadow branch is actually up, and the person doing that is often looking
    // at this page rather than at Slack — with the Slack allowlist unconfigured,
    // this is the only way to open the gate at all.
    case 'deployed': {
      const ref = String(p.ref ?? 'stage').trim();
      if (!/^[A-Za-z0-9._\-/]{1,60}$/.test(ref)) throw new ControlError(`bad ref '${ref}'`);
      const ticket = p.ticket === undefined || p.ticket === null || p.ticket === ''
        ? null : Number(p.ticket);
      if (ticket !== null && (!Number.isInteger(ticket) || ticket <= 0)) {
        throw new ControlError('ticket must be a positive integer');
      }
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS deploys (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          ref TEXT NOT NULL, ticket INTEGER, actor TEXT, source TEXT)`);
        db.prepare('INSERT INTO deploys (ref, ticket, actor, source) VALUES (?, ?, ?, ?)')
          .run(ref, ticket, 'dashboard', 'dashboard');
      } catch (e) {
        throw new ControlError(`failed to record the deploy: ${String(e)}`, 500);
      }
      logControl('deployed', { ref, ticket }, ticket);
      return {
        ok: true, action,
        message: `Recorded: '${ref}' is deployed${ticket ? ` for #${ticket}` : ''}. QA's deploy gate `
          + 'is now open for tickets that landed before this moment.',
      };
    }

    case 'clear_context': {
      const plan = clearContext({
        loop: p.loop === undefined || p.loop === null || p.loop === '' ? undefined : String(p.loop),
        ticket: p.ticket === undefined || p.ticket === null || p.ticket === '' ? undefined : Number(p.ticket),
        all: p.all === true,
        preview: p.preview === true,
        include_transcripts: p.include_transcripts === true,
      });
      return {
        ok: true, action,
        message: plan.preview
          ? `Preview: ${plan.targets.length} path(s), ${plan.totals.files} file(s) would be removed for ${plan.scope}.`
          : `Cleared ${plan.scope}: removed ${plan.targets.length} path(s) / ${plan.totals.files} file(s)`
            + (plan.tickets_cache_rows ? ` and ${plan.tickets_cache_rows} tickets_cache row(s).` : '.'),
        detail: plan,
      };
    }

    case 'reset_all': {
      if (String(p.confirm ?? '') !== 'RESET ALL') {
        throw new ControlError('reset_all requires confirm="RESET ALL"', 400);
      }
      const plan = clearContext({
        all: true,
        preview: p.preview === true,
        include_transcripts: p.include_transcripts === true,
      });
      return {
        ok: true, action,
        message: plan.preview
          ? `Preview: fleet reset would remove ${plan.targets.length} path(s) / ${plan.totals.files} file(s) `
            + `and ${plan.tickets_cache_rows} tickets_cache row(s).`
          : `FLEET CONTEXT RESET — removed ${plan.targets.length} path(s) / ${plan.totals.files} file(s) `
            + `and ${plan.tickets_cache_rows} tickets_cache row(s).`,
        detail: plan,
      };
    }

    default:
      throw new ControlError(`unknown control action '${action}'`, 404);
  }
}
