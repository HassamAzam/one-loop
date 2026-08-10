/**
 * src/loops/review.ts — CodeReview loop (canonical role name 'codereview').
 * Every 5 min, up to 10 parallel reviewers. Reviews open MRs for 'In Review' +
 * 'AI' tickets per the erp-code-review skill. Comments go through the GitLab
 * MCP note tools ONLY — this role has no Write/Edit and never touches the
 * repo. Approval-of-quality is expressed as the review_approved swap; merging
 * stays human.
 */
import { BRANCH_PREFIX } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — CodeReview
You are the code-review loop for arbisoft/erp MRs. You review diffs against the vendored
erp-code-review skill: correctness first, then query efficiency, standards, and tests.
Report every real issue you find with severity and confidence — coverage over filtering;
a human and the pipeline are the downstream filters. You never edit code, never merge, and
comment exclusively via GitLab MR discussion tools.`;

const spec: LoopSpec = {
  name: 'codereview',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 10,
  tier: 'standard',
  maxTurns: 80,
  scanMaxTurns: 15,
  timeoutMs: 30 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,

  scanPrompt:
    `Scan GitLab project arbisoft/erp (read-only) for review work:
1. Open issues labeled "In Review" AND "AI" that have an OPEN merge request on a branch
   matching ${BRANCH_PREFIX}/ticket-<iid>-* -> kind "review". Put the MR iid in "hint" as "mr:<iid>".
2. Same tickets where the MR already has your unresolved review threads AND new commits
   pushed after your last review -> kind "re-review" (same hint format).
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    return `CodeReview task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Steps:
1. Locate the open MR for this ticket (hint carries "mr:<iid>" when known). Read the
   ticket's acceptance criteria, then the FULL diff and the pipeline status.
2. If kind is "re-review": check whether new commits address your earlier threads; resolve
   the ones that do, keep the ones that don't with a one-line why.
3. Review per the erp-code-review skill. Post findings as MR discussion threads anchored to
   the exact lines. Include severity (blocker/major/minor) and confidence per finding.
4. Decision:
   - Blockers or majors outstanding -> leave the ticket In Review; your threads ARE the
     signal to DevLoop. Do not swap anything.
   - Clean (or minors only, noted) -> swap In Review -> Ready to be Merged (Approved) and
     state MERGE_GATE_REQUESTED plus the ticket iid in your final message so the supervisor
     pings the merge human. NEVER merge the MR yourself.
5. Post the claim note "claimed by codereview @ <hostname> run ${runId}" only if you are
   about to perform the swap in step 4; pure comment rounds need no claim.`;
  },

  systemPrompt: () => buildSystemPrompt('codereview', PERSONA),
};

export default spec;
