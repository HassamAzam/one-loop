// dashboard/otlp.ts — OTLP/JSON trace receiver + span store + read APIs.
//
// The Claude Code CLI has OpenTelemetry built in. src/config.ts buildBaseEnv()
// hands each spawned session the env vars that switch it on and point it here:
//
//   CLAUDE_CODE_ENABLE_TELEMETRY=1
//   CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1        <- required for spans
//   OTEL_TRACES_EXPORTER=otlp
//   OTEL_EXPORTER_OTLP_PROTOCOL=http/json        <- this file speaks JSON only
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:5050/otlp
//   OTEL_LOG_TOOL_DETAILS=1
//   OTEL_RESOURCE_ATTRIBUTES=oneloop.loop_id=...,oneloop.loop=...,oneloop.iteration=...
//
// The exporter POSTs to <endpoint>/v1/traces. There is NO OTel SDK in this
// process and no new dependency: OTLP/JSON is just JSON over HTTP, and the
// store is the SQLite file the rest of the dashboard already uses.
//
// Nothing here writes to, reads from, or can influence orchestration. It is a
// sink plus three read queries.
//
// ===========================================================================
// THE QUERIES — copy/paste into `sqlite3 state/oneloop.db`
// ===========================================================================
// Everything below is what /api/loops, /api/traces and /api/trace/<id> run for
// you. Run them by hand whenever you want the raw truth.
//
//   -- (1) ALL MY LOOPS AT ONCE: one row per LOOP_ID, newest activity first.
//   SELECT loop_id,
//          MAX(loop_iteration)      AS latest_iteration,
//          COUNT(DISTINCT trace_id) AS traces,
//          COUNT(*)                 AS spans,
//          SUM(status = 'ERROR')    AS errors,
//          MAX(received_at)         AS last_activity
//     FROM spans
//    GROUP BY loop_id
//    ORDER BY last_activity DESC;
//
//   -- (2) ONE LOOP, ITERATION BY ITERATION: where did the time go?
//   SELECT loop_iteration,
//          COUNT(DISTINCT trace_id) AS traces,
//          COUNT(*)                 AS spans,
//          ROUND(SUM(duration_ms)/1000.0, 1) AS span_seconds,
//          SUM(status = 'ERROR')    AS errors,
//          MIN(received_at)         AS started,
//          MAX(received_at)         AS ended
//     FROM spans
//    WHERE loop_id = 'devloop#7'          -- <- your LOOP_ID here
//    GROUP BY loop_iteration
//    ORDER BY loop_iteration DESC;
//
//   -- (3) THE SUBAGENT FLEET FOR ONE LOOP: who spawned whom, and how long.
//   SELECT name, subagent_type, agent_id, parent_agent_id,
//          ROUND(duration_ms) AS ms, status, session_id
//     FROM spans
//    WHERE loop_id = 'devloop#7' AND subagent_type IS NOT NULL
//    ORDER BY start_ns;
//
//   -- (4) SLOWEST SPANS ACROSS THE WHOLE FLEET, last 24 h.
//   SELECT loop_id, name, ROUND(duration_ms) AS ms, status, trace_id
//     FROM spans
//    WHERE received_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')
//    ORDER BY duration_ms DESC
//    LIMIT 20;
//
//   -- (5) FROM A SPAN BACK TO A REAL TRANSCRIPT (never slugify cwd — the
//   --     path is RECORDED by the archive/session_end hooks, not derived).
//   SELECT s.loop_id, s.name, s.session_id,
//          json_extract(e.detail, '$.transcript')      AS archived,
//          json_extract(e2.detail, '$.transcript_path') AS live
//     FROM spans s
//     LEFT JOIN events e  ON e.session_id  = s.session_id AND e.event  = 'transcript_archived'
//     LEFT JOIN events e2 ON e2.session_id = s.session_id AND e2.event = 'session_end'
//    WHERE s.trace_id = '<trace_id>'
//    GROUP BY s.span_id;
//
//   -- (6) One trace's raw span rows, parent before child.
//   SELECT span_id, parent_span_id, name, ROUND(duration_ms) ms, status
//     FROM spans WHERE trace_id = '<trace_id>' ORDER BY start_ns;
// ===========================================================================
//
// SAFETY: span names and attributes are MODEL-WRITTEN TEXT (tool inputs, file
// paths, prompts). Everything leaves this module as JSON via JSON.stringify —
// no HTML is produced here. Whatever renders these strings must escape them.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { db, rows, row, ROOT, parseTs } from './db';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * Canonical DDL for the telemetry tables.
 *
 * Exported so it can be pasted VERBATIM into any other module that opens
 * state/oneloop.db (src/lib/db.ts, slack/db.js) if those processes ever need
 * the tables to exist. scripts/verify-schema.mjs compares CREATE statements
 * across modules after stripping comments and collapsing whitespace, so a
 * verbatim copy can never drift. Today only this module needs them: the
 * receiver is the only writer and the dashboard is the only reader.
 */
export const SPANS_DDL = `
CREATE TABLE IF NOT EXISTS spans (                 -- one row per OTel span from the Claude Code CLI
  span_id         TEXT PRIMARY KEY,
  trace_id        TEXT NOT NULL,
  parent_span_id  TEXT,                            -- NULL/'' at the root of a trace
  name            TEXT NOT NULL,                   -- claude_code.interaction|llm_request|tool|hook
  kind            TEXT,                            -- INTERNAL|SERVER|CLIENT|PRODUCER|CONSUMER
  start_ns        INTEGER,                         -- epoch nanoseconds, exact (bound as BigInt)
  end_ns          INTEGER,
  duration_ms     REAL,
  status          TEXT,                            -- OK|ERROR|UNSET
  service         TEXT,                            -- resource service.name, e.g. 'claude-code'
  loop_id         TEXT,                            -- OTEL_RESOURCE_ATTRIBUTES oneloop.loop_id
  loop_iteration  INTEGER,                         -- oneloop.iteration
  loop_name       TEXT,                            -- pm|designer|devloop|codereview|qa|automation|orchestrator
  session_id      TEXT,                            -- joins sessions.session_id and events.session_id
  agent_id        TEXT,
  parent_agent_id TEXT,                            -- set on subagent spans; the delegation edge
  subagent_type   TEXT,
  query_source    TEXT,
  ticket          INTEGER,
  cwd             TEXT,                            -- RECORDED, never used to derive a transcript path
  attrs_json      TEXT,                            -- resource+scope+span attributes, capped
  received_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_spans_trace    ON spans(trace_id);
CREATE INDEX IF NOT EXISTS idx_spans_loop     ON spans(loop_id, received_at);
CREATE INDEX IF NOT EXISTS idx_spans_session  ON spans(session_id);
CREATE INDEX IF NOT EXISTS idx_spans_received ON spans(received_at);
CREATE INDEX IF NOT EXISTS idx_spans_parent   ON spans(parent_span_id);

CREATE TABLE IF NOT EXISTS traces (                -- rollup, recomputed from spans on every batch
  trace_id       TEXT PRIMARY KEY,
  root_span_id   TEXT,                             -- re-derived each time: parents arrive out of order
  loop_id        TEXT,
  loop_iteration INTEGER,
  loop_name      TEXT,
  session_id     TEXT,
  ticket         INTEGER,
  started_at     TEXT,
  ended_at       TEXT,
  span_count     INTEGER NOT NULL DEFAULT 0,
  error_count    INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_traces_loop    ON traces(loop_id, started_at);
CREATE INDEX IF NOT EXISTS idx_traces_started ON traces(started_at);
`;

