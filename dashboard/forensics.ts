// dashboard/forensics.ts — read what the agents actually DID, and where the
// prompts and skills are failing them.
//
// The rest of the monitor answers "is this session alive". This module answers
// the two questions you have when you want to IMPROVE the fleet:
//
//   1. What did this agent actually do?      -> readTranscript()  (/api/session/<id>/transcript)
//   2. Where are the skills/prompts failing? -> frictionReport()  (/api/friction?days=7)
//
// Both are on-demand only. Nothing here runs on the 5 s /api/state poll.
//
// Every finding carries a `hint` naming the artefact to edit — the loop prompt
// in src/loops/<x>.ts and/or a skill under skills/<name>/ — resolved through
// config/skill-map.json. A friction row you cannot act on is just noise.
//
// SAFETY: transcripts contain model-written text, ticket bodies and shell
// output. Two rules hold here and in the page that renders this:
//   - every string leaving this module goes through redact() + strip(), which
//     removes credential-shaped substrings and terminal control characters;
//   - the caller renders with textContent, never innerHTML. This module hands
//     back DATA, never markup.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rows, row, ROOT, readJson, parseTs } from './db';

// ---------------------------------------------------------------------------
// Caps — a 200k-token transcript must not wedge the page
// ---------------------------------------------------------------------------

const MAX_FILE_BYTES = 12 * 1024 * 1024; // read the TAIL past this
const TEXT_CAP = 4_000;                  // per assistant text block
const REPORT_CAP = 8_000;                // the closing report is the payload
const USER_CAP = 1_200;                  // injected/user turns: context only
const SUMMARY_CAP = 400;                 // one tool-input line
const DEFAULT_ENTRIES = 300;
const MAX_ENTRIES = 1_000;

// ---------------------------------------------------------------------------
// Scrubbing
// ---------------------------------------------------------------------------

/** Credential-shaped substrings. Deliberately greedy: a false positive costs a
 *  masked word on a dashboard, a false negative prints a live token. */
const SECRETS: RegExp[] = [
  /\bglpat-[A-Za-z0-9_-]{8,}/g,                                   // GitLab PAT
  /\bgl(?:cbt|deploy|ptt|rt|soat)-[A-Za-z0-9_-]{8,}/g,            // other GitLab tokens
  /\bxox[abeprs]-[A-Za-z0-9-]{8,}/g,                              // Slack
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,                                  // Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,                                // GitHub
  /\bAKIA[0-9A-Z]{16}\b/g,                                        // AWS key id
  /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /\b(?:Bearer|Authorization:)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY)\b\s*[:=]\s*["']?[^\s"'&]{6,}/g,
];

function redact(s: string): string {
  let out = s;
  for (const re of SECRETS) out = out.replace(re, '[redacted]');
  return out;
}

/** Drop ANSI escapes and control characters (newlines and tabs survive).
 *  Captured shell output is full of colour codes and cursor moves, and a lone
 *  CR can hide the rest of a line in a <pre>. Built with new RegExp from ASCII
 *  source so the escape bytes cannot be mangled by an editor. */
const ANSI_CSI = new RegExp('\\u001b\\[[0-9;?]*[ -/]*[@-~]', 'g');
const ANSI_ESC = new RegExp('\\u001b[@-Z\\\\-_]', 'g');
const CTRL     = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]', 'g');

function strip(s: string): string {
  return s.replace(ANSI_CSI, '').replace(ANSI_ESC, '').replace(/\r\n?/g, '\n').replace(CTRL, '');
}

/** The only way a transcript string is allowed to leave this module. */
function clean(s: unknown, cap: number): string {
  if (typeof s !== 'string') return '';
  const t = strip(redact(s));
  return t.length > cap ? t.slice(0, cap) : t;
}

// ---------------------------------------------------------------------------
// Small typed helpers (tsconfig is strict; transcripts are untyped JSON)
// ---------------------------------------------------------------------------

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function asNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function parseJson(s: string | null | undefined): Record<string, unknown> | null {
  if (!s) return null;
  try { return asObj(JSON.parse(s)); } catch { return null; }
}

// ---------------------------------------------------------------------------
// loop -> artefacts (which file do I edit to fix this?)
// ---------------------------------------------------------------------------

// LoopSpec.name -> the file that holds its persona/scanPrompt/buildPrompt.
const LOOP_FILE: Record<string, string> = {
  pm: 'pm.ts',
  designer: 'designer.ts',
  devloop: 'dev.ts',
  codereview: 'review.ts',
  qa: 'qa.ts',
  automation: 'automation.ts',
  orchestrator: 'orchestrator.ts',
};

let skillMapCache: { at: number; map: Record<string, string[]> } | null = null;

function skillMap(): Record<string, string[]> {
  if (skillMapCache && Date.now() - skillMapCache.at < 60_000) return skillMapCache.map;
  const raw = readJson<Record<string, unknown>>(path.join(ROOT, 'config', 'skill-map.json'), {});
  const map: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_')) continue; // "_comment"
    if (Array.isArray(v)) map[k] = v.filter((x): x is string => typeof x === 'string');
  }
  skillMapCache = { at: Date.now(), map };
  return map;
}

export interface Artefacts {
  loop: string;
  /** repo-relative path of the loop's prompt file, or null for an unknown loop */
  prompt: string | null;
  /** repo-relative SKILL.md paths that exist on disk */
  skills: string[];
}

function artefactsFor(loop: string): Artefacts {
  const file = LOOP_FILE[loop];
  const skills = (skillMap()[loop] || [])
    .map((s) => `skills/${s}/SKILL.md`)
    .filter((rel) => {
      try { return fs.existsSync(path.join(ROOT, rel)); } catch { return false; }
    });
  return { loop, prompt: file ? `src/loops/${file}` : null, skills };
}

