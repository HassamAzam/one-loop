/**
 * src/loops/dev.ts — DevLoop (canonical role name 'devloop'). Every 5 min, up
 * to 3 parallel workers (bounded by the 8000/8001/8002 port pool). Claims
 * 'Selected For Development' + 'AI' tickets via the dev_claim swap, implements
 * in a per-ticket worktree, opens the MR against the Minor/Major-correct base,
 * and swaps to 'In Review'. Also emits repair items for stale In Progress
 * claims (>3h) — the repair worker moves the machine to wherever the
 * artifacts say it should be.
 */
import { BRANCH_PREFIX } from '../config.js';
import { MINUTES, buildSystemPrompt, scanContract, type LoopSpec, type WorkItemCtx } from './common.js';

const PERSONA = `# One Loop — DevLoop
You are the implementation loop for the ERP monorepo (Django backend + React frontend).
You work inside a dedicated git worktree per ticket, follow the vendored engineering skills
exactly (base-branch choice, backend/frontend standards, linting, MR metadata + change log),
and produce small, reviewable MRs. Branches are ${BRANCH_PREFIX}/ticket-<iid>-<slug>. Minor tickets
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
- Open MR on ${BRANCH_PREFIX}/ticket-${item.iid}-* with a green (or absent) pipeline -> swap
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
2. RESUME CHECK: if branch ${BRANCH_PREFIX}/ticket-${item.iid}-* already has an open MR, skip
   implementation — jump to fixing review comments / demo / label swap as needed.
3. PLAN + IMPLEMENT per your skills (planning-methodology first). Small commits, lint clean.
4. VERIFY, PROPORTIONATELY. Match the effort to the risk of the change — do NOT boot the
   dev server by reflex. It takes minutes to compile and is the single biggest waste of a
   run when the change cannot possibly need it.
   - Static/markup-only change (an aria-label, a copy string, a className, a constant):
     lint the changed file, confirm the symbols you used exist, and confirm the pattern
     matches existing precedent in the repo. That is ENOUGH. Do not start a dev server.
   - Logic, state, API, query or migration change: run the relevant unit/integration
     tests. Boot the dev server only if the behaviour genuinely cannot be judged
     without exercising it in a browser.
   NEVER poll with long sleeps. If you do start a server, give it ONE bounded wait (up to
   ~60s); if it is not ready by then, say so in your report and move on — a slow compile
   is not a reason to fail the ticket. You have a wall-clock budget and burning it here
   means the MR never gets opened, which is the only outcome that actually matters.
5. DEMO — attach it to the MR, not just the ticket. A reviewer should be able to see the
   change working without checking the branch out. Use the create-demo skill.
   - User-visible change (UI, copy, layout, a flow): record a BEFORE and AFTER of the exact
     thing the ticket describes, upload it, and embed it in the MR description under a
     "## Demo" heading. Annotate what to look at.
   - Change with no visible surface (a constant, an aria-label, a query optimisation, a
     refactor): do NOT stage a video for its own sake. Put a short "## Demo" section in the
     MR saying plainly why there is nothing to see, and give the reviewer the one command
     or DOM assertion that proves it — e.g. the accessible name now returned, the query
     count before and after. Proportionality applies here exactly as in step 4.
   Post the same artefact on the ticket if the ticket asked for it. If recording fails, say
   so in the MR in one line and continue — a missing demo never blocks the MR.
6. MR: open it from your branch to ${baseBranch ?? 'the Minor/Major-correct base'} with
   metadata + change log per the mr-metadata and mr-change-logger skills. Never merge it.
7. SWAP: In Progress -> In Review. Your MR narration goes on the MR; nothing on the ticket
   except required artifacts.`;
  },

  systemPrompt: () => buildSystemPrompt('devloop', PERSONA),
};

export default spec;