db.exec(SPANS_DDL);

// ---------------------------------------------------------------------------
// Limits — a hostile or merely enormous body must bounce, not wedge the server
// ---------------------------------------------------------------------------

const num = (name: string, dflt: number, min: number, max: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min && v <= max ? v : dflt;
};

/** Compressed bytes accepted on the wire. */
const MAX_BODY_BYTES = num('ONELOOP_OTLP_MAX_BODY', 8 * 1024 * 1024, 64 * 1024, 128 * 1024 * 1024);
/** Ceiling on gunzip output — the guard against a decompression bomb. Clamped
 *  so raising the body cap cannot raise this without bound. */
const MAX_INFLATED_BYTES = Math.min(MAX_BODY_BYTES * 8, 256 * 1024 * 1024);
/** Spans stored from one request; the rest are counted as dropped. */
const MAX_SPANS_PER_REQUEST = num('ONELOOP_OTLP_MAX_SPANS', 20_000, 100, 500_000);
/** attrs_json cap per span. Tool inputs can be whole file bodies. */
const MAX_ATTRS_BYTES = num('ONELOOP_OTLP_MAX_ATTRS', 16 * 1024, 1024, 1024 * 1024);
/** Spans returned for one trace tree. */
const MAX_TREE_SPANS = num('ONELOOP_OTLP_MAX_TREE', 5_000, 100, 100_000);
/** Span retention. Older rows are deleted so the DB cannot grow forever. */
const RETENTION_DAYS = num('ONELOOP_SPAN_RETENTION_DAYS', 30, 1, 3650);

/** live/idle/dead thresholds, in ms since the last span of that loop landed. */
const LIVE_MS = num('ONELOOP_LOOP_LIVE_MS', 2 * 60_000, 5_000, 3_600_000);
const IDLE_MS = num('ONELOOP_LOOP_IDLE_MS', 30 * 60_000, 60_000, 86_400_000);

// ---------------------------------------------------------------------------
// OTLP/JSON attribute decoding
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;

/**
 * OTLP/JSON wraps every attribute value in a one-key type envelope. Unwrap to a
 * plain JS value. intValue is a STRING in JSON (int64 does not survive a JS
 * number), so it is parsed rather than trusted.
 */
function anyValue(v: unknown, depth = 0): unknown {
  if (!isObj(v) || depth > 6) return null;
  if ('stringValue' in v) return asStr(v.stringValue);
  if ('boolValue' in v) return Boolean(v.boolValue);
  if ('intValue' in v) {
    const n = Number(v.intValue);
    return Number.isFinite(n) ? n : asStr(v.intValue);
  }
  if ('doubleValue' in v) {
    const n = Number(v.doubleValue);
    return Number.isFinite(n) ? n : null;
  }
  if ('arrayValue' in v && isObj(v.arrayValue)) {
    return asArr(v.arrayValue.values).slice(0, 256).map((x) => anyValue(x, depth + 1));
  }
  if ('kvlistValue' in v && isObj(v.kvlistValue)) {
    return attrsToMap(asArr(v.kvlistValue.values), depth + 1);
  }
  if ('bytesValue' in v) return `<${String(v.bytesValue).length} bytes>`;
  return null;
}

/** attributes[] -> plain object. Keys are capped so a rogue payload cannot
 *  balloon a row; values are decoded through anyValue(). */
function attrsToMap(list: unknown[], depth = 0): Json {
  const out: Json = {};
  let n = 0;
  for (const kv of list) {
    if (!isObj(kv) || n++ >= 512) break;
    const k = asStr(kv.key);
    if (!k) continue;
    out[k] = anyValue(kv.value, depth);
  }
  return out;
}

// The attribute keys we project into columns.
//
// The FIRST entry in each list is the live contract: src/lib/loopid.ts writes
// loop.id / loop.iteration / loop.name / loop.kind / oneloop.run_id /
// oneloop.ticket / oneloop.cwd into OTEL_RESOURCE_ATTRIBUTES on every spawn.
// The rest are tolerated spellings, so a rename on either side degrades to one
// blank column instead of an empty dashboard. First key present wins.
//
// Attributes NOT projected into columns (loop.kind, oneloop.run_id,
// oneloop.session_kind, model, tool_name, token counts, ...) are still stored
// in attrs_json and reachable from SQL:
//   SELECT json_extract(attrs_json, '$."oneloop.run_id"') FROM spans;
const K = {
  loop_id: ['loop.id', 'oneloop.loop_id', 'loop_id'],
  loop_iteration: ['loop.iteration', 'oneloop.iteration', 'loop_iteration', 'iteration'],
  loop_name: ['loop.name', 'oneloop.loop', 'loop_name', 'loop'],
  ticket: ['oneloop.ticket', 'ticket', 'issue_iid'],
  cwd: ['oneloop.cwd', 'cwd', 'working_directory'],
  session_id: ['session.id', 'session_id', 'claude_code.session_id', 'oneloop.session_id'],
  agent_id: ['agent_id', 'claude_code.agent_id', 'agent.id'],
  parent_agent_id: ['parent_agent_id', 'claude_code.parent_agent_id', 'parent_agent.id'],
  subagent_type: ['subagent_type', 'claude_code.subagent_type', 'tool.subagent_type'],
  query_source: ['query_source', 'claude_code.query_source'],
  service: ['service.name'],
} as const;

