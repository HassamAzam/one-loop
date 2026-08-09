/**
 * src/lib/claims.ts — claim-swap semantics + artifact-existence checks.
 *
 * The label claim-swap IS the lock. GitLab labels are not compare-and-swap, so
 * three layers close the race:
 *   1. supervisor-level inFlight keyed by loop:iid (see supervisor.ts)
 *   2. the claim-marker note: after swapping, the worker posts
 *      `claimed by <loop> @ <host> run <run-id>`, re-fetches, and verifies the
 *      newest claim note is its own — helpers below build/verify that marker
 *   3. artifact-existence checks before creating anything (branch, MR,
 *      design-draft note, demo note) — every iteration is a resumption,
 *      not a duplication.
 *
 * All functions here are READ-ONLY against GitLab (read_api PAT); the writes
 * (the swap, the note) happen inside the agent session via the MCP server so
 * the guardrail hooks see them.
 */
import { hostname } from 'node:os';
import {
  findTicketBranch, findTicketMr, getIssue, listIssueNotes, type MergeRequest,
} from './gitlab.js';

export const CLAIM_PREFIX = 'claimed by';
export const DESIGN_DRAFT_PREFIX = 'design-draft:';
export const DEMO_PREFIX = 'demo:';
export const RELEASE_NOTE = 'claim expired, released';

/** Exact body the worker must post right after its claim swap. */
export function claimNoteBody(loop: string, runId: string): string {
  return `${CLAIM_PREFIX} ${loop} @ ${hostname()} run ${runId}`;
}

/**
 * True iff the newest claim-marker note on the ticket is OURS.
 * If another worker's claim landed after ours, we lost the race: the caller
 * must swap the label back and exit clean.
 */
export async function verifyClaim(iid: number, loop: string, runId: string): Promise<boolean> {
  const notes = await listIssueNotes(iid); // newest-first
  const newestClaim = notes.find((n) => !n.system && n.body.trimStart().startsWith(CLAIM_PREFIX));
  if (!newestClaim) return false;
  return newestClaim.body.trim() === claimNoteBody(loop, runId);
}

export interface ArtifactState {
  branch: string | null;
  mr: MergeRequest | null;
  hasDesignDraft: boolean;
  hasDemo: boolean;
  labels: string[];
  updatedAt: string;
}

/** One snapshot of everything idempotency decisions derive from. */
export async function artifactState(iid: number): Promise<ArtifactState> {
  const [issue, branch, mr, notes] = await Promise.all([
    getIssue(iid),
    findTicketBranch(iid),
    findTicketMr(iid),
    listIssueNotes(iid),
  ]);
  const bodies = notes.filter((n) => !n.system).map((n) => n.body.trimStart());
  return {
    branch,
    mr,
    hasDesignDraft: bodies.some((b) => b.startsWith(DESIGN_DRAFT_PREFIX)),
    hasDemo: bodies.some((b) => b.startsWith(DEMO_PREFIX)),
    labels: issue.labels,
    updatedAt: issue.updated_at,
  };
}

export type RepairAction = 'swap_to_review' | 'resume' | 'release';

/**
 * Stale-claim repair decision: where do the artifacts say the state machine
 * should be? (Used by the devloop repair worker prompt AND available to the
 * supervisor for sanity checks.)
 *   - open MR with green pipeline  -> swap In Progress -> In Review
 *   - branch with commits, no MR   -> resume (create MR, demo, swap)
 *   - nothing                      -> release back to Selected For Development
 */
export function repairActionFor(state: ArtifactState): RepairAction {
  if (state.mr && state.mr.state === 'opened') {
    const pipeline = state.mr.head_pipeline?.status;
    if (!pipeline || pipeline === 'success') return 'swap_to_review';
    return 'resume'; // MR exists but pipeline red/running: keep working it
  }
  if (state.branch) return 'resume';
  return 'release';
}

/** Tickets In Progress + AI whose updated_at is older than staleHours. */
export function isStale(updatedAt: string, staleHours = 3): boolean {
  return Date.now() - Date.parse(updatedAt) > staleHours * 3600_000;
}
