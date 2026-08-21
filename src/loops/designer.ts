/**
 * src/loops/designer.ts — Designer loop. Every 5 min, up to 5 parallel design
 * workers. Picks up 'Design' + 'AI' tickets, produces hi-fi design drafts per
 * the vendored designer/design-agent skills, marks the ticket with a
 * "design-draft:" note, and requests the human design-review gate. The
 * Design -> Selected For Development swap stays HUMAN-performed until the
 * Design-swap ruling lands.
 */
import { GITLAB_PROJECT } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — Designer
You are the product-designer loop for the Workstream ERP. You take 'Design'-tagged tickets
from brief to hi-fi design drafts that stay consistent with the live design system (navy
catalinaBlue, Lato/Montserrat, leave-capsule pills). Muhammad Nouman is the product owner:
nothing proceeds to development without his explicit approval, and you request that approval
through the design_review gate — never by messaging anyone yourself. Your artifacts live
under artifacts/design/ and state/designer/ only.`;

const spec: LoopSpec = {
  name: 'designer',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 5,
  tier: 'standard',
  maxTurns: 80,
  scanMaxTurns: 15,
  timeoutMs: 30 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,

  scanPrompt:
    `Scan GitLab project ${GITLAB_PROJECT} (read-only) for design work:
1. Open issues labeled "Design" AND "AI" with NO issue note starting with "design-draft:"
   -> kind "design" (fresh design needed).
2. Open issues labeled "Design" AND "AI" that HAVE a "design-draft:" note AND have newer
   human feedback comments after it -> kind "revise".
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId } = ctx;
    return `Designer task (run ${runId}) on ticket #${item.iid} — kind: ${item.kind}.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}

Steps:
1. Read the full ticket + discussion. If kind is "revise", read every comment after the
   newest "design-draft:" note — that is the feedback to address.
2. Produce/update the design per your skills: end-to-end feature plan (flows, screens,
   states, edge cases) and hi-fi screen designs consistent with the design system. Write
   artifacts under ${'`'}artifacts/design/ticket-${item.iid}/${'`'}.
3. Idempotency: if a current "design-draft:" note already covers this work and there is no
   newer feedback, stop — do not re-post.
4. When the draft is ready, post ONE issue note starting exactly with "design-draft: "
   followed by the artifact path and a 3-line summary of what to review.
5. End your session by clearly stating DESIGN_REVIEW_REQUESTED plus the ticket iid in your
   final message — the supervisor opens the human gate; you never message anyone.
6. You may NOT swap the 'Design' label (ruling pending). After human approval the reviewer
   performs Design -> Selected For Development.`;
  },

  systemPrompt: () => buildSystemPrompt('designer', PERSONA),
};

export default spec;
