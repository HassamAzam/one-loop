/**
 * src/lib/worktrees.ts — one git worktree per ticket + a port lease per dev
 * worker. The port pool (8000/8001/8002 locally, 8100-8102 on the server) is
 * the real dev concurrency limit — that's why devloop caps at 3.
 *
 * Cleanup is merge-triggered, not success-triggered: the worktree survives
 * In Review so QA-issue fix cycles reuse it (branch, node_modules intact);
 * the reaper removes it only after the human merges (or the MR is closed).
 * Because leases derive from ports.json + `git worktree list` + GitLab MRs,
 * `rm -rf state/` is safe at any time.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from '../config.js';
import { findTicketMr } from './gitlab.js';
import { logEvent } from './db.js';

const ERP = process.env.ERP_REPO ?? join(homedir(), 'Documents', 'erp');
const WT = process.env.WT_ROOT ?? join(homedir(), 'Documents', 'one-loop-worktrees');

/**
 * Bot identity for everything the fleet produces.
 *
 * Two separate things decide "who did this" on GitLab, and both must point at
 * the bot or the work still looks like Hassam's:
 *   1. the PUSHER  — whoever owns the token in GITLAB_TOKEN (use a project
 *      access token; GitLab creates a project_<id>_bot_<hash> user for it)
 *   2. the AUTHOR  — git's user.name/user.email at commit time, which without
 *      this would silently inherit Hassam's ~/.gitconfig
 * Set per worktree rather than globally so nothing about his own git setup
 * changes. GIT_AUTHOR_EMAIL should be the bot's @noreply address so GitLab
 * links the commits to the bot user rather than leaving them unattributed.
 */
const BRANCH_PREFIX = process.env.ONELOOP_BRANCH_PREFIX ?? 'oneloop';
const GIT_AUTHOR_NAME = process.env.ONELOOP_GIT_AUTHOR_NAME ?? 'One Loop';
const GIT_AUTHOR_EMAIL = process.env.ONELOOP_GIT_AUTHOR_EMAIL ?? '';
const PORTS_FILE = join(ROOT, 'state', 'ports.json');
const POOL = (process.env.PORT_POOL ?? '8000,8001,8002').split(',').map(Number);

type Leases = Record<string, { iid: number; leasedAt: string }>;

function readLeases(): Leases {
  return existsSync(PORTS_FILE) ? (JSON.parse(readFileSync(PORTS_FILE, 'utf8')) as Leases) : {};
}
function writeLeases(l: Leases): void {
  mkdirSync(dirname(PORTS_FILE), { recursive: true });
  writeFileSync(PORTS_FILE, JSON.stringify(l, null, 2));
}

function git(args: string[], opts: { cwd?: string } = {}): string {
  return execFileSync('git', ['-C', ERP, ...args], { encoding: 'utf8', ...opts });
}

export interface WorktreeLease { dir: string; port: number; branch: string }

/**
 * Lease (or re-attach to) the worktree for a ticket. Base branch follows the
 * Minor/Major rule decided by the caller: Minor -> origin/stage, Major -> origin/dev.
 * Idempotent: an existing worktree/branch is reused, never recreated.
 */
export function leaseWorktree(iid: number, slug: string, base: 'dev' | 'stage'): WorktreeLease {
  const leases = readLeases();
  const existing = Object.entries(leases).find(([, v]) => v.iid === iid);
  const port = existing
    ? Number(existing[0])
    : POOL.find((p) => !leases[p]);
  if (!port) throw new Error('no free port lease (dev concurrency exhausted)');
  leases[port] = { iid, leasedAt: leases[port]?.iid === iid ? leases[port].leasedAt : new Date().toISOString() };
  writeLeases(leases);

  const dir = join(WT, `ticket-${iid}`);
  // Bot namespace, not a human's. Everything the fleet produces should be
  // attributable to the fleet at a glance — in the branch list, in `git log`,
  // and in the MR author column. git-guard allows oneloop/<ticket> already.
  const branch = `${BRANCH_PREFIX}/ticket-${iid}-${slug}`;
  if (!existsSync(dir)) {
    mkdirSync(WT, { recursive: true });
    git(['fetch', 'origin', base]);
    const branchExists = (() => {
      try { git(['rev-parse', '--verify', `refs/heads/${branch}`]); return true; } catch { return false; }
    })();
    if (branchExists) {
      git(['worktree', 'add', dir, branch]);
    } else {
      git(['worktree', 'add', '-b', branch, dir, `origin/${base}`]);
    }
    // Author every commit as the bot, scoped to this worktree only. Without
    // this, commits inherit ~/.gitconfig and land under Hassam's name even
    // though a bot token pushed them.
    try {
      execFileSync('git', ['-C', dir, 'config', 'user.name', GIT_AUTHOR_NAME]);
      if (GIT_AUTHOR_EMAIL) {
        execFileSync('git', ['-C', dir, 'config', 'user.email', GIT_AUTHOR_EMAIL]);
      } else {
        logEvent({
          loop: 'supervisor', ticket: iid, event: 'git_identity_incomplete',
          detail: 'ONELOOP_GIT_AUTHOR_EMAIL unset — commits will carry the bot ' +
            'name but the machine default email, so GitLab cannot attribute them ' +
            'to the bot user. Set it to the project access token bot address.',
        });
      }
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'git_identity_failed', detail: String(e) });
    }

    // Own node_modules per worktree — the ERP dev server needs it.
    try {
      execFileSync('npm', ['ci'], { cwd: dir, stdio: 'inherit' });
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'worktree_npm_ci_failed', detail: String(e) });
    }
  }
  return { dir, port, branch };
}

/** Release the port lease held for a ticket (worktree may outlive the lease). */
export function releasePort(iid: number): void {
  const leases = readLeases();
  let changed = false;
  for (const [port, v] of Object.entries(leases)) {
    if (v.iid === iid) { delete leases[port]; changed = true; }
  }
  if (changed) writeLeases(leases);
}

/**
 * Every 30 min (scheduled by the supervisor): for each ticket-* worktree, ask
 * GitLab for the MR on its branch; if merged or closed, remove the worktree,
 * prune, delete the LOCAL branch (remote survives), and release the port.
 */
export async function reapMergedWorktrees(): Promise<void> {
  if (!existsSync(WT)) return;
  for (const entry of readdirSync(WT)) {
    const m = /^ticket-(\d+)$/.exec(entry);
    if (!m) continue;
    const iid = Number(m[1]);
    const dir = join(WT, entry);
    let mr;
    try {
      mr = await findTicketMr(iid);
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'reap_lookup_failed', detail: String(e) });
      continue;
    }
    if (!mr || (mr.state !== 'merged' && mr.state !== 'closed')) continue;
    try {
      git(['worktree', 'remove', '--force', dir]);
      git(['worktree', 'prune']);
      try { git(['branch', '-D', mr.source_branch]); } catch { /* already gone */ }
      releasePort(iid);
      logEvent({
        loop: 'supervisor', ticket: iid, event: 'worktree_reaped',
        detail: JSON.stringify({ branch: mr.source_branch, mrState: mr.state }),
      });
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'reap_failed', detail: String(e) });
    }
  }
}
