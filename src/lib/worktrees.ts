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
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ROOT, envOr, envPath, BASE_BRANCH, BRANCH_PREFIX } from '../config.js';
import { findTicketMr } from './gitlab.js';
import { logEvent } from './db.js';

const ERP = envPath('ERP_REPO', join(homedir(), 'Documents', 'workstreamai'));
const WT = envPath('WT_ROOT', join(homedir(), 'Documents', 'one-loop-worktrees'));

/**
 * Local-dev seeding.
 *
 * The sandbox repo is a content clone of arbisoft/erp, so the code is
 * identical — but everything a checkout needs to actually RUN is gitignored
 * and therefore absent: the virtualenv, node_modules, hrdb/local_settings.py,
 * frontend/src/constants/config.js. A worktree without them cannot run a
 * single test, and a dev agent that cannot run tests writes code it cannot
 * verify. So each new worktree borrows them from a repo that is already set
 * up on this machine (SEED_FROM, normally the real ~/Documents/erp).
 *
 * Links for the heavy, read-mostly directories; copies for the small config
 * files, because a worktree editing a symlinked settings file would edit the
 * seed repo's own settings. Every entry is optional: a missing seed just
 * means that convenience is unavailable, never a failed lease.
 */
const SEED_FROM = envPath('ONELOOP_SEED_FROM', join(homedir(), 'Documents', 'erp'));
const SEED_LINKS = envOr('ONELOOP_SEED_LINKS', 'venv,node_modules')
  .split(',').map((s) => s.trim()).filter(Boolean);
const SEED_COPIES = envOr('ONELOOP_SEED_COPIES', 'hrdb/local_settings.py,frontend/src/constants/config.js')
  .split(',').map((s) => s.trim()).filter(Boolean);

/** Refuse seed paths that climb out of the seed repo or the worktree. */
function insideRepo(root: string, rel: string): string | null {
  const abs = resolve(root, rel);
  return abs === root || abs.startsWith(`${root}/`) ? abs : null;
}

function seedWorktree(dir: string, iid: number): { linkedNodeModules: boolean } {
  let linkedNodeModules = false;
  // Django's LOG_ROOT is BASE_DIR/../logs — a SIBLING of the checkout, not part
  // of it. In ~/Documents/erp that directory happens to exist; under the
  // worktree root it does not, and its absence makes `manage.py check` (and so
  // every test run) die with "Unable to configure handler 'costingLogFile'" —
  // a message that names logging and says nothing about a missing directory.
  try {
    mkdirSync(join(dirname(dir), 'logs'), { recursive: true });
  } catch (e) {
    logEvent({ loop: 'supervisor', ticket: iid, event: 'worktree_seed_failed', detail: `logs dir: ${String(e).slice(0, 200)}` });
  }
  if (!existsSync(SEED_FROM)) return { linkedNodeModules };
  for (const rel of SEED_LINKS) {
    const src = insideRepo(SEED_FROM, rel);
    const dest = insideRepo(dir, rel);
    if (!src || !dest || !existsSync(src)) continue;
    try {
      if (existsSync(dest) || lstatSync(dest, { throwIfNoEntry: false })) continue;
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(src, dest);
      if (rel === 'node_modules') linkedNodeModules = true;
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'worktree_seed_failed', detail: `${rel}: ${String(e).slice(0, 200)}` });
    }
  }
  for (const rel of SEED_COPIES) {
    const src = insideRepo(SEED_FROM, rel);
    const dest = insideRepo(dir, rel);
    if (!src || !dest || !existsSync(src) || existsSync(dest)) continue;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    } catch (e) {
      logEvent({ loop: 'supervisor', ticket: iid, event: 'worktree_seed_failed', detail: `${rel}: ${String(e).slice(0, 200)}` });
    }
  }
  return { linkedNodeModules };
}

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

const GIT_AUTHOR_NAME = envOr('ONELOOP_GIT_AUTHOR_NAME', 'One Loop');
const GIT_AUTHOR_EMAIL = envOr('ONELOOP_GIT_AUTHOR_EMAIL', '');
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
 * Lease (or re-attach to) the worktree for a ticket. The base branch is the
 * caller's, defaulting to config/branching.json's `base` — in this repo every
 * ticket is cut from dev and promoted dev -> stage -> master afterwards.
 * Idempotent: an existing worktree/branch is reused, never recreated.
 */
export function leaseWorktree(iid: number, slug: string, base: string = BASE_BRANCH): WorktreeLease {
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

    // Borrow the local-dev bits git does not carry (venv, node_modules,
    // local_settings.py, frontend config.js) from the already-set-up repo.
    const { linkedNodeModules } = seedWorktree(dir, iid);

    // Only pay for an install when the seed did not provide one. `npm ci` on
    // this codebase is minutes of wall clock per ticket, and it was being paid
    // every single lease.
    if (!linkedNodeModules && !existsSync(join(dir, 'node_modules'))) {
      try {
        execFileSync('npm', ['ci'], { cwd: dir, stdio: 'inherit' });
      } catch (e) {
        logEvent({ loop: 'supervisor', ticket: iid, event: 'worktree_npm_ci_failed', detail: String(e) });
      }
    }
  }
  return { dir, port, branch };
}

/**
 * Can a devloop worker for this ticket get a port right now?
 *
 * The port pool IS the dev concurrency limit, and leases are released on MERGE
 * rather than on success (a ticket in review keeps its worktree for the fix
 * cycle). So with the pool full, dispatching a fourth ticket means leasing
 * inside runWorker, throwing `no free port lease`, and logging a worker_error
 * every five minutes for a condition that is not an error at all — it is the
 * limit working. Ask BEFORE spending a session on it.
 */
export function canLeasePort(iid: number): boolean {
  const leases = readLeases();
  if (Object.values(leases).some((v) => v.iid === iid)) return true;   // already holds one
  return POOL.some((p) => !leases[p]);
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
