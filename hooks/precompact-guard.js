#!/usr/bin/env node
'use strict';
/**
 * PreCompact: block compaction in trigger loops; archive the full transcript
 * first in worker loops.
 *
 * Rationale (verified constraint): the PreCompact hook can BLOCK compaction
 * but cannot inject compaction instructions -- the retention rule lives in
 * each loop's system-prompt append. Policy here:
 *   - ONELOOP_KIND=trigger  -> block outright (a 12-15-turn poll that hits
 *     auto-compact is malfunctioning; end the iteration, restart fresh).
 *   - worker/monitor        -> allow, but archive the pre-compaction
 *     transcript to state/transcripts/precompact/<day>/ first.
 */
const fs = require('node:fs');
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const data = C.readInput();
const kind = process.env.ONELOOP_KIND || 'worker';
const trigger = data.trigger || 'auto';

if (kind === 'trigger') {
  C.feed('compact_blocked', { trigger });
  C.emit({
    decision: 'block',
    reason: 'Trigger loops must never grow enough to need compaction. ' +
      'Finish the current dispatch and end the iteration; the next ' +
      'tick starts with a fresh session.',
  });
  process.exit(0);
}

// worker: archive full transcript before it is summarized away
const src = data.transcript_path || '';
if (src && fs.existsSync(src)) {
  const day = new Date().toISOString().slice(0, 10);
  const dstDir = path.join(C.STATE, 'transcripts', 'precompact', day);
  const dst = path.join(dstDir,
    `${C.role()}-${process.env.ONELOOP_TICKET_IID || 'na'}-${data.session_id || 's'}.jsonl`);
  try {
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(src, dst);
    C.feed('compact_archived', { trigger, archive: dst });
  } catch (err) {
    C.logFailure('precompact-guard', err);
    C.feed('compact_archive_failed', { trigger });
  }
}
process.exit(0);
