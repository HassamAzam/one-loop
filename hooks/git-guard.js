#!/usr/bin/env node
'use strict';
/**
 * PreToolUse guard: git/MR policy for arbisoft/erp.
 *
 * Intercepts: Bash (git commands) and GitLab MCP MR/branch/project tools.
 *
 * Enforces: branch naming hassam/<topic> or oneloop/<ticket>; MR target
 * `stage` for Minor and `dev` for Major tickets; no force-push; no pushes to
 * protected branches; no merging, ever (a human merges); only the devloop
 * role performs write-git at all.
 */
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const BRANCH_RE = /^(hassam|oneloop)\/[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const PROTECTED = new Set(['dev', 'stage', 'main', 'master', 'production']);
const FORCE_FLAGS = new Set(['-f', '--force', '--force-with-lease',
  '--force-if-includes', '--mirror']);
// Non-devloop roles get read-only git. Everything else is denied for them.
const WRITE_GIT = new Set(['push', 'commit', 'merge', 'rebase', 'reset', 'revert',
  'cherry-pick', 'clean', 'tag', 'stash', 'am', 'apply', 'remote', 'pull', 'mv',
  'rm', 'restore', 'worktree', 'checkout', 'switch', 'branch']);

/** POSIX-ish shell tokenizer (shlex.split port). Throws on unbalanced quotes. */
function shellTokens(s) {
  const toks = [];
  let cur = '', started = false, inS = false, inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inS) {
      if (c === "'") inS = false; else cur += c;
    } else if (inD) {
      if (c === '"') inD = false;
      else if (c === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
    } else if (c === "'") { inS = true; started = true; }
    else if (c === '"') { inD = true; started = true; }
    else if (c === '\\') {
      if (i + 1 >= s.length) throw new Error('trailing backslash');
      cur += s[++i]; started = true;
    } else if (/\s/.test(c)) {
      if (started || cur) { toks.push(cur); cur = ''; started = false; }
    } else { cur += c; started = true; }
  }
  if (inS || inD) throw new Error('unbalanced quote');
  if (started || cur) toks.push(cur);
  return toks;
}

/**
 * Split a command into segments on shell separators that are OUTSIDE quotes.
 *
 * Splitting the raw string on /&&|\|\||;|\||\n/ before tokenizing cuts through
 * quoted strings: a multi-line commit message, or one containing ';' or '|',
 * yields a fragment with an unbalanced quote, the tokenizer throws, and the
 * guard denies a legitimate command. Observed in the wild on
 *   git commit -m "fix(training): ...<newline><newline>body"
 * which is the shape of every conventional commit with a body.
 *
 * Returns an array of segment strings; a segment that cannot be tokenized is
 * still reported to the caller by rethrowing, so genuinely malformed input is
 * not silently allowed.
 */
function shellSegments(s) {
  const segs = [];
  let cur = '', inS = false, inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inS) { cur += c; if (c === "'") inS = false; continue; }
    if (inD) {
      cur += c;
      if (c === '\\' && i + 1 < s.length) { cur += s[++i]; continue; }
      if (c === '"') inD = false;
      continue;
    }
    if (c === "'") { inS = true; cur += c; continue; }
    if (c === '"') { inD = true; cur += c; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += c + s[++i]; continue; }
    // separators, only reachable when not inside quotes
    if (c === '\n' || c === ';') { segs.push(cur); cur = ''; continue; }
    if (c === '&' && s[i + 1] === '&') { segs.push(cur); cur = ''; i++; continue; }
    if (c === '|') {
      if (s[i + 1] === '|') i++;
      segs.push(cur); cur = ''; continue;
    }
    cur += c;
  }
  segs.push(cur);
  return segs;
}

function currentBranch(cwd) {
  try {
    const res = spawnSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeout: 5000, encoding: 'utf8' });
    return res.status === 0 ? String(res.stdout).trim() : null;
  } catch (_) { return null; }
}

