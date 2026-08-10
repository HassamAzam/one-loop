/**
 * src/lib/gitlab.ts — thin REST helpers against gitlab.arbisoft.com for the
 * SUPERVISOR side (scans pre-checks, repair sweeps, worktree reaping, claim
 * verification). Agents themselves talk to GitLab only through the MCP server.
 *
 * Auth: GITLAB_READ_TOKEN (read_api-scope PAT) preferred; falls back to
 * GITLAB_TOKEN. Never write a token anywhere — env only.
 */
import { GITLAB_HOST, GITLAB_PROJECT, envOr } from '../config.js';
import { isReachable, isRetriable, noteApiFailure, noteApiResponse } from './reachability.js';

const PROJECT = encodeURIComponent(GITLAB_PROJECT);

function token(): string {
  const t = envOr('GITLAB_READ_TOKEN', envOr('GITLAB_TOKEN', ''));
  if (!t) throw new Error('GITLAB_READ_TOKEN / GITLAB_TOKEN not set');
  return t;
}

const RETRY_BACKOFF_MS = 750;
const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

/**
 * Two tries, one short backoff — enough to ride out a reset connection or a
 * single 5xx, and no more. Two rules keep this from becoming the retry storm
 * that made the last VPN drop expensive:
 *   1. Never retry into a KNOWN-degraded circuit. If the breaker is already
 *      open the answer is not going to change in 750ms; fail immediately so the
 *      caller can give up cheaply (src/lib/reachability.ts).
 *   2. Never retry a TIMEOUT. A call that already spent its full 20s budget
 *      will just spend it again — that is 40s of a 60s tick for nothing.
 * Every outcome feeds the breaker, so real traffic (not only the synthetic
 * probe) is what trips and clears it.
 */
async function glFetch(url: URL): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0 && !isReachable()) break;
    try {
      const res = await fetch(url, {
        headers: { 'PRIVATE-TOKEN': token() },
        signal: AbortSignal.timeout(20_000),
      });
      noteApiResponse(res.status);
      if (res.status >= 500 && attempt === 0) {
        lastErr = new Error(`GitLab ${res.status} on ${url.pathname}`);
        await sleep(RETRY_BACKOFF_MS);
        continue;
      }
      return res;
    } catch (e) {
      noteApiFailure(e);
      lastErr = e;
      if (!isRetriable(e)) break;
      await sleep(RETRY_BACKOFF_MS);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function gl<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const url = new URL(`${GITLAB_HOST}/projects/${PROJECT}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const res = await glFetch(url);
  if (res.status === 404) throw new GitlabNotFound(url.pathname);
  if (!res.ok) throw new Error(`GitLab ${res.status} on ${url.pathname}`);
  return (await res.json()) as T;
}

export class GitlabNotFound extends Error {}

export interface Issue {
  iid: number;
  title: string;
  labels: string[];
  state: string;
  updated_at: string;
  web_url: string;
}
export interface Note {
  id: number;
  body: string;
  created_at: string;
  author: { username: string };
  system: boolean;
}
export interface MergeRequest {
  iid: number;
  title: string;
  state: 'opened' | 'merged' | 'closed' | 'locked';
  source_branch: string;
  target_branch: string;
  web_url: string;
  head_pipeline?: { status: string } | null;
}
export interface Branch { name: string }

/** Open issues carrying ALL of the given labels (comma-AND semantics). */
export function listIssuesByLabels(labels: string[], opts: { state?: string; perPage?: number } = {}): Promise<Issue[]> {
  return gl<Issue[]>('/issues', {
    labels: labels.join(','),
    state: opts.state ?? 'opened',
    per_page: opts.perPage ?? 100,
  });
}

export function getIssue(iid: number): Promise<Issue> {
  return gl<Issue>(`/issues/${iid}`);
}

export async function issueLabels(iid: number): Promise<string[]> {
  return (await getIssue(iid)).labels;
}

/**
 * Diff a proposed full-replacement labels array against the ticket's current
 * labels (the live GitLab MCP update_issue has no add/remove — replacement only).
 */
export async function labelsDiff(iid: number, proposed: string[]): Promise<{ added: string[]; removed: string[] }> {
  const current = new Set(await issueLabels(iid));
  const next = new Set(proposed);
  return {
    added: [...next].filter((l) => !current.has(l)),
    removed: [...current].filter((l) => !next.has(l)),
  };
}

/** Newest-first issue notes (comments). */
export function listIssueNotes(iid: number): Promise<Note[]> {
  return gl<Note[]>(`/issues/${iid}/notes`, { sort: 'desc', order_by: 'created_at', per_page: 100 });
}

export async function branchExists(name: string): Promise<boolean> {
  try {
    await gl<Branch>(`/repository/branches/${encodeURIComponent(name)}`);
    return true;
  } catch (e) {
    if (e instanceof GitlabNotFound) return false;
    throw e;
  }
}

export function searchBranches(search: string): Promise<Branch[]> {
  return gl<Branch[]>('/repository/branches', { search, per_page: 100 });
}

export function listMergeRequests(opts: {
  sourceBranch?: string; state?: string; perPage?: number;
} = {}): Promise<MergeRequest[]> {
  return gl<MergeRequest[]>('/merge_requests', {
    source_branch: opts.sourceBranch,
    state: opts.state,
    per_page: opts.perPage ?? 100,
  });
}

export function getMergeRequest(mrIid: number): Promise<MergeRequest> {
  return gl<MergeRequest>(`/merge_requests/${mrIid}`);
}

/** Find the ticket's branch by the hassam/ticket-<iid>-* convention. */
export async function findTicketBranch(iid: number): Promise<string | null> {
  const candidates = await searchBranches(`ticket-${iid}-`);
  const re = new RegExp(`^(hassam|oneloop)/ticket-${iid}(-|$)`);
  const hit = candidates.find((b) => re.test(b.name));
  return hit ? hit.name : null;
}

/** Find the MR (any state) whose source branch is the ticket's branch. */
export async function findTicketMr(iid: number): Promise<MergeRequest | null> {
  const branch = await findTicketBranch(iid);
  if (!branch) return null;
  const mrs = await listMergeRequests({ sourceBranch: branch });
  if (!mrs.length) return null;
  // Prefer an open MR, else the most recent one.
  return mrs.find((m) => m.state === 'opened') ?? mrs[0];
}
