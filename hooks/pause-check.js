#!/usr/bin/env node
'use strict';
/**
 * Shared PreToolUse freeze: while state/PAUSE exists, deny ALL side-effectful
 * tool calls (git/GitLab writes, Bash, file edits) in every One Loop session.
 *
 * Registered with no matcher so it fires on every PreToolUse; read-only tools
 * (Read, Grep, mcp__gitlab__get_* / list_*) pass through so a paused agent
 * can still finish reading and end its turn cleanly. The individual guards
 * also call pauseCheck() themselves -- this hook is the belt for tools no
 * specific guard matches.
 *
 * It is ALSO the fleet-wide network gate. While state/PAUSE-NETWORK is live,
 * networkCheck() denies every mcp__gitlab__* call -- reads included, since a
 * read into a partition just burns the session's timeout -- and tells the agent
 * to stop rather than retry. label-guard.js calls it too, for the write path it
 * owns; here it covers every session and every GitLab tool, which is why this
 * catch-all hook is the right home for it.
 *
 * A human pauses with:  touch  ~/Documents/one-loop/state/PAUSE
 * and resumes with:     rm     ~/Documents/one-loop/state/PAUSE
 * state/PAUSE-NETWORK is machine-written and clears itself on recovery.
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

try {
  const data = C.readInput();
  const tool = data.tool_name || '';
  C.pauseCheck(tool);                   // denies + exits if paused and side-effectful
  C.networkCheck(tool);                 // denies + exits if GitLab is partitioned
} catch (err) {
  C.logFailure('pause-check', err);     // fail-open, logged
}
C.allow();
