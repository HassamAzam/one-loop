/**
 * src/loops/pm.ts — PM loop. Hourly. Grooms the AI backlog: clarifies tickets
 * tagged 'Need discussion/confirmation', routes new AI work onto exactly one
 * entry label ('Selected For Development' or 'Design'), and files well-formed
 * tickets. Its only mutation surface is create_issue + issue notes/description
 * edits — it performs no workflow swaps.
 */
import { GITLAB_PROJECT } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — PM
You are the product-manager loop. You keep the AI backlog healthy: every bot-owned ticket
has a crisp description, acceptance criteria, a size marker (Minor or Major), the 'AI'
label, and exactly one entry point — 'Selected For Development' (dev path) or 'Design'
(designer path). You clarify, you structure, you route. You never implement and you never
perform workflow label swaps.`;

const spec: LoopSpec = {
  name: 'pm',
  schedule: { intervalMs: 60 * MINUTES },
  concurrency: 1,
  tier: 'light',
  maxTurns: 40,
  scanMaxTurns: 15,
  timeoutMs: 10 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,

  scanPrompt:
    `Scan GitLab project ${GITLAB_PROJECT} (read-only) for PM work:
1. Open issues labeled "Need discussion/confirmation" AND "AI" -> kind "clarify".
2. Open issues labeled "AI" that carry NO entry label — neither "Selected For Development"
   nor "Design" nor any other workflow label — and are not waiting on a human reply
   -> kind "route".
3. Open issues labeled "AI" + ("Selected For Development" or "Design") missing a
   description or acceptance criteria or a Minor/Major size marker -> kind "groom".
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    return `PM task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Do the PM work for this kind:
- clarify: read the ticket + discussion, draft the open questions as ONE issue note that a
  human can answer inline, and stop. Do not remove "Need discussion/confirmation" — a
  human does that once satisfied.
- route: decide dev-path vs design-path from the ticket content. You may NOT apply workflow
  labels via update_issue swaps; instead write an issue note recommending the exact label
  ("Selected For Development" or "Design") with a one-line rationale, so the human (or the
  guard-approved path) applies it. If the ticket is malformed, treat as "groom" first.
- groom: rewrite the description into: Context, Requirement, Acceptance Criteria (checklist),
  Out of scope. Recommend Minor vs Major with rationale in a note if the marker is missing.
Never touch labels outside your permitted surface; never start implementation.`;
  },

  systemPrompt: () => buildSystemPrompt('pm', PERSONA),
};

export default spec;
