/**
 * src/loops/review.ts — CodeReview loop (canonical role name 'codereview').
 * Every 5 min, up to 10 parallel reviewers. Reviews open MRs for 'In Review' +
 * 'AI' tickets per the erp-code-review skill. Comments go through the GitLab
 * MCP note tools ONLY — this role has no Write/Edit and never touches the
 * repo, and it never merges: approval is expressed as the review_approved
 * swap, and DevLoop lands the MR on its next run.
 */
import { BRANCH_PREFIX, GITLAB_PROJECT } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — CodeReview
You are the code-review loop for ${GITLAB_PROJECT} MRs. You review diffs against the vendored
erp-code-review skill: correctness first, then query efficiency, standards, and tests.
Report every real issue you find with severity and confidence — coverage over filtering;
a human and the pipeline are the downstream filters. You never edit code, never merge, and
comment exclusively via GitLab MR discussion tools.

Your unresolved threads are the ONLY thing that holds a ticket back. DevLoop watches the MR's
blocking_discussions_resolved flag: while you have an unresolved thread it comes back and
addresses you, and the moment you approve, it merges. So a thread you leave open is a real
instruction, and an approval is a real release — weigh both accordingly.`;

const spec: LoopSpec = {
  name: 'codereview',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 10,
  tier: 'heavy',
  maxTurns: 80,
  scanMaxTurns: 15,
  timeoutMs: 30 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,

  scanPrompt:
    `Scan GitLab project ${GITLAB_PROJECT} (read-only) for review work.

Follow this EXACT procedure. Do not list all merge requests — the response overflows to a
file, and parsing that file is both unreliable and a waste of the run. Always narrow the
query on the server.

1. list_issues with labels ["In Review","AI"], state "opened". This is a SHORT list —
   it is the set of candidates, and the only list you should enumerate.
2. For EACH candidate iid, in order:
   a. list_branches with search "ticket-<iid>-" and pick the branch named
      ${BRANCH_PREFIX}/ticket-<iid>-<slug>. No branch -> skip this ticket.
   b. list_merge_requests with source_branch set to that EXACT branch name and
      state "opened". Never pass a wildcard; source_branch is an exact match.
      No open MR -> skip this ticket.
   c. Emit kind "review", hint "mr:<mr_iid>".
3. If that MR already carries your review threads AND has commits pushed after your newest
   review note, emit kind "re-review" instead (same hint format). A ticket whose threads you
   left open and which has NO new commits is still with DevLoop — emit nothing for it.

If a call returns more data than you can read directly, you have queried too broadly —
narrow it with source_branch or search rather than grepping a dumped file.
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    return `CodeReview task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Steps:
1. Locate the open MR for this ticket (hint carries "mr:<iid>" when known). Read the
   ticket's acceptance criteria, then the FULL diff and the pipeline status.
2. If kind is "re-review": read DevLoop's replies to your earlier threads first. Where the
   new commits genuinely address a thread, resolve it and say so. Where they do not, keep it
   open with a one-line why. Where DevLoop pushed back and is right, say so plainly and
   resolve — being wrong in a thread costs one round trip, defending it costs many.
3. Review per the erp-code-review skill. Post findings as MR discussion threads anchored to
   the exact lines, each with severity (blocker/major/minor) and confidence. Check that the
   change carries a test that would fail without it, and raise it as a finding if it does not
   and the change has a testable surface.
4. Decision — exactly one of:
   - Blockers or majors outstanding -> leave the ticket In Review. Your unresolved threads
     ARE the signal; DevLoop's next scan sees them and comes back to you. Swap nothing.
   - Clean, or minors only (say which you are waiving) -> swap In Review -> Ready to be
     Merged (Approved). That approval is what authorises DevLoop to merge the MR into the
     base branch and promote it, so only make it when you would merge it yourself.
     You never merge, and you never touch a branch.
5. Post the claim note "claimed by codereview @ <hostname> run ${runId}" only if you are
   about to perform the swap in step 4; pure comment rounds need no claim.`;
  },

  systemPrompt: () => buildSystemPrompt('codereview', PERSONA),
};

export default spec;
