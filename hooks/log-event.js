#!/usr/bin/env node
'use strict';
/**
 * Generic event logger -- the monitor's data source. Registered (unmatched)
 * on PreToolUse / PostToolUse / SessionStart / SessionEnd / Stop.
 *
 * Hook payload arrives as JSON on stdin. Append one row to the SQLite events
 * table (state/oneloop.db), always exit 0 -- a broken monitor must never
 * block an agent. Role-gated like every One Loop hook. Dependency-free:
 * writes via the sqlite3 CLI with a JSONL fallback (see _common.js).
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

try {
  const h = C.readInput();
  const MAP = {
    SessionStart: 'session_start',
    PreToolUse: 'pre_tool',
    PostToolUse: 'post_tool',
    Stop: 'stop',
    SubagentStop: 'subagent_stop',
    PreCompact: 'pre_compact',
    SessionEnd: 'session_end',
  };
  // tool_name / tool_input exist ONLY on tool events (PreToolUse/PostToolUse
  // and friends); SessionStart/SessionEnd/Stop payloads do not carry them.
  const detail = h.hook_event_name === 'SessionStart' || h.hook_event_name === 'SessionEnd'
    ? { transcript_path: h.transcript_path, cwd: h.cwd, reason: h.reason }   // postmortem link
    : (h.tool_input !== undefined ? h.tool_input : null);
  C.feed(MAP[h.hook_event_name] || h.hook_event_name || 'unknown', detail, {
    tool: h.tool_name || null,
    sessionId: h.session_id || null,
  });
} catch (err) {
  C.logFailure('log-event', err);   // swallow -- monitoring must never break a session
}
process.exit(0);
