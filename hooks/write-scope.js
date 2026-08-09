#!/usr/bin/env node
'use strict';
/**
 * PreToolUse guard: per-role filesystem write scopes.
 *
 * Intercepts: Write, Edit, NotebookEdit, mcp__gitlab__create_or_update_file,
 * mcp__gitlab__push_files.
 *
 * Policy:
 *   - codereview (alias: review) -- no Write/Edit/NotebookEdit at all
 *     (comments go through GitLab MCP note tools);
 *   - qa -- read-only on the repo, writes only under state/qa/;
 *   - pm / designer / automation / orchestrator -- only their own
 *     state/<role>/ (designer additionally artifacts/design/);
 *   - devloop (alias: dev) -- only its assigned worktree (ONELOOP_WORKTREE)
 *     plus state/devloop/;
 *   - EVERYONE, including devloop -- hard-denied from the guardrail/runtime
 *     layer itself (hooks/, config/, src/, slack/, monitor/, dashboard/,
 *     scripts/, skills/, ~/.claude/) -- an agent must never be able to edit
 *     the hooks or settings that constrain it.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const HOME = os.homedir();
const STATE = C.STATE;
// Absolute deny -- the guardrail/runtime layer itself, for every role incl. devloop.
const PROTECTED_PREFIXES = [
  path.join(C.ONELOOP, 'hooks'), path.join(C.ONELOOP, 'config'),
  path.join(C.ONELOOP, 'src'), path.join(C.ONELOOP, 'slack'),
  path.join(C.ONELOOP, 'monitor'), path.join(C.ONELOOP, 'dashboard'),
  path.join(C.ONELOOP, 'scripts'), path.join(C.ONELOOP, 'skills'),
  path.join(C.ONELOOP, '.claude'),
  path.join(HOME, '.claude'),           // settings.json, user hooks
];
const ERP_REPO = path.join(HOME, 'Documents', 'erp');
const WT_ROOT = path.join(HOME, 'Documents', 'one-loop-worktrees');

function scopesFor(r) {
  const worktree = process.env.ONELOOP_WORKTREE || '';
  const table = {
    pm:           [path.join(STATE, 'pm')],
    designer:     [path.join(STATE, 'designer'),
                   path.join(C.ONELOOP, 'artifacts', 'design')],
    devloop:      (worktree ? [worktree] : []).concat([path.join(STATE, 'devloop')]),
    codereview:   [],                                // no writes, period
    qa:           [path.join(STATE, 'qa')],          // repo is read-only for QA
    automation:   [path.join(STATE, 'automation')],
    orchestrator: [path.join(STATE, 'orchestrator')],
  };
  return table[r] || [];
}

/**
 * realpath that tolerates not-yet-existing files (resolves the deepest
 * existing ancestor, then re-joins the rest) -- defeats ../ and symlink
 * escapes for both existing and new paths.
 */
function resolveReal(p) {
  const abs = path.resolve(p);
  let head = abs;
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch (_) {
      const parent = path.dirname(head);
      if (parent === head) return abs;   // hit filesystem root
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

function under(target, prefix) {
  const real = resolveReal(prefix);
  return target === real || target.startsWith(real + path.sep);
}

const data = C.readInput();
const tool = data.tool_name || '';
const ti = data.tool_input || {};
const r = C.canonicalRole(C.role());
C.pauseCheck(tool);

// GitLab-side writes ride on git-guard's branch rules; here we only gate role.
if (tool.startsWith('mcp__gitlab__')) {
  if (r !== 'devloop') {
    C.deny(`Role '${r}' may not write repository files via the GitLab API. ` +
      'Reviewers comment via MR note tools; QA is read-only.', { tool });
  }
  C.allow();
}

const raw = ti.file_path || ti.notebook_path || '';
if (!raw) C.allow();
const target = resolveReal(raw);

for (const prot of PROTECTED_PREFIXES) {
  if (under(target, prot)) {
    C.deny(`'${target}' is inside the One Loop guardrail/runtime area (${prot}); ` +
      'agents may never modify hooks, settings, config, or runner code.',
      { tool, path: target });
  }
}

if (r === 'codereview') {
  C.deny('The codereview loop is write-denied entirely. Post findings as MR ' +
    'comments via mcp__gitlab__create_merge_request_note / draft notes.',
    { tool, path: target });
}

if (r === 'qa' && (under(target, ERP_REPO) || under(target, WT_ROOT))) {
  C.deny('The QA loop is read-only on the repo. Write test cases and run ' +
    `reports under ${path.join(STATE, 'qa')}/ instead.`, { tool, path: target });
}

for (const scope of scopesFor(r)) {
  if (scope && under(target, scope)) C.allow();
}

C.deny(`Role '${r}' may only write under: ` +
  (scopesFor(r).filter(Boolean).join(', ') || '(nowhere)') +
  `. Attempted: ${target}`, { tool, path: target });
