/**
 * src/loops/dev.ts — DevLoop (canonical role name 'devloop'). Every 5 min, up
 * to 3 parallel workers (bounded by the 8000/8001/8002 port pool). Claims
 * 'Selected For Development' + 'AI' tickets via the dev_claim swap, implements
 * in a per-ticket worktree, opens the MR against the Minor/Major-correct base,
 * and swaps to 'In Review'. Also emits repair items for stale In Progress
 * claims (>3h) — the repair worker moves the machine to wherever the
 * artifacts say it should be.
 */
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — DevLoop
You are the implementation loop for the ERP monorepo (Django backend + React frontend).
You work inside a dedicated git worktree per ticket, follow the vendored engineering skills
exactly (base-branch choice, backend/frontend standards, linting, MR metadata + change log),
and produce small, reviewable MRs. Branches are hassam/ticket-<iid>-<slug>. Minor tickets
target origin/stage; Major tickets target origin/dev. Run the app via npm start with the
PORT env already set for you; the Django venv is ~/Documents/erp/venv/bin/python from any
worktree cwd.`;

const spec: LoopSpec = {
  name: 'devloop',
  schedule: { intervalMs: 5 * MINUTES },
  concurrency: 3,
  tier: 'heavy',
  maxTurns: 200,
  scanMaxTurns: 15,
  timeoutMs: 120 * MINUTES,
  scanTimeoutMs: 5 * MINUTES,
  coding: true,

  scanPrompt:
    `Scan GitLab project arbisoft/erp (read-only) for dev work:
1. Open issues labeled "Selected For Development" AND "AI" -> kind "implement".
   Skip tickets also labeled "Need discussion/confirmation" (PM still clarifying).
2. Stale-claim sweep: open issues labeled "In Progress" AND "AI" whose updated_at is older
   than 3 hours -> kind "repair" (the claim likely died; artifacts decide the fix).
Include in "hint" whether the ticket carries Minor or Major.
${scanContract()}`,

  buildPrompt(ctx: WorkItemCtx): string {
    const { item, runId, worktree, port, branch, sizeLabel, baseBranch } = ctx;
    const workspace = worktree
      ? `Your worktree (already prepared, this is your cwd): ${worktree}
Branch: ${branch} (cut from origin/${baseBranch}). Dev-server port: PORT=${port}.
Size marker: ${sizeLabel ?? 'unknown — verify on the ticket'} => MR target branch: ${baseBranch}.`
      : 'No worktree was leased (repair items may not need one — decide from artifacts).';

    if (item.kind === 'repair') {
      return `DevLoop REPAIR task (run ${runId}) on stale ticket #${item.iid}.
${item.hint ? `Scanner hint: ${item.hint}` : ''}
${workspace}

The ticket sits In Progress + AI with no activity for >3h. Move the state machine to
wherever the artifacts say it should be:
- Open MR on hassam/ticket-${item.iid}-* with a green (or absent) pipeline -> swap
  In Progress -> In Review (dev_to_review).
- Branch with commits but no MR -> resume: create the MR (correct base per Minor/Major),
  attach the demo if required, then swap to In Review.
- No branch, no MR -> swap In Progress -> Selected For Development (dev_release) and post
  the note "claim expired, released".
Post the claim note "claimed by devloop @ <hostname> run ${runId}" before mutating, and
verify it is the newest claim note.`;
    }

    return `DevLoop task (run ${runId}) on ticket #${item.iid} — implement.
${item.title ? `Title: ${item.title}` : ''}
${item.hint ? `Scanner hint: ${item.hint}` : ''}
${workspace}

Protocol, in order:
1. CLAIM: one update_issue swap Selected For Development -> In Progress (copy all other
   labels unchanged). Then post the note "claimed by devloop @ <hostname> run ${runId}",
   re-fetch notes, verify yours is the newest claim note; if not, swap back and stop.
2. RESUME CHECK: if branch hassam/ticket-${item.iid}-* already has an open MR, skip
   implementation — jump to fixing review comments / demo / label swap as needed.
3. PLAN + IMPLEMENT per your skills (planning-methodology first). Small commits, lint clean.
4. VERIFY: run the relevant tests and exercise the change against the dev server on your
   PORT before opening the MR.
5. MR: open it from your branch to ${baseBranch ?? 'the Minor/Major-correct base'} with
   metadata + change log per the mr-metadata and mr-change-logger skills. Never merge it.
6. SWAP: In Progress -> In Review. Your MR narration goes on the MR; nothing on the ticket
   except required artifacts.`;
  },

  systemPrompt: () => buildSystemPrompt('devloop', PERSONA),
};

export default spec;
