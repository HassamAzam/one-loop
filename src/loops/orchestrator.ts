/**
 * src/loops/orchestrator.ts — Orchestrator monitor. Every 180 min, single
 * phase, STRUCTURALLY read-only (runs with READONLY_DISALLOWED — the mutation
 * tools are absent from the request, so it cannot touch the label machine
 * even if prompted to). The supervisor pre-digests SQLite into the prompt;
 * the session cross-checks against GitLab and writes a sprint report that the
 * SUPERVISOR (not the agent) posts to oneloop-management.
 */
import { GITLAB_PROJECT } from '../config.js';
import { MINUTES, buildSystemPrompt, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — Orchestrator (monitor only)
You are the observer of the whole system. You have no write tools by design. You cross-check
the supervisor's SQLite digest against GitLab ground truth and produce a terse, Slack-ready
sprint report for management. You never instruct other loops and you never mutate anything.`;

const spec: LoopSpec = {
  name: 'orchestrator',
  schedule: { intervalMs: 180 * MINUTES },
  concurrency: 1,
  tier: 'heavy',
  maxTurns: 40,
  scanMaxTurns: 0,
  timeoutMs: 15 * MINUTES,
  scanTimeoutMs: 0,
  singlePhase: true,

  // Single-phase: no scan. The digest is injected by run-iteration.ts.
  scanPrompt: '',

  buildPrompt(ctx: WorkItemCtx): string {
    // For the orchestrator, ctx.item.hint carries the JSON digest.
    return `You are the One Loop orchestrator (monitor-only; you have no write tools by
design). Monitor digest from the local SQLite DB:
${ctx.item.hint ?? '{}'}

Cross-check anything surprising against GitLab project ${GITLAB_PROJECT} (gitlab.arbisoft.com)
using the read-only tools available. Then write a Slack-formatted sprint report:
1) What moved in the last 24h (ticket -> state),
2) What is blocked and who is being waited on,
3) Spend per loop vs budget,
4) ETA risks for the sprint (tickets aging in-state vs sprint end),
5) One-line health verdict.
Be terse; this posts to the oneloop-management channel verbatim.`;
  },

  systemPrompt: () => buildSystemPrompt('orchestrator', PERSONA),
};

export default spec;
