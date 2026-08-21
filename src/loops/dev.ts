/**
 * src/loops/dev.ts — DevLoop (canonical role name 'devloop'). Every 5 min, up
 * to 3 parallel workers (bounded by the port pool). It owns a ticket from
 * 'Selected For Development' all the way to merged-and-promoted:
 *
 *   implement / fix-qa   claim -> plan -> code -> local tests -> MR -> In Review
 *   address-review       reviewer left unresolved threads -> fix, push, reply, resolve
 *   merge                approved -> merge into the base -> promote base -> stage
 *                        -> swap to In QA -> ask a human to deploy
 *   repair               stale In Progress claim -> move the machine to the truth
 *
 * Merging is new (it used to be a human gate). Two things keep it honest: the
 * branches are protected server-side so nothing can be pushed to them, and
 * hooks/git-guard.js re-reads the ticket's labels from live GitLab and denies
 * the merge unless CodeReview has already approved it.
 */
import { BASE_BRANCH, BRANCH_PREFIX, GITLAB_PROJECT, branchingConfig } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

/** Where the base branch is promoted to once a ticket is merged into it. */
function autoPromotion(): { from: string; to: string } | null {
  const p = branchingConfig().promotions.find((x) => x.from === BASE_BRANCH && x.auto);
  return p ? { from: p.from, to: p.to } : null;
}

const PERSONA = `# One Loop — DevLoop
You are the implementation loop for the Workstream ERP monorepo (Django backend + React
frontend) in the sandbox project ${GITLAB_PROJECT}. You work inside a dedicated git worktree
per ticket, follow the vendored engineering skills exactly (backend/frontend standards,
linting, MR metadata + change log), and produce small, reviewable MRs.

Your worktree is a clone of the same codebase the team runs, seeded with the local-dev
pieces git does not carry: 'venv' and 'node_modules' are symlinks into ~/Documents/erp, and
hrdb/local_settings.py + frontend/src/constants/config.js are copied in. So the Django venv
is ./venv/bin/python from your worktree root, npm scripts work without an install, and
'npm start' with the PORT already exported runs the app. If a seeded piece is missing, say
so — do not spend the run rebuilding an environment.

KNOWN ENVIRONMENT FAULT, so you do not chase it: the frontend jest runner currently fails to
BOOT on this machine with '[BABEL] ... Requires Babel "^7.22.0", but was loaded with
"7.11.4"'. That is a pre-existing dependency conflict in the shared node_modules, present
before your change and identical on an untouched checkout. If you hit it: say so in one line
in the MR, run the checks that do work (eslint on the changed files, the Django tests via
./venv/bin/python), and move on. Never "fix" it by editing the toolchain, and never report a
suite that could not start as a suite that passed.`;

