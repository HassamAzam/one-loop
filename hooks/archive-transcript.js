#!/usr/bin/env node
'use strict';
/**
 * SessionEnd: archive the transcript for the monitor. Runs under the shutdown
 * timeout budget -- keep it to a single copy + one feed row.
 *
 * Destination: state/transcripts/<YYYY-MM-DD>/<role>-<ticket|na>-<session>.jsonl
 */
const fs = require('node:fs');
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const data = C.readInput();
const src = data.transcript_path || '';

try {
  if (src && fs.existsSync(src)) {
    const day = new Date().toISOString().slice(0, 10);
    const dstDir = path.join(C.STATE, 'transcripts', day);
    fs.mkdirSync(dstDir, { recursive: true });
    const name = `${C.role()}-${process.env.ONELOOP_TICKET_IID || 'na'}-` +
      `${data.session_id || 's'}.jsonl`;
    const dst = path.join(dstDir, name);
    fs.copyFileSync(src, dst);
    C.feed('transcript_archived',
      { reason: data.reason || '', transcript: dst },
      { sessionId: data.session_id || null });
  }
} catch (err) {
  C.logFailure('archive-transcript', err);
  C.feed('transcript_archive_failed', { reason: data.reason || '' },
    { sessionId: data.session_id || null });
}
process.exit(0);
