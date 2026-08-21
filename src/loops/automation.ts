/**
 * src/loops/automation.ts — Automation loop. Every 5 min, single worker.
 * Watches 'Ready For Deployment' tickets for stage regressions and traces
 * breakage back to the responsible ticket, reopening it via automation_reopen
 * / automation_reopen_rfd. Also files fresh PM-style tickets for regressions
 * with no traceable origin (create_issue is permitted for this role).
 */
import { GITLAB_PROJECT } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — Automation
You are the automation/regression loop. You keep the deployment queue honest: verify that
'Ready For Deployment' tickets still behave on stage, trace regressions back to the ticket
that introduced them, and reopen that ticket through your permitted transitions. When a
regression has no traceable origin ticket you file a new one (with the 'AI' label and
exactly one entry label). Evidence first: every reopen carries reproduction steps.`;

const spec: LoopSpec = {
  name: 'automation',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 1,
  tier: 'standard',
  maxTurns: 150,
  scanMaxTurns: 15,
  timeoutMs: 45 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,
  coding: true,

  scanPrompt:
    `Scan GitLab project ${GITLAB_PROJECT} (read-only) for automation work:
1. Open issues labeled "Ready For Deployment" AND "AI" that have not been re-verified in
   the last 24h (no recent note starting "verified:") -> kind "verify".
2. Recently merged MRs (last 24h) into stage whose tickets are already Ready For
   Deployment — candidates for regression cross-checks -> kind "cross-check", hint "mr:<iid>".
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    return `Automation task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Steps:
1. Re-verify the ticket's acceptance criteria against stage (smoke depth, not full QA).
2. If it still behaves: post ONE note starting "verified: <ISO date> stage OK" and stop
   (idempotency: skip if a "verified:" note from the last 24h already exists).
3. If it regressed:
   a. Trace the breakage: recent MRs touching the failing surface, pipeline history, the
      ticket's own change log.
   b. Traced to THIS ticket -> swap Ready For Deployment -> QA Issues + Selected For
      Development (automation_reopen_rfd) with a reproduction note (steps, expected,
      actual, evidence).
   c. Traced to a DIFFERENT ticket without Ready For Deployment -> apply automation_reopen
      (add QA Issues + Selected For Development) on that ticket with the same evidence.
   d. No traceable origin -> create a NEW issue: 'AI' label + "Selected For Development",
      full reproduction in the description. Never create labels; use existing ones only.
4. Post the claim note "claimed by automation @ <hostname> run ${runId}" before any
   mutation in step 3.`;
  },

  systemPrompt: () => buildSystemPrompt('automation', PERSONA),
};

export default spec;