/** One actionable sentence: what to change, and where. */
function hint(loop: string, remedy: string): string {
  const a = artefactsFor(loop);
  const where = a.prompt ? `edit ${a.prompt} (${loop} persona/buildPrompt)` : `no prompt file mapped for loop '${loop}'`;
  const sk = a.skills.length
    ? `; skills in play: ${a.skills.slice(0, 3).join(', ')}${a.skills.length > 3 ? ` (+${a.skills.length - 3} more)` : ''}`
    : '';
  return `${remedy} — ${where}${sk}`;
}

// ---------------------------------------------------------------------------
// (A) TRANSCRIPT READER
// ---------------------------------------------------------------------------

export type TranscriptEntry =
  | { i: number; ts: string; kind: 'text'; text: string; truncated: boolean }
  | { i: number; ts: string; kind: 'thinking'; chars: number }
  | { i: number; ts: string; kind: 'tool'; name: string; summary: string; error?: true }
  | { i: number; ts: string; kind: 'tool_error'; name: string; text: string }
  | { i: number; ts: string; kind: 'user'; text: string; truncated: boolean }
  | { i: number; ts: string; kind: 'system'; subtype: string; text: string }
  | { i: number; ts: string; kind: 'result'; subtype: string; turns: number | null; text: string };

export interface TranscriptFound {
  found: true;
  generated_at: string;
  session_id: string;
  source: 'archive' | 'live';
  path: string;
  file_bytes: number;
  tail_only: boolean;
  meta: Record<string, unknown> | null;
  totals: {
    records: number;
    assistant_messages: number;
    tool_calls: number;
    text_blocks: number;
    tool_errors: number;
    parse_failures: number;
    entries: number;
  };
  tool_counts: { tool: string; count: number }[];
  final: { subtype: string | null; turns: number | null; report: string };
  dropped_older: number;
  entries: TranscriptEntry[];
}

export interface TranscriptMissing {
  found: false;
  generated_at: string;
  session_id: string;
  reason: string;
}

/** Absolute roots a transcript may legitimately live under. Anything else in
 *  the DB (schema drift, a hand-edited row) is refused rather than read. */
function transcriptRoots(): string[] {
  return [
    path.join(ROOT, 'state', 'transcripts'),
    path.join(os.homedir(), '.claude', 'projects'),
  ];
}

function insideAllowedRoot(p: string): boolean {
  const abs = path.resolve(p);
  return transcriptRoots().some((r) => abs === r || abs.startsWith(r + path.sep));
}

/** Resolve the session's transcript. Archived copy wins: it is immutable and
 *  survives the live file being pruned by Claude Code. */
function locateTranscript(sessionId: string): { file: string; source: 'archive' | 'live' } | null {
  // 1. The archive hook records the exact destination it wrote.
  const arch = row<{ detail: string | null }>(
    `SELECT detail FROM events
     WHERE session_id = ? AND event = 'transcript_archived'
     ORDER BY id DESC LIMIT 1`, sessionId);
  const archPath = asStr(parseJson(arch?.detail)?.transcript);
  if (archPath && insideAllowedRoot(archPath) && fs.existsSync(archPath)) {
    return { file: archPath, source: 'archive' };
  }

  // 2. Scan the archive tree by filename suffix (<loop>-<ticket|na>-<session>.jsonl).
  //    One shallow readdir per day directory; the tree is small by construction.
  const base = path.join(ROOT, 'state', 'transcripts');
  const suffix = `-${sessionId}.jsonl`;
  const stack: string[] = [base];
  let scanned = 0;
  while (stack.length && scanned < 200) {
    const dir = stack.pop() as string;
    scanned++;
    let names: fs.Dirent[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of names) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) { stack.push(full); continue; }
      if (d.name.endsWith(suffix)) return { file: full, source: 'archive' };
    }
  }

  // 3. Fall back to the live path the SessionEnd hook recorded.
  const end = rows<{ detail: string | null }>(
    `SELECT detail FROM events
     WHERE session_id = ? AND event = 'session_end'
     ORDER BY id DESC LIMIT 4`, sessionId);
  for (const e of end) {
    const p = asStr(parseJson(e.detail)?.transcript_path);
    if (p && insideAllowedRoot(p) && fs.existsSync(p)) return { file: p, source: 'live' };
  }

  // 4. Still running (no session_end yet): Claude Code stores the live file at
  //    ~/.claude/projects/<cwd with / and . replaced by ->/<session>.jsonl.
  const encoded = ROOT.replace(/[/.]/g, '-');
  const guess = path.join(os.homedir(), '.claude', 'projects', encoded, `${sessionId}.jsonl`);
  if (insideAllowedRoot(guess) && fs.existsSync(guess)) return { file: guess, source: 'live' };

  return null;
}

/** Whole file, or its last MAX_FILE_BYTES with the partial first line dropped. */
function readMaybeTail(file: string): { text: string; size: number; tail: boolean } {
  const size = fs.statSync(file).size;
  if (size <= MAX_FILE_BYTES) return { text: fs.readFileSync(file, 'utf8'), size, tail: false };
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_FILE_BYTES);
    fs.readSync(fd, buf, 0, MAX_FILE_BYTES, size - MAX_FILE_BYTES);
    const text = buf.toString('utf8');
    const nl = text.indexOf('\n');
    return { text: nl >= 0 ? text.slice(nl + 1) : text, size, tail: true };
  } finally {
    fs.closeSync(fd);
  }
}

