#!/usr/bin/env node
'use strict';
/**
 * SubagentStop: capture sub-agent results for the monitor.
 *
 * Appends the sub-agent's final message to state/subagents/<day>.jsonl and
 * writes a subagent_stop event row (400-char preview) for the dashboard.
 */
const fs = require('node:fs');
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

try {
  const data = C.readInput();
  const msg = String(data.last_assistant_message || '');
  const day = new Date().toISOString().slice(0, 10);
  const outDir = path.join(C.STATE, 'subagents');
  fs.mkdirSync(outDir, { recursive: true });
  fs.appendFileSync(path.join(outDir, `${day}.jsonl`),
    JSON.stringify({
      ts: new Date().toISOString(),
      session_id: data.session_id || '',
      agent_type: data.agent_type || '',
      result: msg,
    }) + '\n');
  C.feed('subagent_stop',
    { agent_type: data.agent_type || '', result_preview: msg.slice(0, 400) },
    { sessionId: data.session_id || null });
} catch (err) {
  C.logFailure('subagent-capture', err);   // fail-open, logged
}
process.exit(0);