function pick(map: Json, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = map[k];
    if (v === undefined || v === null || v === '') continue;
    const s = asStr(v);
    if (s !== null) return s;
  }
  return null;
}

function pickInt(map: Json, keys: readonly string[]): number | null {
  const s = pick(map, keys);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

const KIND_NAMES = ['UNSPECIFIED', 'INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];

function normKind(v: unknown): string | null {
  if (typeof v === 'number') return KIND_NAMES[v] ?? String(v);
  const s = asStr(v);
  if (!s) return null;
  if (/^\d+$/.test(s)) return KIND_NAMES[Number(s)] ?? s;
  return s.replace(/^SPAN_KIND_/, '') || null;
}

/** OTLP status.code is 0 UNSET / 1 OK / 2 ERROR, as int or STATUS_CODE_* name. */
function normStatus(v: unknown): string {
  if (!isObj(v)) return 'UNSET';
  const c = v.code;
  if (typeof c === 'number') return c === 2 ? 'ERROR' : c === 1 ? 'OK' : 'UNSET';
  const s = String(c ?? '').replace(/^STATUS_CODE_/, '').toUpperCase();
  return s === 'ERROR' || s === 'OK' ? s : 'UNSET';
}

/** epoch-nanosecond string -> BigInt. Rejects anything that is not digits so a
 *  malformed field becomes NULL instead of NaN arithmetic. */
function toNs(v: unknown): bigint | null {
  const s = asStr(v);
  if (s === null) return null;
  const t = s.trim();
  if (!/^\d{1,25}$/.test(t)) return null;
  try {
    const b = BigInt(t);
    return b > 0n ? b : null;
  } catch {
    return null;
  }
}

const NS_PER_MS = 1_000_000n;

function isoFromNs(ns: bigint | number | null | undefined): string | null {
  if (ns === null || ns === undefined) return null;
  const ms = typeof ns === 'bigint' ? Number(ns / NS_PER_MS) : Math.floor(Number(ns) / 1e6);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** JSON-encode the attribute map with a hard byte cap. Over the cap, keep as
 *  many keys as fit (shortest first, so the useful scalars survive a giant
 *  tool-input blob) and record how many were dropped. */
function attrsJson(map: Json): string {
  let s = JSON.stringify(map);
  if (s.length <= MAX_ATTRS_BYTES) return s;
  const entries = Object.entries(map).sort(
    (a, b) => JSON.stringify(a[1]).length - JSON.stringify(b[1]).length,
  );
  const kept: Json = {};
  let used = 2;
  let dropped = 0;
  for (const [k, v] of entries) {
    const cost = k.length + JSON.stringify(v ?? null).length + 4;
    if (used + cost > MAX_ATTRS_BYTES - 32) { dropped++; continue; }
    kept[k] = v;
    used += cost;
  }
  if (dropped) kept._truncated_keys = dropped;
  s = JSON.stringify(kept);
  return s.length <= MAX_ATTRS_BYTES ? s : JSON.stringify({ _truncated_keys: entries.length });
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

interface SpanInsert {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  name: string;
  kind: string | null;
  start_ns: bigint | null;
  end_ns: bigint | null;
  duration_ms: number | null;
  status: string;
  service: string | null;
  loop_id: string | null;
  loop_iteration: number | null;
  loop_name: string | null;
  session_id: string | null;
  agent_id: string | null;
  parent_agent_id: string | null;
  subagent_type: string | null;
  query_source: string | null;
  ticket: number | null;
  cwd: string | null;
  attrs_json: string;
}

const insertSpan = db.prepare(`
  INSERT INTO spans (span_id, trace_id, parent_span_id, name, kind, start_ns, end_ns, duration_ms,
                     status, service, loop_id, loop_iteration, loop_name, session_id, agent_id,
                     parent_agent_id, subagent_type, query_source, ticket, cwd, attrs_json,
                     received_at)
  VALUES (@span_id, @trace_id, @parent_span_id, @name, @kind, @start_ns, @end_ns, @duration_ms,
          @status, @service, @loop_id, @loop_iteration, @loop_name, @session_id, @agent_id,
          @parent_agent_id, @subagent_type, @query_source, @ticket, @cwd, @attrs_json,
          strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(span_id) DO UPDATE SET
    trace_id = excluded.trace_id, parent_span_id = excluded.parent_span_id,
    name = excluded.name, kind = excluded.kind,
    start_ns = excluded.start_ns, end_ns = excluded.end_ns, duration_ms = excluded.duration_ms,
    status = excluded.status, service = excluded.service,
    loop_id = COALESCE(excluded.loop_id, spans.loop_id),
    loop_iteration = COALESCE(excluded.loop_iteration, spans.loop_iteration),
    loop_name = COALESCE(excluded.loop_name, spans.loop_name),
    session_id = COALESCE(excluded.session_id, spans.session_id),
    agent_id = excluded.agent_id, parent_agent_id = excluded.parent_agent_id,
    subagent_type = excluded.subagent_type, query_source = excluded.query_source,
    ticket = COALESCE(excluded.ticket, spans.ticket),
    cwd = COALESCE(excluded.cwd, spans.cwd),
    attrs_json = excluded.attrs_json
`);

/**
 * Recompute one trace's rollup from its spans.
 *
 * Spans arrive out of order and a parent can land after its children, so the
 * root is re-derived every time rather than guessed on first sight: the root is
 * the earliest span whose parent is absent from the trace. MIN() over the
 * loop columns is a "first non-NULL" pick — SQLite's MIN aggregate skips NULLs
 * and every span in a trace carries the same resource attributes.
 *
 * The WHERE clause before ON CONFLICT is load-bearing: SQLite cannot parse an
 * UPSERT attached to an INSERT..SELECT without one (it would read ON as a join).
 */
const rollupTrace = db.prepare(`
  INSERT INTO traces (trace_id, root_span_id, loop_id, loop_iteration, loop_name, session_id,
                      ticket, started_at, ended_at, span_count, error_count, updated_at)
  SELECT @t,
         (SELECT s2.span_id FROM spans s2
           WHERE s2.trace_id = @t
             AND (s2.parent_span_id IS NULL OR s2.parent_span_id = ''
                  OR NOT EXISTS (SELECT 1 FROM spans s3
                                  WHERE s3.span_id = s2.parent_span_id AND s3.trace_id = @t))
           ORDER BY s2.start_ns LIMIT 1),
         MIN(s.loop_id), MIN(s.loop_iteration), MIN(s.loop_name), MIN(s.session_id), MIN(s.ticket),
         strftime('%Y-%m-%dT%H:%M:%fZ', MIN(s.start_ns) / 1000000000.0, 'unixepoch'),
         strftime('%Y-%m-%dT%H:%M:%fZ', MAX(s.end_ns)   / 1000000000.0, 'unixepoch'),
         COUNT(*),
         SUM(CASE WHEN s.status = 'ERROR' THEN 1 ELSE 0 END),
         strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM spans s
   WHERE s.trace_id = @t
  ON CONFLICT(trace_id) DO UPDATE SET
    root_span_id = excluded.root_span_id, loop_id = excluded.loop_id,
    loop_iteration = excluded.loop_iteration, loop_name = excluded.loop_name,
    session_id = excluded.session_id, ticket = excluded.ticket,
    started_at = excluded.started_at, ended_at = excluded.ended_at,
    span_count = excluded.span_count, error_count = excluded.error_count,
    updated_at = excluded.updated_at
`);

const storeBatch = db.transaction((batch: SpanInsert[], traceIds: string[]) => {
  for (const s of batch) insertSpan.run(s as unknown as Record<string, unknown>);
  for (const t of traceIds) rollupTrace.run({ t });
});

/**
 * Second source of loop attribution: src/lib/loopid.ts records
 * session_identity(session_id -> loop_id, iteration, loop_name, ticket, cwd)
 * at spawn time, independently of the OTel resource attributes.
 *
 * Used ONLY to fill a gap. If OTEL_RESOURCE_ATTRIBUTES ever fails to reach a
 * session (it is built per spawn, and options.env replaces the whole
 * subprocess environment), every span would otherwise land in the
 * '(unattributed)' bucket and the loops view — the headline of this feature —
 * would be empty. This makes that failure cost a column, not the page.
 *
 * Defensive by construction: the table belongs to another module, so a missing
 * table or a renamed column degrades to "no enrichment" via row()'s catch.
 */
const identityCache = new Map<string, Record<string, unknown> | null>();

function identityFor(sessionId: string): Record<string, unknown> | null {
  if (identityCache.has(sessionId)) return identityCache.get(sessionId) ?? null;
  const r = row<Record<string, unknown>>(
    `SELECT loop_id, iteration, loop_name, ticket, cwd FROM session_identity WHERE session_id = ?`,
    sessionId) ?? null;
  if (identityCache.size > 5000) identityCache.clear();
  identityCache.set(sessionId, r);
  return r;
}

/**
 * Walk an OTLP ExportTraceServiceRequest into SpanInsert rows.
 *
 * Shape: resourceSpans[].{resource.attributes[], scopeSpans[].{scope, spans[]}}
 * Every level is defensively probed: a payload from a future CLI version must
 * degrade to fewer columns, never throw.
 */
function decodeTraceRequest(payload: unknown): { spans: SpanInsert[]; skipped: number } {
  const out: SpanInsert[] = [];
  let skipped = 0;
  if (!isObj(payload)) return { spans: out, skipped: 1 };

  for (const rs of asArr(payload.resourceSpans)) {
    if (!isObj(rs)) continue;
    const resAttrs = isObj(rs.resource) ? attrsToMap(asArr(rs.resource.attributes)) : {};

    for (const ss of asArr(rs.scopeSpans)) {
      if (!isObj(ss)) continue;
      const scopeAttrs = isObj(ss.scope) ? attrsToMap(asArr(ss.scope.attributes)) : {};

      for (const sp of asArr(ss.spans)) {
        if (!isObj(sp)) { skipped++; continue; }
        if (out.length >= MAX_SPANS_PER_REQUEST) { skipped++; continue; }

        const span_id = asStr(sp.spanId);
        const trace_id = asStr(sp.traceId);
        if (!span_id || !trace_id) { skipped++; continue; }

        const spanAttrs = attrsToMap(asArr(sp.attributes));
        // Span attributes win over scope, scope over resource: the innermost
        // scope is the most specific description of this one span.
        const merged: Json = { ...resAttrs, ...scopeAttrs, ...spanAttrs };

        const start_ns = toNs(sp.startTimeUnixNano);
        const end_ns = toNs(sp.endTimeUnixNano);
        const duration_ms =
          start_ns !== null && end_ns !== null && end_ns >= start_ns
            ? Number(end_ns - start_ns) / 1e6
            : null;

        const session_id = pick(merged, K.session_id);
        let loop_id = pick(merged, K.loop_id);
        let loop_iteration = pickInt(merged, K.loop_iteration);
        let loop_name = pick(merged, K.loop_name);
        let ticket = pickInt(merged, K.ticket);
        let cwd = pick(merged, K.cwd);

        // Resource attributes did not carry loop identity — fall back to what
        // the spawn recorded for this session.
        if (!loop_id && session_id) {
          const id = identityFor(session_id);
          if (id) {
            loop_id = asStr(id.loop_id);
            loop_iteration = loop_iteration ?? (Number.isFinite(Number(id.iteration)) ? Number(id.iteration) : null);
            loop_name = loop_name ?? asStr(id.loop_name);
            ticket = ticket ?? (Number.isFinite(Number(id.ticket)) ? Number(id.ticket) : null);
            cwd = cwd ?? asStr(id.cwd);
          }
        }

        out.push({
          span_id,
          trace_id,
          parent_span_id: asStr(sp.parentSpanId) || null,
          name: (asStr(sp.name) || '(unnamed)').slice(0, 500),
          kind: normKind(sp.kind),
          start_ns,
          end_ns,
          duration_ms,
          status: normStatus(sp.status),
          service: pick(merged, K.service),
          loop_id,
          loop_iteration,
          loop_name,
          session_id,
          agent_id: pick(merged, K.agent_id),
          parent_agent_id: pick(merged, K.parent_agent_id),
          subagent_type: pick(merged, K.subagent_type),
          query_source: pick(merged, K.query_source),
          ticket,
          cwd,
          attrs_json: attrsJson(merged),
        });
      }
    }
  }
  return { spans: out, skipped };
}

// ---------------------------------------------------------------------------
// Counters — cheap, in-memory, surfaced at /api/otlp/stats
// ---------------------------------------------------------------------------

const stats = {
  started_at: new Date().toISOString(),
  traces_requests: 0,
  metrics_requests: 0,
  logs_requests: 0,
  spans_stored: 0,
  spans_skipped: 0,
  rejected: 0,
  bytes_in: 0,
  last_span_at: null as string | null,
  last_error: null as string | null,
};

export function otlpStats(): Record<string, unknown> {
  const totals = row<{ spans: number; traces: number; loops: number; oldest: string | null }>(
    `SELECT COUNT(*) spans, COUNT(DISTINCT trace_id) traces,
            COUNT(DISTINCT loop_id) loops, MIN(received_at) oldest FROM spans`,
  );
  return {
    generated_at: new Date().toISOString(),
    ...stats,
    stored: totals ?? { spans: 0, traces: 0, loops: 0, oldest: null },
    limits: {
      max_body_bytes: MAX_BODY_BYTES,
      max_spans_per_request: MAX_SPANS_PER_REQUEST,
      retention_days: RETENTION_DAYS,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** True when the peer is on this machine. The ingest route is exempt from the
 *  dashboard's Basic auth (a Claude Code child process cannot carry
 *  credentials), so this is what keeps a non-local bind from exposing an
 *  unauthenticated write surface. */
export function isLoopbackPeer(req: http.IncomingMessage): boolean {
  const a = req.socket?.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
}

class OtlpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Collect the body with a hard cap. Over the cap the stream is drained rather
 *  than destroyed, so the exporter sees a clean 413 instead of a socket reset
 *  (which it would retry forever). */
function collect(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => (over
      ? reject(new OtlpError(`body exceeds ${MAX_BODY_BYTES} bytes`, 413))
      : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

const unzip = (buf: Buffer, fn: typeof zlib.gunzip): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    fn(buf, { maxOutputLength: MAX_INFLATED_BYTES }, (e, out) => (e ? reject(e) : resolve(out))));

async function decompress(buf: Buffer, enc: string): Promise<Buffer> {
  const e = enc.trim().toLowerCase();
  try {
    if (!e || e === 'identity') return buf;
    if (e === 'gzip' || e === 'x-gzip') return await unzip(buf, zlib.gunzip);
    if (e === 'deflate') return await unzip(buf, zlib.inflate);
    if (e === 'br') {
      return await new Promise<Buffer>((resolve, reject) =>
        zlib.brotliDecompress(buf, { maxOutputLength: MAX_INFLATED_BYTES }, (err, out) =>
          (err ? reject(err) : resolve(out))));
    }
  } catch (err) {
    throw new OtlpError(`cannot decode content-encoding: ${e}`, 400);
  }
  throw new OtlpError(`unsupported content-encoding: ${e.slice(0, 40)}`, 415);
}

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Handle one POST under /otlp/. Signals only through the HTTP status:
 *   200 accepted (OTLP partialSuccess envelope)
 *   400 malformed body      413 too large      415 wrong encoding/protocol
 * Never throws to the caller — the dashboard must not die because a span
 * payload was odd.
 */
export async function handleOtlp(
  req: http.IncomingMessage, res: http.ServerResponse, url: string,
): Promise<void> {
  const signal = url.replace(/^\/otlp\/v1\//, '');
  try {
    // Metrics and logs are accepted and dropped: the exporters are switched on
    // by the same env block, and a 404 makes them log errors and retry against
    // us forever. Counting them is enough to prove emission is alive.
    if (signal === 'metrics' || signal === 'logs') {
      if (signal === 'metrics') stats.metrics_requests++; else stats.logs_requests++;
      req.resume(); // drain, do not parse
      return reply(res, 200, { partialSuccess: {} });
    }
    if (signal !== 'traces') throw new OtlpError('unknown OTLP signal', 404);

    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    if (ctype.includes('protobuf') || ctype.includes('x-protobuf')) {
      throw new OtlpError('this receiver speaks OTLP/JSON only — set OTEL_EXPORTER_OTLP_PROTOCOL=http/json', 415);
    }

    const raw = await collect(req);
    stats.bytes_in += raw.length;
    const body = await decompress(raw, String(req.headers['content-encoding'] || ''));

    let payload: unknown;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      throw new OtlpError('body is not valid JSON', 400);
    }

    const { spans, skipped } = decodeTraceRequest(payload);
    stats.traces_requests++;
    stats.spans_skipped += skipped;

    if (spans.length) {
      const traceIds = [...new Set(spans.map((s) => s.trace_id))];
      storeBatch(spans, traceIds);
      stats.spans_stored += spans.length;
      stats.last_span_at = new Date().toISOString();
    }

    // OTLP asks a partially-successful receiver to say how many it dropped.
    reply(res, 200, skipped
      ? { partialSuccess: { rejectedSpans: skipped, errorMessage: 'spans missing ids or over the per-request cap' } }
      : { partialSuccess: {} });
  } catch (err) {
    stats.rejected++;
    const status = err instanceof OtlpError ? err.status : 400;
    const msg = String((err as Error)?.message || err).slice(0, 300);
    stats.last_error = `${new Date().toISOString()} ${status} ${msg}`;
    if (!res.headersSent) reply(res, status, { error: msg });
    else res.end();
  }
}

// ---------------------------------------------------------------------------
// Transcript resolution
// ---------------------------------------------------------------------------
//
// A path is only ever RECORDED, never derived. Slugifying cwd is wrong here:
// workers run in git worktrees (~/Documents/one-loop/worktrees/ticket-8608),
// so the ~/.claude/projects/ directory name differs per worker and guessing it
// silently produces a path that does not exist.

interface TranscriptRef {
  session_id: string;
  path: string | null;
  source: 'archive_event' | 'archive_scan' | 'session_end' | null;
  exists: boolean;
  api: string;
  session: Record<string, unknown> | null;
}

/** The roots a transcript may legitimately live under — the same two
 *  dashboard/forensics.ts enforces before it will read a file. Keeping them in
 *  step matters: a path this API reports must be one /api/session/<id>/
 *  transcript will actually open, or the UI links to a dead end. */
function insideAllowedRoot(p: string, archiveOnly = false): boolean {
  const abs = path.resolve(p);
  const roots = archiveOnly
    ? [path.join(ROOT, 'state', 'transcripts')]
    : [path.join(ROOT, 'state', 'transcripts'), path.join(os.homedir(), '.claude', 'projects')];
  return roots.some((r) => abs === r || abs.startsWith(r + path.sep));
}

function jsonField(detail: string | null | undefined, key: string): string | null {
  if (!detail) return null;
  try {
    const o: unknown = JSON.parse(detail);
    return isObj(o) ? asStr(o[key]) : null;
  } catch {
    return null;
  }
}

/** Filename convention written by the archive hook:
 *  state/transcripts/<date>/<loop>-<ticket|na>-<session_id>.jsonl */
function scanArchive(sessionId: string): string | null {
  const base = path.join(ROOT, 'state', 'transcripts');
  const suffix = `-${sessionId}.jsonl`;
  let days: fs.Dirent[];
  try { days = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
  // Newest day directory first — the session we are asked about is usually recent.
  for (const d of days.sort((a, b) => b.name.localeCompare(a.name)).slice(0, 400)) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) if (n.endsWith(suffix)) return path.join(dir, n);
  }
  return null;
}

const transcriptCache = new Map<string, { at: number; ref: TranscriptRef }>();
const TRANSCRIPT_TTL_MS = 30_000;

/**
 * Where is this session's transcript? Three recorded sources, in order of how
 * durable they are. The archived copy wins: it is immutable and survives Claude
 * Code pruning the live file.
 */
export function resolveTranscript(sessionId: string): TranscriptRef {
  const hit = transcriptCache.get(sessionId);
  if (hit && Date.now() - hit.at < TRANSCRIPT_TTL_MS) return hit.ref;

  const ref: TranscriptRef = {
    session_id: sessionId,
    path: null,
    source: null,
    exists: false,
    // The dashboard already serves a bounded, readable rendering of a
    // transcript at this route (dashboard/forensics.ts). Link there, not to
    // the raw file.
    api: `/api/session/${encodeURIComponent(sessionId)}/transcript`,
    session: null,
  };

  // 1. The archive hook recorded the exact destination it wrote.
  const arch = row<{ detail: string | null }>(
    `SELECT detail FROM events WHERE session_id = ? AND event = 'transcript_archived'
      ORDER BY id DESC LIMIT 1`, sessionId);
  const archPath = jsonField(arch?.detail, 'transcript');
  if (archPath && insideAllowedRoot(archPath, true) && fs.existsSync(archPath)) {
    ref.path = archPath; ref.source = 'archive_event'; ref.exists = true;
  }

  // 2. Find the archived copy by its filename suffix.
  if (!ref.path) {
    const scanned = scanArchive(sessionId);
    if (scanned) { ref.path = scanned; ref.source = 'archive_scan'; ref.exists = true; }
  }

  // 3. The live path the SessionEnd hook recorded. Reported even when the file
  //    is gone (Claude Code prunes ~/.claude/projects/), so the UI can say
  //    "there was one here" rather than "there never was one".
  if (!ref.path) {
    for (const e of rows<{ detail: string | null }>(
      `SELECT detail FROM events WHERE session_id = ? AND event = 'session_end'
        ORDER BY id DESC LIMIT 4`, sessionId)) {
      const p = jsonField(e.detail, 'transcript_path');
      if (!p || !insideAllowedRoot(p)) continue;
      ref.path = p; ref.source = 'session_end'; ref.exists = fs.existsSync(p);
      if (ref.exists) break;
    }
  }

  ref.session = row<Record<string, unknown>>(
    `SELECT loop, agent, kind, ticket, model, started_at, ended_at, subtype, turns
       FROM sessions WHERE session_id = ?`, sessionId) ?? null;

  transcriptCache.set(sessionId, { at: Date.now(), ref });
  if (transcriptCache.size > 2000) transcriptCache.clear();
  return ref;
}

// ---------------------------------------------------------------------------
// Read APIs
// ---------------------------------------------------------------------------

const UNATTRIBUTED = '(unattributed)';

/**
 * GET /api/loops — every LOOP_ID the receiver has ever seen.
 *
 * Spans that arrived without a loop_id are bucketed as '(unattributed)' rather
 * than hidden: an empty bucket means the OTEL_RESOURCE_ATTRIBUTES wiring in
 * src/config.ts is working, and a full one is the first thing to check if it
 * is not.
 */
export function loopsSummary(): Record<string, unknown> {
  const now = Date.now();
  const list = rows<{
    loop_id: string; loop_name: string | null; latest_iteration: number | null;
    iterations: number; traces: number; spans: number; errors: number;
    sessions: number; first_activity: string; last_activity: string;
    total_ms: number | null; tickets: string | null;
  }>(`
    SELECT COALESCE(loop_id, '${UNATTRIBUTED}') AS loop_id,
           MIN(loop_name)                       AS loop_name,
           MAX(loop_iteration)                  AS latest_iteration,
           COUNT(DISTINCT loop_iteration)       AS iterations,
           COUNT(DISTINCT trace_id)             AS traces,
           COUNT(*)                             AS spans,
           SUM(CASE WHEN status = 'ERROR' THEN 1 ELSE 0 END) AS errors,
           COUNT(DISTINCT session_id)           AS sessions,
           MIN(received_at)                     AS first_activity,
           MAX(received_at)                     AS last_activity,
           SUM(duration_ms)                     AS total_ms,
           GROUP_CONCAT(DISTINCT ticket)        AS tickets
      FROM spans
     GROUP BY COALESCE(loop_id, '${UNATTRIBUTED}')
     ORDER BY last_activity DESC`);

  const latestTrace = db.prepare(
    `SELECT trace_id FROM traces WHERE COALESCE(loop_id, '${UNATTRIBUTED}') = ?
      ORDER BY started_at DESC LIMIT 1`);

  const loops = list.map((l) => {
    const age = now - parseTs(l.last_activity);
    const status = !Number.isFinite(age) ? 'unknown' : age <= LIVE_MS ? 'live' : age <= IDLE_MS ? 'idle' : 'dead';
    let latest_trace_id: string | null = null;
    try {
      latest_trace_id = (latestTrace.get(l.loop_id) as { trace_id: string } | undefined)?.trace_id ?? null;
    } catch { /* schema drift must blank a field, not fail the route */ }
    return {
      loop_id: l.loop_id,
      loop_name: l.loop_name,
      latest_iteration: l.latest_iteration,
      iterations: l.iterations,
      traces: l.traces,
      spans: l.spans,
      errors: l.errors ?? 0,
      sessions: l.sessions,
      tickets: (l.tickets || '').split(',').filter(Boolean),
      total_span_ms: Math.round(l.total_ms ?? 0),
      first_activity: l.first_activity,
      last_activity: l.last_activity,
      idle_ms: Number.isFinite(age) ? Math.max(0, Math.round(age)) : null,
      status,
      latest_trace_id,
      attributed: l.loop_id !== UNATTRIBUTED,
    };
  });

  // ---- merge in the loops the SCHEDULER knows about -----------------------
  // Spans alone are the wrong source of truth for "which loops exist". A loop
  // that is running perfectly but whose telemetry is misconfigured, disabled,
  // or blocked would simply VANISH from this view — the operator sees an empty
  // screen and concludes nothing is running, which is the same silent-failure
  // mode the tracing was added to catch, just relocated.
  //
  // So: heartbeats + sessions decide the roster and liveness (SQLite, written
  // by the supervisor itself, no telemetry dependency); spans only ENRICH a row
  // with its trace tree. A loop with no spans shows as running-but-untraced,
  // and `traced:false` tells you the telemetry is what is broken, not the loop.
  const byName = new Map(loops.filter((l) => l.loop_name).map((l) => [l.loop_name as string, l]));
  const beats = rows<{ loop: string; last_run: string | null; last_ok: string | null; last_error: string | null }>(
    'SELECT loop, last_run, last_ok, last_error FROM heartbeats');
  const liveSessions = rows<{ loop: string; n: number }>(
    'SELECT loop, COUNT(*) n FROM sessions WHERE ended_at IS NULL GROUP BY loop');
  const liveByLoop = new Map(liveSessions.map((s) => [s.loop, s.n]));

  for (const b of beats) {
    const beatAge = b.last_run ? now - parseTs(b.last_run) : Infinity;
    const running = (liveByLoop.get(b.loop) ?? 0) > 0;
    // A running session beats any age calculation: the loop is demonstrably up.
    const beatStatus = running ? 'live'
      : !Number.isFinite(beatAge) ? 'unknown'
        : beatAge <= LIVE_MS ? 'live' : beatAge <= IDLE_MS ? 'idle' : 'dead';

    const existing = byName.get(b.loop);
    if (existing) {
      // Scheduler truth wins for liveness; span data stays as enrichment.
      existing.status = beatStatus;
      (existing as Record<string, unknown>).running_sessions = running ? liveByLoop.get(b.loop) : 0;
      (existing as Record<string, unknown>).last_run = b.last_run;
      (existing as Record<string, unknown>).last_error = b.last_error;
      (existing as Record<string, unknown>).traced = true;
      continue;
    }
    // Known to the scheduler, invisible to telemetry — the case that used to
    // disappear entirely.
    loops.push({
      loop_id: `oneloop.${b.loop}`, loop_name: b.loop,
      latest_iteration: null, iterations: 0, traces: 0, spans: 0, errors: 0,
      sessions: liveByLoop.get(b.loop) ?? 0, tickets: [], total_span_ms: 0,
      first_activity: b.last_run ?? '', last_activity: b.last_run ?? '',
      idle_ms: Number.isFinite(beatAge) ? Math.max(0, Math.round(beatAge)) : null,
      status: beatStatus, latest_trace_id: null, attributed: true,
      running_sessions: running ? liveByLoop.get(b.loop) : 0,
      last_run: b.last_run, last_error: b.last_error,
      traced: false,
    } as unknown as (typeof loops)[number]);
  }
  for (const l of loops) {
    const r = l as Record<string, unknown>;
    if (r.traced === undefined) r.traced = l.spans > 0;
  }
  loops.sort((a, b) => {
    const rank = (s: string) => (s === 'live' ? 0 : s === 'idle' ? 1 : s === 'unknown' ? 2 : 3);
    return rank(a.status) - rank(b.status) || (b.spans - a.spans);
  });

  return {
    generated_at: new Date().toISOString(),
    thresholds_ms: { live: LIVE_MS, idle: IDLE_MS },
    retention_days: RETENTION_DAYS,
    // True when the roster came only from spans — i.e. telemetry is the sole
    // source and an outage would blind this view.
    telemetry_only: beats.length === 0,
    untraced_loops: loops.filter((l) => (l as Record<string, unknown>).traced === false).length,
    loops,
    totals: {
      // Loop counts exclude the '(unattributed)' bucket — it is a wiring
      // diagnostic, not a loop. Span/trace/error counts are grand totals.
      loops: loops.filter((l) => l.attributed).length,
      live: loops.filter((l) => l.attributed && l.status === 'live').length,
      spans: loops.reduce((a, l) => a + l.spans, 0),
      traces: loops.reduce((a, l) => a + l.traces, 0),
      errors: loops.reduce((a, l) => a + l.errors, 0),
    },
  };
}

/** GET /api/traces?loop_id=&limit= — newest first. */
export function recentTraces(opts: { loop_id?: string | null; limit?: number } = {}): Record<string, unknown> {
  const limit = Math.min(500, Math.max(1, Number(opts.limit) || 50));
  const loopId = opts.loop_id || null;
  const where = loopId
    ? (loopId === UNATTRIBUTED ? 'WHERE t.loop_id IS NULL' : 'WHERE t.loop_id = ?')
    : '';
  const args: unknown[] = loopId && loopId !== UNATTRIBUTED ? [loopId] : [];

  const list = rows<Record<string, unknown>>(`
    SELECT t.trace_id, t.root_span_id, t.loop_id, t.loop_iteration, t.loop_name, t.session_id,
           t.ticket, t.started_at, t.ended_at, t.span_count, t.error_count,
           r.name AS root_name, r.duration_ms AS root_duration_ms, r.status AS root_status
      FROM traces t
      LEFT JOIN spans r ON r.span_id = t.root_span_id
      ${where}
     ORDER BY t.started_at DESC
     LIMIT ?`, ...args, limit);

  return {
    generated_at: new Date().toISOString(),
    loop_id: loopId,
    limit,
    traces: list.map((t) => ({
      ...t,
      loop_id: t.loop_id ?? UNATTRIBUTED,
      // Wall-clock of the whole trace, which is not the root span's duration
      // when the root arrives before its children finish.
      wall_ms: (() => {
        const a = parseTs(t.started_at as string);
        const b = parseTs(t.ended_at as string);
        return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.round(b - a)) : null;
      })(),
    })),
  };
}

interface SpanRow {
  span_id: string; trace_id: string; parent_span_id: string | null; name: string;
  kind: string | null; start_ns: number | null; end_ns: number | null; duration_ms: number | null;
  status: string | null; service: string | null; loop_id: string | null;
  loop_iteration: number | null; loop_name: string | null; session_id: string | null;
  agent_id: string | null; parent_agent_id: string | null; subagent_type: string | null;
  query_source: string | null; ticket: number | null; cwd: string | null;
  attrs_json: string | null; received_at: string;
}

/**
 * GET /api/trace/<trace_id> — the whole span tree, ALREADY NESTED.
 *
 * The browser gets children[] arrays, not a flat list plus a homework
 * assignment. Roots are spans whose parent is not in this trace (a genuine
 * root, or a parent that was dropped/pruned) — that also guarantees every span
 * is reachable, so nothing silently disappears from the view. A visited set
 * makes a malformed parent cycle impossible to hang on.
 */
export function traceTree(traceId: string): Record<string, unknown> {
  const flat = rows<SpanRow>(
    `SELECT span_id, trace_id, parent_span_id, name, kind, start_ns, end_ns, duration_ms, status,
            service, loop_id, loop_iteration, loop_name, session_id, agent_id, parent_agent_id,
            subagent_type, query_source, ticket, cwd, attrs_json, received_at
       FROM spans WHERE trace_id = ? ORDER BY start_ns LIMIT ?`, traceId, MAX_TREE_SPANS);

  if (!flat.length) {
    return { generated_at: new Date().toISOString(), trace_id: traceId, found: false, roots: [] };
  }

  // One transcript lookup per distinct session, shared by every node in it.
  const transcripts = new Map<string, TranscriptRef>();
  for (const s of flat) {
    if (s.session_id && !transcripts.has(s.session_id)) {
      transcripts.set(s.session_id, resolveTranscript(s.session_id));
    }
  }

  interface Node extends Record<string, unknown> { span_id: string; children: Node[] }

  const byId = new Map<string, Node>();
  for (const s of flat) {
    let attrs: unknown = null;
    try { attrs = s.attrs_json ? JSON.parse(s.attrs_json) : null; } catch { attrs = null; }
    byId.set(s.span_id, {
      span_id: s.span_id,
      parent_span_id: s.parent_span_id || null,
      name: s.name,
      kind: s.kind,
      status: s.status,
      start_ns: s.start_ns,
      end_ns: s.end_ns,
      start_iso: isoFromNs(s.start_ns),
      end_iso: isoFromNs(s.end_ns),
      duration_ms: s.duration_ms,
      service: s.service,
      loop_id: s.loop_id ?? UNATTRIBUTED,
      loop_iteration: s.loop_iteration,
      loop_name: s.loop_name,
      session_id: s.session_id,
      agent_id: s.agent_id,
      parent_agent_id: s.parent_agent_id,
      subagent_type: s.subagent_type,
      query_source: s.query_source,
      ticket: s.ticket,
      cwd: s.cwd,
      attrs,
      transcript: s.session_id ? transcripts.get(s.session_id) ?? null : null,
      received_at: s.received_at,
      depth: 0,
      children: [],
    });
  }

  const roots: Node[] = [];
  for (const s of flat) {
    const node = byId.get(s.span_id) as Node;
    const parent = s.parent_span_id ? byId.get(s.parent_span_id) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }

  // Depth + child ordering, iteratively; a cycle among parents can only be
  // reached once, so a corrupt payload cannot spin here.
  const seen = new Set<string>();
  const stack: Node[] = roots.map((r) => { r.depth = 0; return r; });
  let maxDepth = 0;
  while (stack.length) {
    const n = stack.pop() as Node;
    // A span reachable twice can only be a corrupt parent pointer (a cycle, or
    // a span claimed by two parents). Cut the second copy loose rather than
    // recursing into it.
    if (seen.has(n.span_id)) { n.children = []; continue; }
    seen.add(n.span_id);
    n.children.sort((a, b) => Number(a.start_ns ?? 0) - Number(b.start_ns ?? 0));
    const d = (n.depth as number) + 1;
    for (const c of n.children) { c.depth = d; stack.push(c); }
    if ((n.depth as number) > maxDepth) maxDepth = n.depth as number;
  }

  // Spans whose parent pointer forms a cycle are unreachable from any root.
  // Surface them at top level instead of dropping them silently.
  const orphans = flat.filter((s) => !seen.has(s.span_id)).map((s) => byId.get(s.span_id) as Node);
  for (const o of orphans) { o.depth = 0; o.children = []; roots.push(o); }

  const meta = row<Record<string, unknown>>(
    `SELECT trace_id, root_span_id, loop_id, loop_iteration, loop_name, session_id, ticket,
            started_at, ended_at, span_count, error_count FROM traces WHERE trace_id = ?`, traceId);

  return {
    generated_at: new Date().toISOString(),
    trace_id: traceId,
    found: true,
    truncated: flat.length >= MAX_TREE_SPANS,
    trace: meta ?? null,
    span_count: flat.length,
    error_count: flat.filter((s) => s.status === 'ERROR').length,
    max_depth: maxDepth,                 // deepest node's depth; a lone root is 0
    detached: orphans.length,            // spans rescued from a parent cycle
    sessions: [...transcripts.values()],
    roots,
  };
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * Delete spans older than the retention window, then any trace row left with no
 * spans. Self-scheduled below rather than started from server.ts, so importing
 * this module is all the wiring the receiver needs.
 */
export function pruneSpans(days: number = RETENTION_DAYS): { spans: number; traces: number } {
  try {
    const cut = `-${Math.max(1, Math.trunc(days))} days`;
    const s = db.prepare(
      `DELETE FROM spans WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ','now',?)`).run(cut);
    const t = db.prepare(
      `DELETE FROM traces WHERE trace_id NOT IN (SELECT trace_id FROM spans)`).run();
    return { spans: s.changes, traces: t.changes };
  } catch {
    return { spans: 0, traces: 0 };
  }
}

if (String(process.env.ONELOOP_SPAN_PRUNE || '').toLowerCase() !== 'off') {
  // unref'd: retention must never be the reason the process stays alive.
  const tick = () => {
    const n = pruneSpans();
    if (n.spans) console.log(`[otlp] pruned ${n.spans} span(s), ${n.traces} trace(s) older than ${RETENTION_DAYS}d`);
  };
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 6 * 60 * 60_000).unref();
}