/** Pull the one field of a tool input a human actually wants to read. */
export function summariseInput(input: unknown): string {
  const o = asObj(input);
  if (!o) return typeof input === 'string' ? clean(input, SUMMARY_CAP) : '';

  for (const k of ['command', 'file_path', 'pattern', 'prompt', 'description', 'path', 'url', 'query', 'reason'] as const) {
    if (typeof o[k] === 'string' && o[k]) {
      const extra = k === 'pattern' && typeof o.path === 'string' ? ` in ${o.path}` : '';
      return clean(String(o[k]) + extra, SUMMARY_CAP);
    }
  }
  // Label swaps are the fleet's command surface — show the target with the set.
  if (Array.isArray(o.labels)) {
    const iid = o.issue_iid ?? o.merge_request_iid;
    return clean(`${iid ? `#${iid} ` : ''}labels=[${o.labels.join(', ')}]`, SUMMARY_CAP);
  }
  if (o.removed || o.added) return clean(`-${JSON.stringify(o.removed)} +${JSON.stringify(o.added)}`, SUMMARY_CAP);

  // GitLab MCP calls: project_id is constant noise, the iid/filters are the point.
  const bits = Object.entries(o)
    .filter(([k]) => k !== 'project_id')
    .map(([k, v]) => `${k}=${String(Array.isArray(v) ? v.join('|') : v).slice(0, 60)}`);
  if (bits.length) return clean(bits.join(' '), SUMMARY_CAP);
  return clean(JSON.stringify(o), SUMMARY_CAP);
}

/** Flatten a tool_result content payload to a short readable string. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return clean(content, USER_CAP);
  const parts: string[] = [];
  for (const c of asArr(content)) {
    const o = asObj(c);
    if (o && o.type === 'text') parts.push(asStr(o.text));
  }
  return clean(parts.join('\n'), USER_CAP);
}

/**
 * Read one session's transcript as a compact, already-readable timeline.
 *
 * Never throws: a missing, unreadable or corrupt file comes back as
 * {found:false, reason} so the panel can say why instead of blanking.
 */
export function readTranscript(sessionId: string, limit = DEFAULT_ENTRIES): TranscriptFound | TranscriptMissing {
  const generated_at = new Date().toISOString();
  const miss = (reason: string): TranscriptMissing => ({ found: false, generated_at, session_id: sessionId, reason });

  let loc: { file: string; source: 'archive' | 'live' } | null;
  try {
    loc = locateTranscript(sessionId);
  } catch (err) {
    return miss(`transcript lookup failed: ${String((err as Error)?.message || err).slice(0, 200)}`);
  }
  if (!loc) {
    return miss('no transcript found — no transcript_archived event, no archived file, and no readable ' +
      'transcript_path on session_end. Sessions killed before SessionEnd (reap, crash) leave none.');
  }

  let text: string;
  let size: number;
  let tail: boolean;
  try {
    ({ text, size, tail } = readMaybeTail(loc.file));
  } catch (err) {
    return miss(`unreadable: ${String((err as Error)?.message || err).slice(0, 200)}`);
  }

  const cap = Math.min(MAX_ENTRIES, Math.max(20, limit | 0 || DEFAULT_ENTRIES));
  const entries: TranscriptEntry[] = [];
  const toolCounts = new Map<string, number>();
  const toolNameById = new Map<string, string>();
  let records = 0, assistantMsgs = 0, toolCalls = 0, textBlocks = 0, toolErrors = 0, parseFailures = 0;
  let lastReport = '';
  let resultSubtype: string | null = null;
  let resultTurns: number | null = null;
  let i = 0;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown> | null;
    try { rec = asObj(JSON.parse(line)); } catch { parseFailures++; continue; }
    if (!rec) { parseFailures++; continue; }
    records++;
    const ts = asStr(rec.timestamp);
    const type = asStr(rec.type);

    if (type === 'assistant') {
      assistantMsgs++;
      const msg = asObj(rec.message);
      for (const block of asArr(msg?.content)) {
        const b = asObj(block);
        if (!b) continue;
        if (b.type === 'text') {
          const raw = asStr(b.text);
          if (!raw.trim()) continue;
          textBlocks++;
          lastReport = raw; // the closing report is the last one standing
          const t = clean(raw, TEXT_CAP);
          entries.push({ i: i++, ts, kind: 'text', text: t, truncated: t.length < strip(redact(raw)).length });
        } else if (b.type === 'thinking') {
          // Record THAT thinking happened, never its contents (and never the
          // `signature` blob). Archived transcripts usually carry an empty
          // thinking string with only the signature — emitting those would put
          // a row of noise between every real step, so they are dropped.
          const chars = asStr(b.thinking).length;
          if (chars > 0) entries.push({ i: i++, ts, kind: 'thinking', chars });
        } else if (b.type === 'tool_use') {
          toolCalls++;
          const name = asStr(b.name) || 'unknown';
          toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
          const id = asStr(b.id);
          if (id) toolNameById.set(id, name);
          entries.push({ i: i++, ts, kind: 'tool', name, summary: summariseInput(b.input) });
        }
      }
      continue;
    }

    if (type === 'user') {
      const msg = asObj(rec.message);
      const content = msg?.content;
      if (typeof content === 'string') {
        const t = clean(content, USER_CAP);
        if (t.trim()) entries.push({ i: i++, ts, kind: 'user', text: t, truncated: content.length > USER_CAP });
        continue;
      }
      for (const block of asArr(content)) {
        const b = asObj(block);
        if (!b) continue;
        if (b.type === 'tool_result') {
          // Full results are megabytes of JSON — only errors earn a line, and
          // they are the guard denials and failed commands you came here for.
          if (b.is_error !== true) continue;
          toolErrors++;
          const name = toolNameById.get(asStr(b.tool_use_id)) || 'tool';
          entries.push({ i: i++, ts, kind: 'tool_error', name, text: toolResultText(b.content) });
        } else if (b.type === 'text') {
          const raw = asStr(b.text);
          if (!raw.trim()) continue;
          entries.push({ i: i++, ts, kind: 'user', text: clean(raw, USER_CAP), truncated: raw.length > USER_CAP });
        }
      }
      continue;
    }

    if (type === 'system') {
      entries.push({
        i: i++, ts, kind: 'system',
        subtype: clean(asStr(rec.subtype) || 'system', 80),
        text: clean(asStr(rec.content), 300),
      });
      continue;
    }

    if (type === 'result') {
      // Present in SDK-written transcripts; absent from Claude Code project
      // files, where the closing report is simply the last assistant text.
      resultSubtype = clean(asStr(rec.subtype) || 'result', 80);
      resultTurns = asNum(rec.num_turns) ?? asNum(rec.turns);
      const r = asStr(rec.result);
      if (r) lastReport = r;
      entries.push({ i: i++, ts, kind: 'result', subtype: resultSubtype, turns: resultTurns, text: clean(r, REPORT_CAP) });
    }
  }

  const meta = row<Record<string, unknown>>(
    `SELECT session_id, loop, agent, kind, ticket, model, started_at, ended_at,
            subtype, turns, input_tokens, output_tokens, cache_read_tokens,
            cache_creation_tokens, cost_usd
     FROM sessions WHERE session_id = ?`, sessionId) ?? null;

  const dropped = Math.max(0, entries.length - cap);

  return {
    found: true,
    generated_at,
    session_id: sessionId,
    source: loc.source,
    path: loc.file,
    file_bytes: size,
    tail_only: tail,
    meta,
    totals: {
      records, assistant_messages: assistantMsgs, tool_calls: toolCalls,
      text_blocks: textBlocks, tool_errors: toolErrors, parse_failures: parseFailures,
      entries: entries.length,
    },
    tool_counts: [...toolCounts.entries()]
      .map(([tool, count]) => ({ tool, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
    final: {
      subtype: resultSubtype ?? (typeof meta?.subtype === 'string' ? meta.subtype : null),
      turns: resultTurns ?? asNum(meta?.turns),
      report: clean(lastReport, REPORT_CAP),
    },
    dropped_older: dropped,
    entries: dropped ? entries.slice(-cap) : entries, // newest N
  };
}

// ---------------------------------------------------------------------------
// (B) FRICTION ANALYSIS
// ---------------------------------------------------------------------------

/** Guard reason text -> family. Order matters: first match wins. */
const GUARD_FAMILIES: { family: string; re: RegExp; remedy: string }[] = [
  {
    family: 'network',
    re: /UNREACHABLE|network partition|VPN|circuit breaker/i,
    remedy: 'Agents keep firing GitLab calls while the network is down and then retry. ' +
      'Teach the prompt to check the reachability line in its brief and end the turn immediately on a network deny',
  },
  {
    family: 'dry-run',
    re: /DRY[ _-]?RUN/i,
    remedy: 'Agents attempt real GitLab writes during a rehearsal run. ' +
      'The prompt should state up front that DRY_RUN means report-only and skip the write step entirely',
  },
  {
    family: 'sleep-cap',
    re: /Blocking sleep|sleep of \d+s|exceeds the \d+s cap/i,
    remedy: 'Agents block on long sleeps instead of finishing the job. ' +
      'Add a "match verification effort to change risk" rule and a bounded-poll recipe',
  },
  {
    family: 'merge-is-human',
    re: /Merging is HUMAN-only|merge_merge_request|never merge/i,
    remedy: 'The agent tried to merge. Restate the merge gate in the prompt: swap the label and stop, never call the merge tool',
  },
  {
    family: 'label-verify',
    re: /label change|labels array|'AI' label|issue_iid missing|GITLAB_READ_TOKEN/i,
    remedy: 'Label swaps are being attempted without the data the guard needs to verify them. ' +
      'Spell out the exact update_issue shape (issue_iid + the FULL label array including permanent markers)',
  },
  {
    family: 'branch-naming',
    re: /naming policy|Branch '|New branch '/i,
    remedy: 'Branch names (often shell fragments leaking into the guard) violate policy. ' +
      'Give the prompt the literal branch pattern and tell it to avoid glob/redirect syntax in git commands',
  },
  {
    family: 'protected-branch',
    re: /protected branch|Force-push|mirror|branch-delete/i,
    remedy: 'Pushes aimed at a protected branch or used --force. State the branch-and-MR flow explicitly',
  },
  {
    family: 'write-scope',
    re: /read-only git|has read-only|Only the devloop mutates/i,
    remedy: 'A read-only role reached for git writes. Its persona must say plainly which tools it may mutate with',
  },
  {
    family: 'quota',
    re: /quota|weekly budget|token budget/i,
    remedy: 'Runs are hitting the quota gate. Trim the prompt\'s work scope or lower the model tier for this loop',
  },
  {
    family: 'shell-parse',
    re: /Unparseable shell segment|simplify the command/i,
    remedy: 'Compound shell one-liners defeat the git guard. Ask for one simple git command per Bash call',
  },
];

function guardFamily(reason: string): { family: string; remedy: string } {
  for (const f of GUARD_FAMILIES) if (f.re.test(reason)) return { family: f.family, remedy: f.remedy };
  return { family: 'other', remedy: 'Unclassified guard denial — read the reason text and decide whether the prompt can prevent it' };
}

/** Day-granularity cutoff. events.ts and sessions.started_at use different
 *  separators ('T' vs ' '), and 'YYYY-MM-DD ' sorts BEFORE 'YYYY-MM-DDT' — a
 *  full-precision cutoff would silently drop rows. A date-only bound compares
 *  correctly against both and still uses idx_events_ts / idx_sessions_started. */
function cutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

// ---- 1. guard denials -------------------------------------------------------

export interface GuardRow {
  loop: string; family: string; count: number;
  /** DERIVED, not counted: guard_deny rows carry no session_id (see below). */
  sessions: number;
  example_ticket: number | null; example_reason: string; example_segment: string;
  tools: string[]; last_seen: string; hint: string;
}

/** How far back a guard denial may reach to claim a session. */
const ATTRIBUTION_WINDOW_MS = 20 * 60_000;

function guardDenials(since: string): GuardRow[] {
  // guard_deny rows are written by the hooks WITHOUT a session_id, so "how many
  // distinct runs hit this" has to be derived: attribute each denial to the most
  // recent event on the same loop that does carry one. Both subqueries are index
  // seeks on idx_events_loop_ts, and near_ts lets us reject a stale match rather
  // than credit a run from hours earlier.
  const raw = rows<{
    ts: string; loop: string; ticket: number | null; tool: string | null; detail: string | null;
    session_id: string | null; near_ts: string | null;
  }>(
    `SELECT g.ts, g.loop, g.ticket, g.tool, g.detail,
            (SELECT e.session_id FROM events e
              WHERE e.loop = g.loop AND e.session_id IS NOT NULL AND e.ts <= g.ts
              ORDER BY e.ts DESC LIMIT 1) AS session_id,
            (SELECT e.ts FROM events e
              WHERE e.loop = g.loop AND e.session_id IS NOT NULL AND e.ts <= g.ts
              ORDER BY e.ts DESC LIMIT 1) AS near_ts
     FROM events g
     WHERE g.event = 'guard_deny' AND g.ts >= ?
     ORDER BY g.id DESC LIMIT 500`, since);

  const acc = new Map<string, {
    loop: string; family: string; remedy: string; count: number;
    sessions: Set<string>; tools: Set<string>; ticket: number | null;
    reason: string; segment: string; last: string;
  }>();

  for (const r of raw) {
    const d = parseJson(r.detail);
    const reason = asStr(d?.reason) || asStr(r.detail) || '';
    const { family, remedy } = guardFamily(reason);
    const key = `${r.loop}::${family}`;
    let e = acc.get(key);
    if (!e) {
      e = {
        loop: r.loop, family, remedy, count: 0, sessions: new Set(), tools: new Set(),
        ticket: r.ticket, reason: clean(reason, 300), segment: clean(asStr(d?.segment), 200),
        last: r.ts,
      };
      acc.set(key, e);
    }
    e.count++;
    const gap = r.near_ts ? parseTs(r.ts) - parseTs(r.near_ts) : NaN;
    if (r.session_id && Number.isFinite(gap) && gap >= 0 && gap <= ATTRIBUTION_WINDOW_MS) {
      e.sessions.add(r.session_id);
    }
    if (r.tool) e.tools.add(r.tool);
    if (e.ticket === null && r.ticket !== null) e.ticket = r.ticket;
    if (r.ts > e.last) e.last = r.ts;
  }

  return [...acc.values()]
    .sort((a, b) => b.count - a.count || b.sessions.size - a.sessions.size)
    .map((e) => ({
      loop: e.loop, family: e.family, count: e.count, sessions: e.sessions.size,
      example_ticket: e.ticket, example_reason: e.reason, example_segment: e.segment,
      tools: [...e.tools].slice(0, 6), last_seen: e.last,
      hint: hint(e.loop, `${e.count}x '${e.family}' denial${e.sessions.size ? ` across ~${e.sessions.size} run(s)` : ''}. ${e.remedy}`),
    }));
}

// ---- 2. turn hogs -----------------------------------------------------------

export interface TurnHogRow {
  session_id: string; loop: string; ticket: number | null; model: string | null;
  turns: number; subtype: string | null; started_at: string; duration_s: number | null;
  cost_usd: number | null; why: 'top-decile' | 'errored' | 'top-decile+errored'; hint: string;
}

const BAD_SUBTYPES = new Set(['error_max_turns', 'error_during_execution']);

function turnHogs(since: string): { threshold_turns: number; sessions_considered: number; rows: TurnHogRow[] } {
  const all = rows<{
    session_id: string; loop: string; ticket: number | null; model: string | null;
    turns: number | null; subtype: string | null; started_at: string; ended_at: string | null; cost_usd: number | null;
  }>(`SELECT session_id, loop, ticket, model, turns, subtype, started_at, ended_at, cost_usd
      FROM sessions WHERE started_at >= ? ORDER BY started_at DESC LIMIT 3000`, since);

  const turnsSorted = all.map((s) => s.turns || 0).sort((a, b) => b - a);
  // Top decile by turns; floor of 5 so a quiet week does not flag 2-turn triggers.
  const idx = Math.max(0, Math.floor(turnsSorted.length * 0.1) - 1);
  const threshold = Math.max(5, turnsSorted[idx] ?? 0);

  const out: TurnHogRow[] = [];
  for (const s of all) {
    const turns = s.turns || 0;
    const errored = Boolean(s.subtype && BAD_SUBTYPES.has(s.subtype));
    const hoggy = turns >= threshold && turns > 0;
    if (!errored && !hoggy) continue;
    const st = parseTs(s.started_at), en = s.ended_at ? parseTs(s.ended_at) : NaN;
    const dur = Number.isFinite(st) && Number.isFinite(en) ? Math.round((en - st) / 1000) : null;
    const why: TurnHogRow['why'] = errored && hoggy ? 'top-decile+errored' : errored ? 'errored' : 'top-decile';
    out.push({
      session_id: s.session_id, loop: s.loop, ticket: s.ticket, model: s.model,
      turns, subtype: s.subtype, started_at: s.started_at, duration_s: dur, cost_usd: s.cost_usd,
      why,
      hint: hint(s.loop, errored
        ? `Run ended '${s.subtype}' after ${turns} turns — the task as written does not fit one run. Split the prompt's steps or raise its stopping rule`
        : `${turns} turns (top decile, >=${threshold}) — the prompt is letting this loop wander. Add an explicit "stop when" condition`),
    });
  }
  out.sort((a, b) => b.turns - a.turns);
  return { threshold_turns: threshold, sessions_considered: all.length, rows: out.slice(0, 25) };
}

// ---- 3. wasted wall-clock ---------------------------------------------------

const DEV_SERVER_RE = /npm (?:run )?(?:start|dev)\b|react-scripts|webpack(?:-dev-server)?|vite\b|scripts\/start\.js|manage\.py runserver|nohup .*start/i;
const LOG_POLL_RE = /tail\s+(?:-f|-n?\s*\d+)?\s*[^|;&]*\.log/i;

/** Best-effort seconds a Bash command would block for.
 *  Handles the two shapes that actually show up: a bare `sleep N`, and
 *  `for i in $(seq A B); do sleep N; ... done`. Capped so a pathological
 *  command cannot dominate the totals. */
export function estimateSleepSeconds(cmd: string): number {
  let per = 0;
  for (const m of cmd.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)/g)) per += Number(m[1]) || 0;
  if (!per) return 0;

  let iterations = 1;
  for (const m of cmd.matchAll(/\$\(\s*seq\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?\s*\)/g)) {
    const a = Number(m[1]), b = m[2] === undefined ? null : Number(m[2]), c = m[3] === undefined ? null : Number(m[3]);
    let n = a;                                   // seq N
    if (b !== null && c === null) n = b - a + 1; // seq A B
    if (b !== null && c !== null) n = Math.floor((c - a) / (b || 1)) + 1; // seq A STEP B
    if (Number.isFinite(n) && n > iterations) iterations = n;
  }
  return Math.min(3600, Math.round(per * iterations));
}

export interface WasteLoopRow {
  loop: string; commands: number; est_sleep_s: number; dev_server_starts: number;
  log_polls: number; sleeps_blocked_by_guard: number; sessions: number; hint: string;
}
export interface WasteWorstRow {
  ts: string; loop: string; session_id: string | null; ticket: number | null;
  est_sleep_s: number; kinds: string[]; command: string;
}

function wastedWallClock(since: string): { total_est_s: number; by_loop: WasteLoopRow[]; worst: WasteWorstRow[] } {
  const raw = rows<{ ts: string; loop: string; session_id: string | null; ticket: number | null; detail: string | null }>(
    `SELECT ts, loop, session_id, ticket, detail FROM events
     WHERE event = 'pre_tool' AND tool = 'Bash' AND ts >= ?
       AND (detail LIKE '%sleep%' OR detail LIKE '%tail %' OR detail LIKE '%start.js%'
            OR detail LIKE '%runserver%' OR detail LIKE '%npm start%' OR detail LIKE '%npm run dev%')
     ORDER BY id DESC LIMIT 4000`, since);

  const blocked = rows<{ loop: string; c: number }>(
    `SELECT loop, COUNT(*) c FROM events
     WHERE event = 'guard_deny' AND ts >= ? AND detail LIKE '%sleep%' GROUP BY loop`, since);
  const blockedBy = new Map(blocked.map((b) => [b.loop, b.c]));

  const acc = new Map<string, { loop: string; commands: number; est: number; dev: number; polls: number; sessions: Set<string> }>();
  const worst: WasteWorstRow[] = [];
  let total = 0;

  for (const r of raw) {
    const cmd = asStr(parseJson(r.detail)?.command);
    if (!cmd) continue;
    const est = estimateSleepSeconds(cmd);
    const isDev = DEV_SERVER_RE.test(cmd);
    const isPoll = LOG_POLL_RE.test(cmd);
    // A long block, or a dev-server boot / log poll: all three are the same
    // failure — verification effort wildly out of proportion to the change.
    if (est < 60 && !isDev && !isPoll) continue;

    let e = acc.get(r.loop);
    if (!e) { e = { loop: r.loop, commands: 0, est: 0, dev: 0, polls: 0, sessions: new Set() }; acc.set(r.loop, e); }
    e.commands++;
    e.est += est;
    if (isDev) e.dev++;
    if (isPoll) e.polls++;
    if (r.session_id) e.sessions.add(r.session_id);
    total += est;

    const kinds: string[] = [];
    if (est >= 60) kinds.push('long-sleep');
    if (isDev) kinds.push('dev-server');
    if (isPoll) kinds.push('log-poll');
    worst.push({
      ts: r.ts, loop: r.loop, session_id: r.session_id, ticket: r.ticket,
      est_sleep_s: est, kinds, command: clean(cmd, 300),
    });
  }

  worst.sort((a, b) => b.est_sleep_s - a.est_sleep_s);
  const by_loop = [...acc.values()]
    .sort((a, b) => b.est - a.est || b.commands - a.commands)
    .map((e) => ({
      loop: e.loop, commands: e.commands, est_sleep_s: e.est, dev_server_starts: e.dev,
      log_polls: e.polls, sleeps_blocked_by_guard: blockedBy.get(e.loop) || 0, sessions: e.sessions.size,
      hint: hint(e.loop, `~${Math.round(e.est / 60)} min of blocking waits over ${e.commands} command(s) in ${e.sessions.size} session(s)` +
        `${e.dev ? `, incl. ${e.dev} dev-server boot(s)` : ''}. Add a proportionality rule: a one-line/low-risk change is verified by reading the diff and the unit test, NOT by booting the app`),
    }));

  return { total_est_s: total, by_loop, worst: worst.slice(0, 20) };
}

// ---- 4. retry storms --------------------------------------------------------

export interface RetryRow {
  session_id: string; loop: string; ticket: number | null; tool: string;
  count: number; example: string; last_seen: string; hint: string;
}
export interface RepeatRow {
  session_id: string; loop: string; tool: string; count: number; command: string; hint: string;
}

function retryStorms(since: string): { by_tool: RetryRow[]; repeated_commands: RepeatRow[] } {
  const byTool = rows<{ session_id: string; loop: string; ticket: number | null; tool: string; c: number; last: string; sample: string | null }>(
    `SELECT session_id, loop, MAX(ticket) AS ticket, tool, COUNT(*) c,
            MAX(ts) AS last, MAX(detail) AS sample
     FROM events
     WHERE event = 'pre_tool' AND ts >= ? AND session_id IS NOT NULL AND tool IS NOT NULL
     GROUP BY session_id, tool HAVING c > 5
     ORDER BY c DESC LIMIT 40`, since);

  const repeated = rows<{ session_id: string; loop: string; tool: string; c: number; detail: string | null }>(
    `SELECT session_id, loop, tool, COUNT(*) c, detail
     FROM events
     WHERE event = 'pre_tool' AND ts >= ? AND session_id IS NOT NULL AND detail IS NOT NULL
     GROUP BY session_id, tool, detail HAVING c >= 3
     ORDER BY c DESC LIMIT 40`, since);

  return {
    by_tool: byTool.map((r) => ({
      session_id: r.session_id, loop: r.loop, ticket: r.ticket, tool: r.tool, count: r.c,
      example: summariseInput(parseJson(r.sample)), last_seen: r.last,
      hint: hint(r.loop, `${r.tool} called ${r.c}x in ONE session. If this is a search loop, the prompt should name the exact file/filter to fetch instead of letting the agent hunt`),
    })),
    repeated_commands: repeated.map((r) => ({
      session_id: r.session_id, loop: r.loop, tool: r.tool, count: r.c,
      command: summariseInput(parseJson(r.detail)),
      hint: hint(r.loop, `identical ${r.tool} call repeated ${r.c}x — the agent is waiting on something that never changes. Give it a bounded-retry rule and an explicit give-up-and-report path`),
    })),
  };
}

// ---- 5. tool mix ------------------------------------------------------------

const GITLAB_WRITE_RE =
  /^mcp__gitlab__(create|update|delete|merge|approve|unapprove|publish|bulk_publish|resolve|protect|unprotect|push|fork|mark_|upload_|add_|remove_)/;

export interface ToolMixRow {
  loop: string; calls: number; sessions: number;
  top: { tool: string; count: number }[];
  gitlab: { read: number; write: number; write_read_ratio: number | null };
  hint: string | null;
}

function toolMix(since: string): ToolMixRow[] {
  // Bounded: the rarest (loop, tool) pairs fall off the end rather than the
  // busiest, so `calls` is a floor on a pathological week, exact in practice.
  const raw = rows<{ loop: string; tool: string; c: number }>(
    `SELECT loop, tool, COUNT(*) c
     FROM events WHERE event = 'pre_tool' AND ts >= ? AND tool IS NOT NULL
     GROUP BY loop, tool ORDER BY c DESC LIMIT 600`, since);

  // Distinct sessions per loop needs its own pass — a max over per-tool counts
  // would undercount any loop whose sessions use different tools.
  const sessionCounts = new Map(rows<{ loop: string; s: number }>(
    `SELECT loop, COUNT(DISTINCT session_id) s
     FROM events WHERE event = 'pre_tool' AND ts >= ? AND session_id IS NOT NULL
     GROUP BY loop`, since).map((r) => [r.loop, r.s]));

  const acc = new Map<string, { loop: string; calls: number; sessions: number; top: { tool: string; count: number }[]; read: number; write: number }>();
  for (const r of raw) {
    let e = acc.get(r.loop);
    if (!e) { e = { loop: r.loop, calls: 0, sessions: sessionCounts.get(r.loop) ?? 0, top: [], read: 0, write: 0 }; acc.set(r.loop, e); }
    e.calls += r.c;
    e.top.push({ tool: r.tool, count: r.c });
    if (r.tool.startsWith('mcp__gitlab__')) {
      if (GITLAB_WRITE_RE.test(r.tool)) e.write += r.c; else e.read += r.c;
    }
  }

  return [...acc.values()]
    .sort((a, b) => b.calls - a.calls)
    .map((e) => {
      const ratio = e.read ? +(e.write / e.read).toFixed(3) : null;
      // A loop whose job is to WRITE (post threads, swap labels, open MRs) but
      // that reads 50x per write is spending its run orienting, not delivering.
      const lopsided = e.read >= 20 && e.write === 0;
      return {
        loop: e.loop, calls: e.calls, sessions: e.sessions,
        top: e.top.sort((a, b) => b.count - a.count).slice(0, 8),
        gitlab: { read: e.read, write: e.write, write_read_ratio: ratio },
        hint: lopsided
          ? hint(e.loop, `${e.read} GitLab reads and 0 writes in this window — the loop is orienting but never delivering. Check the prompt states the write step as mandatory and names the exact tool`)
          : null,
      };
    });
}

// ---- 6. overflow events -----------------------------------------------------

export interface OverflowRow {
  loop: string; source_tool: string; overflows: number; sessions: number;
  follow_up_calls: number; example_session: string | null; last_seen: string; hint: string;
}

/** 'mcp-gitlab-list_issues-1786431331233.txt' -> 'mcp__gitlab__list_issues' */
function toolFromOverflowFile(name: string): string {
  const base = name.replace(/-\d{10,}\.txt$/, '').replace(/\.txt$/, '');
  return base.replace(/^mcp-([A-Za-z0-9]+)-/, 'mcp__$1__');
}

function overflowEvents(since: string): { total: number; rows: OverflowRow[] } {
  const raw = rows<{ ts: string; loop: string; session_id: string | null; event: string; tool: string | null; detail: string | null }>(
    `SELECT ts, loop, session_id, event, tool, detail FROM events
     WHERE ts >= ? AND detail LIKE '%tool-results%' AND event IN ('pre_tool','post_tool')
     ORDER BY id DESC LIMIT 3000`, since);

  const acc = new Map<string, {
    loop: string; source: string; files: Set<string>; sessions: Set<string>;
    followUps: number; last: string; example: string | null;
  }>();
  let total = 0;

  for (const r of raw) {
    if (r.event !== 'pre_tool') continue; // count each attempt once
    const m = /tool-results\/([^"'\\\s]+\.txt)/.exec(asStr(r.detail));
    if (!m) continue;
    total++;
    const file = m[1];
    const source = toolFromOverflowFile(file);
    const key = `${r.loop}::${source}`;
    let e = acc.get(key);
    if (!e) { e = { loop: r.loop, source, files: new Set(), sessions: new Set(), followUps: 0, last: r.ts, example: r.session_id }; acc.set(key, e); }
    e.files.add(file);
    if (r.session_id) e.sessions.add(r.session_id);
    e.followUps++;
    if (r.ts > e.last) e.last = r.ts;
  }

  const out = [...acc.values()]
    .sort((a, b) => b.followUps - a.followUps)
    .map((e) => ({
      loop: e.loop, source_tool: e.source, overflows: e.files.size, sessions: e.sessions.size,
      follow_up_calls: e.followUps, example_session: e.example, last_seen: e.last,
      hint: hint(e.loop, `${e.source} overflowed to a tool-results file ${e.files.size} time(s); the agent then burned ${e.followUps} Read/Grep call(s) grepping the dump — the classic wrong-MR/wrong-ticket failure. Require a NARROW query (state, labels, iid, per_page) on that call in the prompt`),
    }));

  return { total, rows: out.slice(0, 20) };
}

// ---- recommendations --------------------------------------------------------

export interface Recommendation {
  artefact: string; kind: 'loop-prompt' | 'skill'; loop: string; score: number; signals: string[];
}

/** Roll every finding up to the file you would actually open. The loop prompt
 *  carries the full weight of its signals; its skills carry a share, because a
 *  rule can live in either place and you want both in front of you. */
function recommendations(parts: {
  guard: GuardRow[]; hogs: TurnHogRow[]; waste: WasteLoopRow[];
  retry: RetryRow[]; overflow: OverflowRow[]; mix: ToolMixRow[];
}): Recommendation[] {
  const byLoop = new Map<string, { score: number; signals: string[] }>();
  const add = (loop: string, score: number, signal: string): void => {
    if (!loop) return;
    let e = byLoop.get(loop);
    if (!e) { e = { score: 0, signals: [] }; byLoop.set(loop, e); }
    e.score += score;
    if (e.signals.length < 6) e.signals.push(signal);
  };

  for (const g of parts.guard) add(g.loop, g.count * 2, `${g.count}x guard '${g.family}'`);
  for (const h of parts.hogs) add(h.loop, h.why === 'errored' || h.why === 'top-decile+errored' ? 8 : 3, `${h.turns}-turn run (${h.why})`);
  for (const w of parts.waste) add(w.loop, Math.min(40, Math.round(w.est_sleep_s / 60)), `~${Math.round(w.est_sleep_s / 60)} min blocked on waits`);
  for (const r of parts.retry) add(r.loop, 2, `${r.tool} x${r.count} in one session`);
  for (const o of parts.overflow) add(o.loop, o.follow_up_calls, `${o.source_tool} overflow -> ${o.follow_up_calls} follow-up reads`);
  for (const m of parts.mix) if (m.hint) add(m.loop, 5, `${m.gitlab.read} GitLab reads, 0 writes`);

  const out: Recommendation[] = [];
  for (const [loop, e] of byLoop) {
    const a = artefactsFor(loop);
    if (a.prompt) out.push({ artefact: a.prompt, kind: 'loop-prompt', loop, score: Math.round(e.score), signals: e.signals });
    for (const s of a.skills) {
      out.push({ artefact: s, kind: 'skill', loop, score: Math.round(e.score / Math.max(2, a.skills.length)), signals: e.signals });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 12);
}

// ---- the report ------------------------------------------------------------

export interface FrictionReport {
  generated_at: string;
  window_days: number;
  since: string;
  cached: boolean;
  compute_ms: number;
  totals: {
    sessions: number; events: number; guard_denials: number;
    errored_sessions: number; est_wasted_minutes: number; overflow_events: number;
  };
  recommendations: Recommendation[];
  guard_denials: GuardRow[];
  turn_hogs: ReturnType<typeof turnHogs>;
  wasted_wall_clock: ReturnType<typeof wastedWallClock>;
  retry_storms: ReturnType<typeof retryStorms>;
  tool_mix: ToolMixRow[];
  overflow: ReturnType<typeof overflowEvents>;
}

// On-demand endpoint, but a curious click-through can fire it several times in
// a row; a short memo keeps that off the DB without ever showing stale data
// for long. NOT wired into the 5 s poll.
const CACHE_MS = 20_000;
let cache: { key: number; at: number; data: FrictionReport } | null = null;

export function frictionReport(days = 7): FrictionReport {
  const window = Math.min(90, Math.max(1, Math.round(days) || 7));
  if (cache && cache.key === window && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.data, cached: true };
  }

  const t0 = Date.now();
  const since = cutoff(window);

  const guard = guardDenials(since);
  const hogs = turnHogs(since);
  const waste = wastedWallClock(since);
  const retry = retryStorms(since);
  const mix = toolMix(since);
  const overflow = overflowEvents(since);

  const sessionCount = row<{ c: number }>(
    'SELECT COUNT(*) c FROM sessions WHERE started_at >= ?', since)?.c ?? 0;
  const eventCount = row<{ c: number }>(
    'SELECT COUNT(*) c FROM events WHERE ts >= ?', since)?.c ?? 0;
  // The true count, not the count inside the capped turn_hogs list.
  const erroredCount = row<{ c: number }>(
    `SELECT COUNT(*) c FROM sessions
     WHERE started_at >= ? AND subtype IN ('error_max_turns','error_during_execution')`, since)?.c ?? 0;

  const data: FrictionReport = {
    generated_at: new Date().toISOString(),
    window_days: window,
    since,
    cached: false,
    compute_ms: 0,
    totals: {
      sessions: sessionCount,
      events: eventCount,
      guard_denials: guard.reduce((n, g) => n + g.count, 0),
      errored_sessions: erroredCount,
      est_wasted_minutes: Math.round(waste.total_est_s / 60),
      overflow_events: overflow.total,
    },
    recommendations: recommendations({ guard, hogs: hogs.rows, waste: waste.by_loop, retry: retry.by_tool, overflow: overflow.rows, mix }),
    guard_denials: guard,
    turn_hogs: hogs,
    wasted_wall_clock: waste,
    retry_storms: retry,
    tool_mix: mix,
    overflow,
  };
  data.compute_ms = Date.now() - t0;

  cache = { key: window, at: Date.now(), data };
  return data;
}