function stripHeads(ref) {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

async function sizeLabel() {
  const s = String(process.env.ONELOOP_SIZE_LABEL || '').trim();
  if (s === 'Minor' || s === 'Major') return s;
  const iid = process.env.ONELOOP_TICKET_IID;
  const labels = iid ? await C.issueLabels(iid) : null;
  if (labels) {
    if (labels.has('Minor') && !labels.has('Major')) return 'Minor';
    if (labels.has('Major') && !labels.has('Minor')) return 'Major';
  }
  return null;
}

function guardBash(command, r, cwd) {
  if (!command.includes('git')) C.allow();
  for (const rawSegment of shellSegments(command)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    let toks;
    try {
      toks = shellTokens(segment);
    } catch (_) {
      if (segment.includes('git')) {
        C.deny("Unparseable shell segment containing 'git'; simplify the command.",
          { segment: segment.slice(0, 200) });
      }
      continue;
    }
    if (!toks.length || toks[0] !== 'git') continue;
    let args = toks.slice(1);
    while (args.length && ['-C', '-c', '--git-dir', '--work-tree'].includes(args[0])) {
      args = args.slice(2);
    }
    if (!args.length) continue;
    const sub = args[0];
    const rest = args.slice(1);

    if (r !== 'devloop' && WRITE_GIT.has(sub)) {
      // Non-dev loops have no business moving HEAD either. Read-only =
      // log/diff/show/status/blame/fetch/ls-files/grep/rev-parse.
      C.deny(`Role '${r}' has read-only git. Only the devloop mutates the repo; ` +
        'reviewers comment via GitLab MCP, QA reads only.',
        { segment: segment.slice(0, 200) });
    }

    if (sub === 'push') {
      const flags = rest.filter((t) => t.startsWith('-'));
      if (flags.some((f) => FORCE_FLAGS.has(f)) ||
          flags.includes('--delete') || flags.includes('-d')) {
        C.deny('Force-push / mirror / branch-delete pushes are denied. ' +
          'Push a new commit instead.', { segment: segment.slice(0, 200) });
      }
      let refspecs = rest.filter((t) => !t.startsWith('-')).slice(1);   // drop remote
      if (!refspecs.length) {
        const br = currentBranch(cwd);
        if (br === null) {
          C.deny('Cannot determine current branch for bare `git push`; ' +
            'push explicitly: git push origin <branch>.');
        }
        refspecs = [br];
      }
      for (const spec of refspecs) {
        let dest = spec.includes(':') ? spec.split(':').slice(1).join(':') : spec;
        dest = stripHeads(dest);
        if (PROTECTED.has(dest)) {
          C.deny(`Pushing to protected branch '${dest}' is denied. Work on ` +
            'hassam/<topic> or oneloop/<ticket> and open an MR.',
            { segment: segment.slice(0, 200) });
        }
        if (!BRANCH_RE.test(dest)) {
          C.deny(`Branch '${dest}' violates naming policy. Use ` +
            'hassam/<topic> or oneloop/<ticket-iid>-<slug>.',
            { segment: segment.slice(0, 200) });
        }
      }
    }

    if ((sub === 'checkout' || sub === 'switch') &&
        ['-b', '-B', '-c', '-C'].some((f) => rest.includes(f))) {
      const names = rest.filter((t) => !t.startsWith('-'));
      if (names.length && !BRANCH_RE.test(names[0])) {
        C.deny(`New branch '${names[0]}' violates naming policy ` +
          '(hassam/<topic> or oneloop/<ticket>).', { segment: segment.slice(0, 200) });
      }
    }
    if (sub === 'branch') {
      const names = rest.filter((t) => !t.startsWith('-'));
      if (names.length && !BRANCH_RE.test(names[0]) && !PROTECTED.has(names[0])) {
        C.deny(`New branch '${names[0]}' violates naming policy ` +
          '(hassam/<topic> or oneloop/<ticket>).', { segment: segment.slice(0, 200) });
      }
      if (names.length && PROTECTED.has(names[0]) &&
          ['-D', '-d', '-m', '-M', '-f'].some((f) => rest.includes(f))) {
        C.deny('Mutating a protected branch ref is denied.',
          { segment: segment.slice(0, 200) });
      }
    }
  }
  C.allow();
}

async function main() {
  const data = C.readInput();
  const tool = data.tool_name || '';
  const ti = data.tool_input || {};
  const cwd = data.cwd || process.cwd();
  const r = C.canonicalRole(C.role());
  C.pauseCheck(tool);

  // ------------------------- Bash: parse git segments ----------------------
  if (tool === 'Bash') {
    guardBash(String(ti.command || ''), r, cwd);
    return;   // guardBash always exits
  }

  // --------------------- GitLab MCP write tools ----------------------------
  if (tool === 'mcp__gitlab__merge_merge_request') {
    C.deny('Merging is HUMAN-only in One Loop. Swap the ticket to ' +
      "'Ready to be Merged (Approved)' and let the supervisor ping the human.",
      { tool });
  }

  if (['mcp__gitlab__protect_branch', 'mcp__gitlab__unprotect_branch',
       'mcp__gitlab__update_default_branch', 'mcp__gitlab__update_project']
      .includes(tool)) {
    C.deny('Repository/project settings are out of bounds for agents.', { tool });
  }

  if (tool === 'mcp__gitlab__create_branch') {
    const br = String(ti.branch || '');
    if (!BRANCH_RE.test(br)) {
      C.deny(`Branch '${br}' violates naming policy (hassam/<topic> or ` +
        'oneloop/<ticket-iid>-<slug>).', { tool });
    }
    C.allow();
  }

  if (tool === 'mcp__gitlab__delete_branch') {
    const br = String(ti.branch || '');
    if (PROTECTED.has(br) || !BRANCH_RE.test(br)) {
      C.deny(`Deleting branch '${br}' is denied (protected or outside the ` +
        'oneloop/hassam namespace).', { tool });
    }
    C.allow();
  }

  if (['mcp__gitlab__create_merge_request', 'mcp__gitlab__update_merge_request']
      .includes(tool)) {
    if (r !== 'devloop' && tool === 'mcp__gitlab__create_merge_request') {
      C.deny(`Role '${r}' may not open MRs; only the devloop does. ` +
        'Reviewers comment via MR note tools.', { tool });
    }
    const src = String(ti.source_branch || '');
    const tgt = String(ti.target_branch || '');
    if (String(ti.state_event || '') === 'merge' || ti.merge_when_pipeline_succeeds) {
      C.deny('Merging (including merge-when-pipeline-succeeds) is HUMAN-only.',
        { tool });
    }
    if (src && !BRANCH_RE.test(src)) {
      C.deny(`MR source branch '${src}' violates naming policy.`, { tool });
    }
    if (tgt) {
      const size = await sizeLabel();
      const want = { Minor: 'stage', Major: 'dev' }[size] || null;
      if (want === null) {
        C.deny("Cannot resolve the ticket's size label. Ensure the ticket has " +
          "exactly one of 'Minor'/'Major' (or the runner exports " +
          'ONELOOP_SIZE_LABEL) before opening the MR.', { tool });
      }
      if (tgt !== want) {
        C.deny(`MR target must be '${want}' for a '${size}' ticket ` +
          `(Minor->stage, Major->dev); got '${tgt}'.`, { tool });
      }
    }
    C.feed('mr_event',
      { action: tool.split('__').pop(), source: src, target: tgt }, { tool });
    C.allow();
  }

  if (tool === 'mcp__gitlab__push_files') {
    const br = String(ti.branch || '');
    if (r !== 'devloop') {
      C.deny(`Role '${r}' may not push files via the GitLab API.`, { tool });
    }
    if (PROTECTED.has(br) || !BRANCH_RE.test(br)) {
      C.deny(`push_files to '${br}' denied (protected or outside naming policy).`,
        { tool });
    }
    C.allow();
  }

  C.allow();
}

main().catch((err) => {
  // Fail-open on internal errors, but LOG the failure. Never crash the session.
  C.logFailure('git-guard', err);
  process.exit(0);
});
