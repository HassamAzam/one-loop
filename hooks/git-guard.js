#!/usr/bin/env node
'use strict';
/**
 * PreToolUse guard: git/MR policy.
 *
 * Intercepts: Bash (git commands) and GitLab MCP MR/branch/project tools.
 *
 * Enforces: branch naming hassam/<topic> or oneloop/<ticket>; the MR target
 * from config/branching.json; no force-push; no pushes to protected branches;
 * only the devloop role performs write-git at all; and — since agents were
 * allowed to merge — a merge policy with teeth:
 *
 *   - a TICKET MR may be merged only by the configured actor, only into the
 *     base branch, and only once the ticket carries the CodeReview approval
 *     label. That label is re-read from live GitLab here; the guard fails
 *     CLOSED, so "I believe it was approved" never merges anything.
 *   - a PROMOTION MR (dev -> stage, stage -> master) may be merged only along
 *     a configured edge, and only where that edge is marked auto. The
 *     human-triggered edge is denied with an explanation rather than silently.
 *   - merge-when-pipeline-succeeds stays denied outright: its gate is checked
 *     now and the merge happens later, which is precisely the window the
 *     approval check exists to close.
 */
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const BRANCH_RE = /^(hassam|oneloop)\/[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const BRANCHING = C.branching();
// Server-side these are push_access_level=0 on GitLab; this set is the local
// copy so an agent is told 'no' before it spends a turn discovering it.
const PROTECTED = new Set([...BRANCHING.protected, 'production']);
const FORCE_FLAGS = new Set(['-f', '--force', '--force-with-lease',
  '--force-if-includes', '--mirror']);
// Non-devloop roles get read-only git. Everything else is denied for them.
const WRITE_GIT = new Set(['push', 'commit', 'merge', 'rebase', 'reset', 'revert',
  'cherry-pick', 'clean', 'tag', 'stash', 'am', 'apply', 'remote', 'pull', 'mv',
  'rm', 'restore', 'worktree', 'checkout', 'switch', 'branch']);

/**
 * `git branch` is two different commands wearing one name: it CREATES a branch
 * with a positional argument, and it LISTS branches with -l/--list/-a/-r or
 * with nothing at all. Treating every `git branch` as a write denied
 * `git branch --list '*ticket-3*'` — the idempotency check the dev loop is
 * explicitly told to perform before creating anything — with a message about
 * naming policy, which reads as "your branch name is wrong" when the agent was
 * only looking. It cost a real run before this was fixed.
 */
const BRANCH_LIST_FLAGS = new Set(['-l', '--list', '-a', '--all', '-r', '--remotes',
  '-v', '-vv', '--verbose', '--contains', '--no-contains', '--merged', '--no-merged',
  '--points-at', '--format', '--sort', '--show-current', '-i', '--ignore-case',
  '--column', '--no-column']);
const BRANCH_MUTATE_FLAGS = new Set(['-d', '-D', '--delete', '-m', '-M', '--move',
  '-c', '-C', '--copy', '-f', '--force', '--edit-description',
  '-u', '--set-upstream-to', '--unset-upstream']);

function isBranchRead(rest) {
  if (rest.some((t) => BRANCH_MUTATE_FLAGS.has(t))) return false;
  if (rest.some((t) => BRANCH_LIST_FLAGS.has(t))) return true;
  return rest.filter((t) => !t.startsWith('-')).length === 0;   // bare `git branch` lists
}

/**
 * Several git subcommands in WRITE_GIT are only writes in SOME of their forms,
 * and denying the read form teaches the agent the wrong lesson in the worst
 * possible words: `git remote -v` came back as "Role 'pm' has read-only git.
 * Only the devloop mutates the repo" when the loop was doing nothing but
 * printing a URL. Each entry answers one question — is THIS invocation a read?
 */
const READ_FORMS = {
  // `git worktree list` is a read; add/remove/prune/move are not.
  worktree: (rest) => rest[0] === 'list',
  // `git remote`, `-v`, `show <name>`, `get-url <name>` read; add/rename/
  // remove/set-url/prune/update write.
  remote: (rest) => {
    const positional = rest.filter((t) => !t.startsWith('-'));
    if (!positional.length) return true;                       // bare / -v
    return positional[0] === 'show' || positional[0] === 'get-url';
  },
  // `git stash list|show` read; push/pop/apply/drop/clear write.
  stash: (rest) => rest[0] === 'list' || rest[0] === 'show',
  // `git tag -l/--list/-n` lists; a positional name creates.
  tag: (rest) => {
    if (rest.some((t) => ['-d', '--delete', '-a', '-s', '-m', '-f', '--force'].includes(t))) return false;
    if (rest.some((t) => t === '-l' || t === '--list' || t.startsWith('-n'))) return true;
    return rest.filter((t) => !t.startsWith('-')).length === 0;
  },
  // `git apply --check/--stat/--summary` is a dry run.
  apply: (rest) => rest.some((t) => ['--check', '--stat', '--summary', '--numstat'].includes(t)),
  branch: (rest) => isBranchRead(rest),
};

function isReadForm(sub, rest) {
  const fn = READ_FORMS[sub];
  return typeof fn === 'function' ? fn(rest) : false;
}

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

/**
 * Drop shell REDIRECTIONS from a tokenized command.
 *
 * shellTokens is a word splitter, not a shell: it hands back `2>&1` as an
 * ordinary token. So `git push -u origin oneloop/ticket-3-x 2>&1` looked like a
 * push of TWO refspecs, the second one named `2>&1`, and the guard denied the
 * push with "Branch '2>&1' violates naming policy" — on a command whose branch
 * name was perfectly correct. Agents redirect stderr constantly, so this hit
 * the one call that matters most.
 *
 * Handles the three shapes: self-contained (`2>&1`, `&>`), operator followed by
 * a target (`>`, `2>>`, `<`), and operator with the target attached (`>log`).
 */
function stripRedirections(toks) {
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^\d*[<>]&\d*-?$/.test(t) || t === '&>' || t === '&>>') continue;   // 2>&1, >&2, &>
    if (/^\d*(>>?|<<?<?)$/.test(t)) { i++; continue; }                      // > file, 2>> file
    if (/^\d*(>>?|<)[^&]/.test(t)) continue;                                // >file, 2>>file
    out.push(t);
  }
  return out;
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

