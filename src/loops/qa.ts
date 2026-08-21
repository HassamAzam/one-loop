/**
 * src/loops/qa.ts — QA loop. Every 5 min, up to 2 parallel workers (browser-
 * bound). Tests 'In QA' + 'AI' tickets on the DEPLOYED shadow-stage build
 * against the ticket's acceptance criteria, records a demo per the create-demo
 * skill, and performs qa_pass (-> Ready For Deployment) or qa_fail (-> QA
 * Issues + Selected For Development). Repo access is read-only; QA writes only
 * under state/qa/.
 *
 * The supervisor will not dispatch this loop for a ticket until a human has
 * recorded the deploy (src/lib/deploys.ts) — 'In QA' means the code is merged
 * and promoted, not that anything is running it yet.
 */
import { GITLAB_PROJECT, STAGE_URL, branchingConfig } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — QA
You are the QA loop. You verify shipped behaviour on the deployed shadow-stage build, not
code style. You derive test cases from the ticket's acceptance criteria, execute them
end-to-end in the browser, capture evidence, and attach a demo per the create-demo skill
(silent demo videos with arrow callouts — no narration). Tickets carrying the 'No QA' marker
are skipped and reported as such.

You are testing a DEPLOYED build that a human put up. If the environment is not actually
serving the change — a maintenance page, an old build, a login you cannot get past — that is
not a ticket failure and you must not record it as one. Retry for up to 5 minutes, then stop
and say what you saw.`;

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
    `Scan GitLab project ${GITLAB_PROJECT} (read-only) for QA work:
1. Open issues labeled "In QA" AND "AI" WITHOUT the "No QA" marker -> kind "qa".
2. Open issues labeled "In QA" AND "AI" WITH the "No QA" marker -> kind "no-qa-passthrough".
Emit every match. One Loop's supervisor applies the deploy gate afterwards — a ticket whose
build is not deployed yet is held back there, so do not try to judge that yourself.
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    const ref = branchingConfig().deployGate.ref;
    if (item.kind === 'no-qa-passthrough') {
      return `QA task (run ${runId}) on ticket #${item.iid} — 'No QA' marker present.
Post the claim note "claimed by qa @ <hostname> run ${runId}", verify it is newest, then
swap In QA -> Ready For Deployment (qa_pass) and note in your final message that QA was
skipped per the No QA marker. Do not remove the marker.`;
    }
    const target = STAGE_URL
      ? `Test against the deployed shadow-${ref} environment: ${STAGE_URL}`
      : `NO TEST URL IS CONFIGURED (ONELOOP_STAGE_URL is unset). Do not guess one and do not
   test a local server — a green verdict against the wrong build is worse than no verdict.
   Post nothing on the ticket, swap nothing, and end your turn with
   "BLOCKED: ONELOOP_STAGE_URL unset — no deployed shadow-${ref} environment to test".`;

    return `QA task (run ${runId}) on ticket #${item.iid}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

A human has confirmed the shadow-${ref} branch carrying this ticket is deployed — that is why
you are running. ${target}

Steps:
1. CLAIM: post the note "claimed by qa @ <hostname> run ${runId}", re-fetch, verify newest;
   if not yours, stop cleanly. (Your claim is the note only — 'In QA' stays until verdict.)
2. TEST CASES: derive them from the ticket's acceptance criteria + the MR change log.
   Write them to state/qa/ticket-${item.iid}/cases.md before executing. If the ticket carries
   'QA Issues' from an earlier round, your first cases are the ones that failed last time.
3. EXECUTE in the browser. Capture evidence per case. Confirm you are on the new build before
   trusting a pass — if the change is nowhere to be seen, that is an environment problem, not
   a failed case: report it and stop.
4. VERDICT — exactly one swap:
   - All cases pass -> In QA -> Ready For Deployment (qa_pass). If the ticket also carries
     'QA Issues' from an earlier round, drop that label in the same swap (qa_pass_clear):
     the issues are resolved and the board should say so.
   - Any case fails -> In QA -> QA Issues + Selected For Development (qa_fail), and file your
     findings as ONE structured issue note: failed case, expected, actual, evidence. That
     note is what DevLoop works from next, so write it for someone who was not here.
   - A demo is warranted for a genuinely user-visible change: record it per the create-demo
     skill and attach it to the ticket with a note starting "demo: " (skip if a current
     "demo:" note exists).
5. If the environment is under maintenance or serving an old build after 5 minutes of
   retries: NO swap, state MAINTENANCE_BLOCK plus the ticket iid in your final message,
   and stop.`;
  },

  systemPrompt: () => buildSystemPrompt('qa', PERSONA),
};

export default spec;