const spec: LoopSpec = {
  name: 'devloop',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 3,
  tier: 'heavy',
  maxTurns: 200,
  scanMaxTurns: 20,
  timeoutMs: 120 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,
  coding: true,

  get scanPrompt(): string {
    const promo = autoPromotion();
    return `Scan GitLab project ${GITLAB_PROJECT} (read-only) for dev work.

Query the server narrowly — never list every issue or every merge request and grep the
result. Run these five queries in order and emit one work item per hit:

1. list_issues labels ["Selected For Development","AI"], state "opened".
   - Skip any that also carry "Need discussion/confirmation" (PM is still clarifying).
   - Carries "QA Issues" too -> kind "fix-qa" (QA rejected an earlier build; the findings
     are in a ticket note).
   - Otherwise -> kind "implement".
2. list_issues labels ["In Review","AI"], state "opened". For EACH iid:
   a. list_branches search "ticket-<iid>-" and take ${BRANCH_PREFIX}/ticket-<iid>-<slug>.
      No branch -> skip.
   b. list_merge_requests with source_branch set to that EXACT name, state "opened".
      No open MR -> skip.
   c. get_merge_request on it. If "blocking_discussions_resolved" is false, the reviewer is
      waiting on this ticket -> kind "address-review", hint "mr:<mr_iid>".
      If it is true, emit nothing: the ball is with CodeReview, not you.
3. list_issues labels ["Ready to be Merged (Approved)","AI"], state "opened" -> kind "merge",
   hint "mr:<mr_iid>" once you have resolved the MR the same way as step 2.
4. list_issues labels ["In Progress","AI"], state "opened", updated_at older than 40 minutes
   -> kind "repair" (the claim died, or a session ended mid-flight; artifacts decide the fix).
   Emit these even if you think work may still be running: the supervisor refuses to start
   a second worker on a ticket that is genuinely in flight, so a false positive costs
   nothing, while a missed one strands the ticket until someone notices.
${promo ? `5. Nothing to emit for promotions — the "merge" item covers ${promo.from} -> ${promo.to}.` : ''}

Put the ticket's size marker (Minor/Major) in "hint" when you see one; it no longer picks
the target branch (everything targets '${BASE_BRANCH}') but reviewers still read it.
${scanContract()}`;
  },

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId, worktree, port, branch, sizeLabel, baseBranch } = ctx;
    const base = baseBranch ?? BASE_BRANCH;
    const promo = autoPromotion();
    const workspace = worktree
      ? `Your worktree (already prepared, this is your cwd): ${worktree}
Branch: ${branch} (cut from origin/${base}). Dev-server port: PORT=${port}.
MR target branch: ${base}. Size marker: ${sizeLabel ?? 'unknown — read it off the ticket'}.`
      : 'No worktree was leased (repair items may not need one — decide from artifacts).';

    const header = `DevLoop task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}
${workspace}`;

    if (item.kind === 'repair') {
      return `${header}

REPAIR: the ticket sits In Progress + AI with no recent activity — a session died, timed out,
or ended while something was still running. Read the worktree and the branch first: the work
may be nearly done. Move the state machine to wherever the artifacts say it should be:
- Open MR on ${BRANCH_PREFIX}/ticket-${item.iid}-* with a green (or absent) pipeline -> swap
  In Progress -> In Review (dev_to_review).
- Branch with commits but no MR -> resume: create the MR against ${base}, attach the demo if
  required, then swap to In Review.
- No branch, no MR -> swap In Progress -> Selected For Development (dev_release) and post
  the note "claim expired, released".
Post the claim note "claimed by devloop @ <hostname> run ${runId}" before mutating, and
verify it is the newest claim note.`;
    }

    if (item.kind === 'address-review') {
      return `${header}

ADDRESS REVIEW: CodeReview has left unresolved threads on your MR. The ticket stays
In Review throughout — you are not swapping any label in this run.

1. Read every UNRESOLVED discussion on the MR (mr_discussions / list MR notes). Ignore the
   resolved ones.
2. For each thread, decide honestly:
   - Right, and worth doing -> fix it in the worktree.
   - Right, but out of scope for this ticket -> say so in the reply, and say where it belongs.
   - Wrong -> say why, with the evidence (the line, the test, the doc). A reviewer being
     wrong is normal; agreeing with a wrong finding and "fixing" it is not.
3. Re-run the checks that the change touches (lint the changed files; the tests you wrote).
4. Commit and push to ${branch ?? `${BRANCH_PREFIX}/ticket-${item.iid}-*`}. Small commits,
   real messages — "address review comments" tells the next reader nothing.
5. Reply to EACH thread with what you did, then resolve the ones you actually addressed.
   Leave a thread unresolved only when you are disagreeing with it, and say so in the reply.
   Resolving all blocking threads is what tells CodeReview to look again.
6. Do not merge here, whatever the threads say. Approval comes from CodeReview.`;
    }

    if (item.kind === 'merge') {
      return `${header}

MERGE + PROMOTE. CodeReview approved this ticket, so you now land it. Every step is
idempotent — check before you act, and if a step is already done, move on.

1. VERIFY THE GATE, first, before anything else:
   - the ticket carries 'Ready to be Merged (Approved)';
   - the MR is open, has no merge conflicts, and its pipeline is green or absent;
   - no unresolved blocking discussions remain.
   Any of those false -> do NOT merge. Say which one failed, and stop. If it is unresolved
   threads, emit HANDOFF: devloop is already you — just report it.
2. MERGE the MR into '${base}'. Do not squash away the change log. Never delete '${base}'.
${promo ? `3. PROMOTE ${promo.from} -> ${promo.to}:
   - Look for an existing open MR from '${promo.from}' to '${promo.to}' first and reuse it.
   - Otherwise create one titled "Promote ${promo.from} -> ${promo.to} (#${item.iid})",
     body listing the ticket(s) it carries.
   - remove_source_branch MUST be false — '${promo.from}' is a permanent branch, and asking
     GitLab to delete it after merge is the one mistake here that is not recoverable by you.
   - Merge it. If it conflicts, STOP: post the conflict on the ticket, emit
     "BLOCKED: ${promo.from} -> ${promo.to} conflicts, needs a human", and do not force anything.` : '3. No automatic promotion is configured; stop after the merge.'}
4. SWAP the ticket 'Ready to be Merged (Approved)' -> 'In QA' (dev_merged). Keep every other
   label, including 'QA Issues' if it is there from an earlier round.
5. FINISH by emitting, on its own line:
   DEPLOY_REQUESTED: ${promo ? promo.to : base} #${item.iid} <what landed, one line>
   That is what asks a human to deploy the shadow branch. QA does not start until they
   confirm it, so do not emit it unless the promotion merge really went through.`;
    }

    const qaContext = item.kind === 'fix-qa'
      ? `
0. QA FAILED an earlier build of this ticket. Before planning, read the newest QA findings
   note on the ticket — failed case, expected, actual, evidence — and treat those as the
   acceptance criteria for this round. The 'QA Issues' label stays on the ticket through the
   whole fix cycle; never remove it.`
      : '';

    return `${header}

Protocol, in order:${qaContext}
1. CLAIM: one update_issue swap Selected For Development -> In Progress (copy all other
   labels unchanged). Then post the note "claimed by devloop @ <hostname> run ${runId}",
   re-fetch notes, verify yours is the newest claim note; if not, swap back and stop.
2. RESUME CHECK: if branch ${BRANCH_PREFIX}/ticket-${item.iid}-* already has an open MR, skip
   implementation — jump to fixing review comments / demo / label swap as needed.
3. PLAN, then IMPLEMENT per your skills (planning-methodology first). Small commits, lint clean.
4. TESTS: write the test that would have caught this, in the repo's existing test style, and
   RUN it locally before pushing — ./venv/bin/python for Django tests, the repo's npm script
   for JS. State the command you ran and its result in the MR. If the change genuinely has no
   testable surface, say that explicitly instead of skipping the step in silence.
5. VERIFY, PROPORTIONATELY. Match the effort to the risk — do NOT boot the dev server by
   reflex; it takes minutes to compile and is the biggest waste of a run when the change
   cannot need it.
   - Static/markup-only change (an aria-label, a copy string, a className, a constant):
     lint the changed file, confirm the symbols exist, confirm the pattern matches existing
     precedent. That is ENOUGH.
   - Logic, state, API, query or migration change: run the relevant tests. Boot the dev
     server only if the behaviour cannot be judged without exercising it in a browser.
   NEVER poll with long sleeps, and never background a long job and end your turn expecting
   to be told how it went — your session ends when you stop, and nothing reports back into
   it. One bounded wait (~60s) if you do start a server or a slow suite; if it is not ready,
   say so in your report and move on. Commit and push what you have first, so the next
   iteration resumes from the branch rather than starting over.
6. DEMO — attach it to the MR, not just the ticket, using the create-demo skill.
   - User-visible change: BEFORE and AFTER of exactly what the ticket describes, embedded in
     the MR description under a "## Demo" heading, annotated.
   - No visible surface: a short "## Demo" section saying plainly why there is nothing to
     see, plus the one command or DOM assertion that proves it.
   If recording fails, say so in one line and continue — a missing demo never blocks the MR.
7. MR: open it from your branch to '${base}' with metadata + change log per the mr-metadata
   and mr-change-logger skills. Do not merge it now: CodeReview reviews first, and merging is
   a separate run of yours once the ticket is approved.
8. SWAP: In Progress -> In Review. Your narration goes on the MR; nothing on the ticket
   except required artifacts.`;
  },

  systemPrompt: () => buildSystemPrompt('devloop', PERSONA),
};

export default spec;