/**
 * The branch a ticket MR must target. With sizeRouting off (the sandbox
 * topology) that is simply the base branch and no label lookup is needed —
 * which also removes a whole class of "cannot resolve the size label" denials
 * for tickets that legitimately carry neither marker.
 */
async function wantedTarget() {
  if (!BRANCHING.sizeRouting) return { branch: BRANCHING.base, why: 'the configured base branch' };
  const size = await sizeLabel();
  const branch = { Minor: 'stage', Major: 'dev' }[size] || null;
  return { branch, why: branch ? `a '${size}' ticket` : null, size };
}

/** The configured promotion edge from -> to, or null when that is not one. */
function promotionEdge(source, target) {
  return BRANCHING.promotions.find((p) => p.from === source && p.to === target) || null;
}

function guardBash(command, r, cwd) {
  if (!command.includes('git')) C.allow();
  for (const rawSegment of shellSegments(command)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    let toks;
    try {
      toks = stripRedirections(shellTokens(segment));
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

    const readOnlyForm = isReadForm(sub, rest);
    if (r !== 'devloop' && WRITE_GIT.has(sub) && !readOnlyForm) {
      // Non-dev loops have no business moving HEAD either. Read-only =
      // log/diff/show/status/blame/fetch/ls-files/grep/rev-parse, plus the
      // listing forms of branch/worktree.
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
    if (sub === 'branch' && !isBranchRead(rest)) {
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

/**
 * The merge gate. Every branch here either denies or allows explicitly — an
 * unrecognised shape is a deny, because "I could not classify this merge" is
 * not a reason to perform it.
 */
async function guardMerge(ti, r, tool) {
  const mrIid = ti.merge_request_iid || ti.mergeRequestIid || ti.iid;

  if (ti.merge_when_pipeline_succeeds || ti.auto_merge) {
    C.deny('Merge-when-pipeline-succeeds is denied: the approval check happens now ' +
      'but the merge would happen later, so the ticket could change state in between. ' +
      'Wait for the pipeline, then merge.', { tool });
  }

  const verified = await C.mergeRequestResult(mrIid);
  const mr = verified.mr;
  if (!mr) {
    const why = verified.message ? ` (${verified.message})` : '';
    if (['network', 'timeout', 'server'].includes(verified.kind)) {
      C.deny('Cannot verify this merge, and the reason is not the merge request: ' +
        C.unreachableText(verified.kind + why) +
        ' The guard never merges what it cannot read.', { tool, network: true, kind: verified.kind });
    }
    if (verified.kind === 'auth') {
      C.deny('Cannot verify this merge: the guard\'s read token was rejected by ' +
        `GitLab${why}. That is a CREDENTIAL problem no retry fixes — stop and report ` +
        'that GITLAB_READ_TOKEN needs a human.', { tool, kind: verified.kind });
    }
    if (verified.kind === 'not_found') {
      C.deny(`Cannot verify this merge: ${C.GITLAB_PROJECT} has no merge request ` +
        `!${mrIid}${why}. Re-read the MR iid from the ticket's branch and try once more.`,
        { tool, kind: verified.kind });
    }
    C.deny(`Cannot verify this merge${why}. The guard reads the MR before allowing a ` +
      'merge and refuses when it cannot. Retry once, then stop and escalate.',
      { tool, kind: verified.kind });
  }

  const source = String(mr.source_branch || '');
  const target = String(mr.target_branch || '');

  if (mr.state && mr.state !== 'opened') {
    C.deny(`MR !${mrIid} is already '${mr.state}' — there is nothing to merge. ` +
      'Continue with the next step instead of retrying.', { tool });
  }
  if (mr.has_conflicts === true) {
    C.deny(`MR !${mrIid} (${source} -> ${target}) has merge conflicts. Rebase the ticket ` +
      'branch and push, or — for a promotion — stop and report it: never resolve a ' +
      'protected-branch conflict by force.', { tool });
  }

  // ---- promotion: dev -> stage, stage -> master ---------------------------
  const edge = promotionEdge(source, target);
  if (edge) {
    if (!edge.auto) {
      C.deny(`The ${source} -> ${target} promotion is human-triggered in ` +
        'config/branching.json (auto=false). Report that it is ready and stop; do not ' +
        'merge it yourself.', { tool });
    }
    if (r !== edge.actor) {
      C.deny(`Role '${r}' may not perform the ${source} -> ${target} promotion; that is ` +
        `the '${edge.actor}' loop's job.`, { tool });
    }
    if (ti.should_remove_source_branch === true || mr.force_remove_source_branch === true) {
      C.deny(`This promotion MR would DELETE '${source}' after merging. '${source}' is a ` +
        'permanent branch. Set should_remove_source_branch to false and merge again.',
        { tool });
    }
    C.feed('merge_promotion', { source, target, mr: mrIid }, { tool });
    C.allow();
  }

  // ---- ticket MR ----------------------------------------------------------
  if (!BRANCH_RE.test(source)) {
    C.deny(`MR !${mrIid} merges '${source}' into '${target}', which is neither a ticket ` +
      `branch nor a configured promotion (${BRANCHING.promotions.map((p) => `${p.from} -> ${p.to}`).join(', ')}). ` +
      'One Loop does not merge it.', { tool });
  }
  if (r !== BRANCHING.ticketMerge.actor) {
    C.deny(`Role '${r}' may not merge ticket MRs; only '${BRANCHING.ticketMerge.actor}' does. ` +
      'Reviewers approve by swapping the label; the merge happens on the next devloop run.',
      { tool });
  }
  const want = await wantedTarget();
  if (want.branch && target !== want.branch) {
    C.deny(`MR !${mrIid} targets '${target}', but ticket MRs merge into '${want.branch}' ` +
      `(${want.why}). Retarget the MR rather than merging it here.`, { tool });
  }

  const need = BRANCHING.ticketMerge.requiresLabel;
  if (need) {
    // Prefer the iid encoded in the branch: it names the ticket this MR is
    // actually for, whereas the session env names the ticket this RUN is for.
    // They normally match; when they do not, something has gone wrong enough
    // that merging is the wrong move.
    const fromBranch = /\/ticket-(\d{1,7})(?:-|$)/.exec(source)?.[1] || null;
    const fromEnv = String(process.env.ONELOOP_TICKET_IID || '').trim() || null;
    if (fromBranch && fromEnv && fromBranch !== fromEnv) {
      C.deny(`MR !${mrIid} belongs to ticket #${fromBranch} but this run is for ` +
        `#${fromEnv}. Merge only your own ticket's MR.`, { tool });
    }
    const iid = fromBranch || fromEnv;
    const verifiedLabels = await C.issueLabelsResult(iid);
    if (!verifiedLabels.labels) {
      const why = verifiedLabels.message ? ` (${verifiedLabels.message})` : '';
      C.deny(`Cannot verify that ticket #${iid} is approved for merge${why}. The guard ` +
        'fails closed on an unverifiable merge — the whole point of the approval label ' +
        'is that it is read from GitLab, not remembered. Stop and report this.',
        { tool, kind: verifiedLabels.kind });
    }
    if (!verifiedLabels.labels.has(need)) {
      C.deny(`Ticket #${iid} does not carry '${need}', so CodeReview has not approved it. ` +
        `Current labels: ${JSON.stringify([...verifiedLabels.labels].sort())}. ` +
        'Merging is denied until the review swap happens.', { tool });
    }
  }
  if (mr.blocking_discussions_resolved === false) {
    C.deny(`MR !${mrIid} still has unresolved blocking discussions. Address the reviewer's ` +
      'threads and resolve them before merging — an approval label does not override an ' +
      'open thread.', { tool });
  }

  C.feed('merge_ticket', { source, target, mr: mrIid }, { tool });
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
    await guardMerge(ti, r, tool);              // always exits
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
      C.deny('Merging through update_merge_request is denied — use merge_merge_request, ' +
        'which is where the approval gate is checked.', { tool });
    }

    // A promotion MR (dev -> stage, stage -> master) has a protected branch as
    // its SOURCE, which the ticket-branch naming rule would otherwise reject.
    const edge = src && tgt ? promotionEdge(src, tgt) : null;
    if (edge) {
      if (r !== edge.actor) {
        C.deny(`Role '${r}' may not open the ${src} -> ${tgt} promotion MR; that is the ` +
          `'${edge.actor}' loop's job.`, { tool });
      }
      if (ti.remove_source_branch === true || ti.should_remove_source_branch === true) {
        C.deny(`This promotion MR asks GitLab to delete '${src}' after merging. '${src}' is ` +
          'a permanent branch — set remove_source_branch to false.', { tool });
      }
      C.feed('mr_event', { action: tool.split('__').pop(), source: src, target: tgt, promotion: true }, { tool });
      C.allow();
    }

    if (src && !BRANCH_RE.test(src)) {
      C.deny(`MR source branch '${src}' violates naming policy (hassam/<topic> or ` +
        `oneloop/<ticket-iid>-<slug>), and is not a configured promotion ` +
        `(${BRANCHING.promotions.map((p) => `${p.from} -> ${p.to}`).join(', ')}).`, { tool });
    }
    if (tgt) {
      const want = await wantedTarget();
      if (want.branch === null) {
        C.deny("Cannot resolve the ticket's size label. Ensure the ticket has " +
          "exactly one of 'Minor'/'Major' (or the runner exports " +
          'ONELOOP_SIZE_LABEL) before opening the MR.', { tool });
      }
      if (tgt !== want.branch) {
        C.deny(`MR target must be '${want.branch}' (${want.why}); got '${tgt}'.`, { tool });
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
