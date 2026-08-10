#!/usr/bin/env node
'use strict';
/**
 * DRY RUN: let the loops run for real locally while nothing escapes to GitLab.
 *
 * Enable:   touch  ~/Documents/one-loop/state/DRY_RUN
 * Disable:  rm     ~/Documents/one-loop/state/DRY_RUN
 *
 * A touch file rather than an env var, so it can be flipped mid-flight without
 * restarting the supervisor -- same mechanism as state/PAUSE.
 *
 * This is deliberately NARROWER than the PAUSE freeze. PAUSE stops everything;
 * DRY_RUN stops only what is externally visible, so a first run still exercises
 * the real path: an agent researches, edits files in its worktree, runs tests
 * and commits locally. What it cannot do is mutate a ticket, open an MR, or
 * push a branch -- so you can read the worktree and the Slack feed afterwards
 * and judge the work before any of it lands.
 *
 * Denied:
 *   - every mutating GitLab MCP call (create/update/delete/merge/push/...)
 *   - Bash that pushes or mutates the forge: git push, glab, gh pr/mr,
 *     and curl/wget against the GitLab host
 * Allowed:
 *   - all reads, Write/Edit inside the agent's own worktree (write-scope.js
 *     still applies), local git add/commit, test runs, everything else
 *
 * The deny reason tells the agent what to do instead -- report the intended
 * action -- so a dry run produces a readable plan rather than a wall of
 * refusals the model then tries to work around.
 */
const path = require('node:path');
const fs = require('node:fs');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

// C.STATE is the resolved state/ dir (same one C.PAUSE lives in).
const FLAG = path.join(C.STATE, 'DRY_RUN');

// Bash command patterns that reach the outside world.
const FORGE_BASH = [
  /\bgit\s+push\b/,
  /\bgit\s+.*\bpush\b/,
  /\bglab\b/,
  /\bgh\s+(pr|mr|issue|release)\b/,
  /\b(curl|wget|http)\b[^|;]*gitlab/i,
];

const DENY_MSG =
  'DRY RUN is active (state/DRY_RUN present). This run is a rehearsal: nothing ' +
  'may reach GitLab -- no ticket or label changes, no merge requests, no pushes. ' +
  'Do NOT try another route to the same effect. Instead, do the local work ' +
  '(read, plan, edit your worktree, run tests, commit locally) and then STATE ' +
  'PLAINLY in your final message what you would have done: which ticket, which ' +
  'label change, which branch and MR target, and a one-line summary of the diff. ' +
  'That report is the deliverable for this run.';

try {
  if (fs.existsSync(FLAG)) {
    const data = C.readInput();
    const tool = String(data.tool_name || '');
    const input = data.tool_input || {};

    if (C.isSideEffect(tool) && tool.startsWith('mcp__gitlab__')) {
      C.deny(DENY_MSG, { tool, dry_run: true });
    }
    if (tool === 'Bash') {
      const cmd = String(input.command || '');
      if (FORGE_BASH.some((re) => re.test(cmd))) {
        C.deny(DENY_MSG, { tool, dry_run: true, command: cmd.slice(0, 200) });
      }
    }
  }
} catch (err) {
  C.logFailure('dryrun-guard', err);   // fail-open, logged
}

C.allow();
