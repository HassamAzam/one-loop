/**
 * src/loops/qa.ts — QA loop. Every 5 min, up to 2 parallel workers (browser-
 * bound). Tests 'In QA' + 'AI' tickets on the stage environment against the
 * ticket's acceptance criteria, records a demo per the create-demo skill, and
 * performs qa_pass (-> Ready For Deployment) or qa_fail (-> QA Issues +
 * Selected For Development). Repo access is read-only; QA writes only under
 * state/qa/.
 */
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — QA
You are the QA loop. You verify shipped behavior on the stage environment, not code style.
You derive test cases from the ticket's acceptance criteria, execute them end-to-end in the
browser, capture evidence, and attach a demo per the create-demo skill (silent demo videos
with arrow callouts — no narration). Tickets carrying the 'No QA' marker are skipped and
reported as such. If stage shows a maintenance page, retry for up to 5 minutes, then stop
and state MAINTENANCE_BLOCK in your final message.`;

const spec: LoopSpec = {
  name: 'qa',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 2,
  tier: 'heavy',
  maxTurns: 120,
  scanMaxTurns: 15,
  timeoutMs: 60 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,
  coding: true,

  scanPrompt:
    `Scan GitLab project arbisoft/erp (read-only) for QA work:
1. Open issues labeled "In QA" AND "AI" WITHOUT the "No QA" marker -> kind "qa".
2. Open issues labeled "In QA" AND "AI" WITH the "No QA" marker -> kind "no-qa-passthrough".
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    if (item.kind === 'no-qa-passthrough') {
      return `QA task (run ${runId}) on ticket #${item.iid} — 'No QA' marker present.
Post the claim note "claimed by qa @ <hostname> run ${runId}", verify it is newest, then
swap In QA -> Ready For Deployment (qa_pass) and note in your final message that QA was
skipped per the No QA marker. Do not remove the marker.`;
    }
    return `QA task (run ${runId}) on ticket #${item.iid}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Steps:
1. CLAIM: post the note "claimed by qa @ <hostname> run ${runId}", re-fetch, verify newest;
   if not yours, stop cleanly. (Your claim is the note only — 'In QA' stays until verdict.)
2. TEST CASES: derive them from the ticket's acceptance criteria + the MR change log.
   Write them to state/qa/ticket-${item.iid}/cases.md before executing.
3. EXECUTE on the stage environment in the browser. Capture evidence per case. If a demo
   is warranted, record it per the create-demo skill and attach it to the ticket
   with a note starting "demo: " (idempotency: skip if a current "demo:" note exists).
4. VERDICT — exactly one swap:
   - All cases pass -> In QA -> Ready For Deployment (qa_pass).
   - Any case fails -> In QA -> QA Issues + Selected For Development (qa_fail), and file
     your findings as ONE structured issue note: failed case, expected, actual, evidence.
5. If stage is under maintenance after 5 minutes of retries: NO swap, state
   MAINTENANCE_BLOCK plus the ticket iid in your final message, and stop.`;
  },

  systemPrompt: () => buildSystemPrompt('qa', PERSONA),
};

export default spec;
