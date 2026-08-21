/**
 * src/lib/deploy.ts — deploy a ref to the ws-ai-demo box, and PROVE it landed.
 *
 * Shared by both fleets. one-loop deploys 'dev', one-shot deploys 'stage', and
 * neither knows the other exists except through the lock below. The ref is not
 * a parameter of this module's config — it comes from branchingConfig()
 * .deployGate.ref, which already differs per lane, so config/deploy.json stays
 * byte-identical across the two repos and syncs like any other shared code.
 *
 * WHY THIS IS NOT "RUN THE SCRIPT AND CARRY ON"
 * The deploy script has no `set -e`. It restarts the services and prints
 * "Build complete." even when `migrate` failed. So exit code and stdout are
 * not evidence, and a QA agent let loose on that box would test a half-deployed
 * build and report a confident, wrong verdict — the most expensive output this
 * system can produce. Removing the human from the deploy therefore means
 * replacing them with PROOF, not with an assumption:
 *
 *   1. all four supervisor programs RUNNING
 *   2. erp_app's HEAD actually contains the commit we merged
 *   3. the app answers 200
 *   4. zero unapplied migrations   <- the check that catches the silent failure
 *   5. no traceback/critical in the log tail
 *   6. re-read (1) after a settle delay: same PIDs, growing uptime, so a
 *      crash-loop supervisor is quietly restarting cannot pass as healthy
 *
 * Only then is the `deploys` row written, which is what opens the QA gate.
 * The row's writers are now: a human in Slack, the dashboard button, and this
 * module. All three are non-agent — no agent can open its own QA gate.
 *
 * SECURITY. sudo on that box is NOPASSWD, so this module has effective root
 * there. Every element of the command comes from config/deploy.json or from a
 * regex-validated ref/sha. Nothing from a ticket, an MR, an agent's output or
 * a Slack message is ever interpolated into a shell. Treat any change that
 * widens that as a security change.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ROOT, branchingConfig, envOr } from '../config.js';
import { db, logEvent } from './db.js';
import { recordDeploy } from './deploys.js';

const exec = promisify(execFile);

/** Anything reaching a shell must match one of these. No exceptions. */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const WORD_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface DeployConfig {
  enabled: boolean;
  host: string;
  remote: string;
  scriptDir: string;
  script: string;
  repoDir: string;
  venv: string;
  supervisorPrefix: string;
  lockFile: string;
  healthUrl: string;
  hostHeader: string;
  autoDetectPackages: boolean;
  timeoutMs: number;
  rebootGraceMin: number;
  settleMs: number;
  pollMs: number;
  lockTtlMs: number;
}

const DEFAULTS: DeployConfig = {
  enabled: false,
  host: '', remote: 'wsai',
  scriptDir: '/home/erp_user/demo', script: './erp_demo_full_build.sh',
  repoDir: '/home/erp_user/demo/erp_app', venv: '/home/erp_user/demo/erp_venv',
  supervisorPrefix: 'demo_erp', lockFile: '/home/erp_user/demo/.fleet-deploy.lock',
  healthUrl: 'https://127.0.0.1/', hostHeader: '',
  autoDetectPackages: true,
  timeoutMs: 2_100_000, rebootGraceMin: 30, settleMs: 90_000, pollMs: 15_000,
  lockTtlMs: 5_400_000,
};

let cache: DeployConfig | null = null;

export function deployConfig(): DeployConfig {
  if (cache) return cache;
  let raw: Partial<DeployConfig> = {};
  try {
    raw = JSON.parse(readFileSync(resolve(ROOT, 'config/deploy.json'), 'utf8')) as Partial<DeployConfig>;
  } catch { /* absent or hand-edited into invalid JSON — deploys stay disabled */ }
  const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  cache = {
    enabled: raw.enabled === true && envOr('ONELOOP_DEPLOY', '') !== '0',
    host: str(raw.host, DEFAULTS.host),
    remote: str(raw.remote, DEFAULTS.remote),
    scriptDir: str(raw.scriptDir, DEFAULTS.scriptDir),
    script: str(raw.script, DEFAULTS.script),
    repoDir: str(raw.repoDir, DEFAULTS.repoDir),
    venv: str(raw.venv, DEFAULTS.venv),
    supervisorPrefix: str(raw.supervisorPrefix, DEFAULTS.supervisorPrefix),
    lockFile: str(raw.lockFile, DEFAULTS.lockFile),
    healthUrl: str(raw.healthUrl, DEFAULTS.healthUrl),
    hostHeader: str(raw.hostHeader, DEFAULTS.hostHeader),
    autoDetectPackages: raw.autoDetectPackages !== false,
    timeoutMs: num(raw.timeoutMs, DEFAULTS.timeoutMs),
    rebootGraceMin: num(raw.rebootGraceMin, DEFAULTS.rebootGraceMin),
    settleMs: num(raw.settleMs, DEFAULTS.settleMs),
    pollMs: num(raw.pollMs, DEFAULTS.pollMs),
    lockTtlMs: num(raw.lockTtlMs, DEFAULTS.lockTtlMs),
  };
  return cache;
}

/** The branch THIS fleet deploys. Lane A: dev. Lane B: stage. */
export const deployRef = (): string => branchingConfig().deployGate.ref;

/** This fleet's name, used for the cross-lane lock and for attribution. */
export const laneName = (): string =>
  envOr('ONELOOP_FLEET', ROOT.split('/').filter(Boolean).pop() || 'fleet');

export interface ShResult { code: number; stdout: string; stderr: string }

/**
 * One command over ssh. `command` is assembled by THIS module from config and
 * validated tokens — never from anything a model or a ticket produced.
 */
async function sh(command: string, timeoutMs = 60_000): Promise<ShResult> {
  const c = deployConfig();
  try {
    const { stdout, stderr } = await exec('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', c.host, command,
    ], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (e: unknown) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? String(err.message ?? e),
    };
  }
}

export interface Check { name: string; ok: boolean; detail: string }

/**
 * The six proofs. Every one must pass; the caller records nothing otherwise.
 * `sha` is the commit that must be present — normally the merge commit the
 * ticket landed as, so "the box is running my change" is a fact, not a hope.
 */
export async function verifyDeployed(ref: string, sha: string | null): Promise<Check[]> {
  const c = deployConfig();
  const checks: Check[] = [];

  const svc = await sh(`sudo supervisorctl status | grep ${c.supervisorPrefix}`);
  const lines = svc.stdout.trim().split('\n').filter(Boolean);
  const running = lines.filter((l) => /\bRUNNING\b/.test(l));
  checks.push({
    name: 'services running',
    ok: lines.length > 0 && running.length === lines.length,
    detail: `${running.length}/${lines.length} RUNNING`,
  });

  if (sha && SHA_RE.test(sha)) {
    // is-ancestor, not equality: the script pulls a branch TIP, so a later
    // commit that still CONTAINS ours is a correct deploy, not a stale one.
    const anc = await sh(
      `git -C ${c.repoDir} merge-base --is-ancestor ${sha} HEAD && echo YES || echo NO`);
    const head = await sh(`git -C ${c.repoDir} rev-parse --short HEAD`);
    checks.push({
      name: 'HEAD contains the merged commit',
      ok: /YES/.test(anc.stdout),
      detail: `want ${sha.slice(0, 12)} in HEAD=${head.stdout.trim() || '?'}`,
    });
  } else {
    checks.push({ name: 'HEAD contains the merged commit', ok: true, detail: 'no sha supplied — skipped' });
  }

  const hostHdr = c.hostHeader ? `-H "Host: ${c.hostHeader}" ` : '';
  const http = await sh(
    `curl -s -o /dev/null -w "%{http_code}" ${hostHdr}-k --max-time 20 ${c.healthUrl}`);
  checks.push({
    name: 'app answers 200',
    ok: http.stdout.trim() === '200',
    detail: `HTTP ${http.stdout.trim() || 'no response'}`,
  });

  // The one that catches the silent failure: the script has no set -e, so a
  // failed migrate still ends with "Build complete." and healthy services.
  const mig = await sh(
    `sudo -u erp_user bash -c "source ${c.venv}/bin/activate && cd ${c.repoDir} && ` +
    `python manage.py showmigrations --plan | grep -c '^\\[ \\]'"`);
  const unapplied = Number(mig.stdout.trim());
  checks.push({
    name: 'zero unapplied migrations',
    ok: Number.isFinite(unapplied) && unapplied === 0,
    detail: Number.isFinite(unapplied) ? `${unapplied} unapplied` : 'could not read migration state',
  });

  const logs = await sh(
    `sudo tail -40 /home/erp_user/demo/logs/*.log 2>/dev/null | grep -icE "traceback|critical" || true`);
  const hits = Number(logs.stdout.trim());
  checks.push({
    name: 'log tail clean',
    ok: Number.isFinite(hits) && hits === 0,
    detail: Number.isFinite(hits) ? `${hits} traceback/critical lines` : 'log tail unreadable',
  });

  return checks;
}

/** Same PIDs after the settle delay ⇒ not a crash-loop supervisor is restarting. */
async function stablePids(before: string): Promise<Check> {
  const c = deployConfig();
  await new Promise((r) => setTimeout(r, c.settleMs));
  const after = await sh(`sudo supervisorctl status | grep ${c.supervisorPrefix}`);
  const pids = (s: string) => (s.match(/pid (\d+)/g) ?? []).join(',');
  const ok = pids(before) !== '' && pids(before) === pids(after.stdout);
  return {
    name: `pids stable after ${Math.round(c.settleMs / 1000)}s`,
    ok,
    detail: ok ? `unchanged (${pids(after.stdout)})` : `moved: ${pids(before)} -> ${pids(after.stdout)}`,
  };
}

// ------------------------------------------------------------------ the lock

/**
 * One box, one checkout, one database — so only one lane can hold a live QA
 * target. The lock lives ON THE BOX because the box is the contended resource;
 * a lockfile in either repo's state/ would be invisible to the other lane.
 * Written with `set -o noclobber` so creation is atomic.
 */
export async function acquireLock(tag: string): Promise<{ ok: boolean; holder: string }> {
  const c = deployConfig();
  const payload = `${tag} pid=${process.pid} at=${new Date().toISOString()}`;
  const ttlSec = Math.round(c.lockTtlMs / 1000);
  const r = await sh(
    `if [ -f ${c.lockFile} ] && [ $(( $(date +%s) - $(stat -c %Y ${c.lockFile}) )) -gt ${ttlSec} ]; then ` +
    `  rm -f ${c.lockFile}; fi; ` +
    `if ( set -o noclobber; echo "${payload}" > ${c.lockFile} ) 2>/dev/null; then echo ACQUIRED; ` +
    `else echo "HELD:$(cat ${c.lockFile} 2>/dev/null)"; fi`);
  const out = r.stdout.trim();
  return out.startsWith('ACQUIRED')
    ? { ok: true, holder: tag }
    : { ok: false, holder: out.replace(/^HELD:/, '') || 'unknown' };
}

export async function releaseLock(): Promise<void> {
  const c = deployConfig();
  await sh(`rm -f ${c.lockFile}`);
}

// ---------------------------------------------------------------- the deploy

export interface DeployRequest {
  /** Commit that must be live afterwards. Normally the ticket's merge commit. */
  sha?: string | null;
  ticket?: number | null;
  /** Print the exact command and stop. */
  dryRun?: boolean;
  /** Hold the lock after success (the caller's QA still needs the box). */
  keepLock?: boolean;
}

export interface DeployResult {
  ok: boolean;
  ref: string;
  reason: string;
  checks: Check[];
  logPath: string | null;
  command: string;
}

/**
 * Deploy this fleet's ref and verify it. Returns ok:false rather than throwing
 * on every operational failure — the caller (supervisor watcher or one-shot
 * pipeline) turns that into a terminal `deploy_failed` and must NOT dispatch QA.
 */
export async function deployAndVerify(req: DeployRequest = {}): Promise<DeployResult> {
  const c = deployConfig();
  const ref = deployRef();
  const lane = laneName();
  const fail = (reason: string, checks: Check[] = [], command = ''): DeployResult =>
    ({ ok: false, ref, reason, checks, logPath: null, command });

  if (!REF_RE.test(ref)) return fail(`refusing to deploy: ref '${ref}' fails validation`);
  if (!WORD_RE.test(c.remote)) return fail(`refusing to deploy: remote '${c.remote}' fails validation`);
  if (req.sha && !SHA_RE.test(req.sha)) return fail(`refusing to deploy: sha '${req.sha}' fails validation`);
  if (!c.enabled) return fail('deploys are disabled (config/deploy.json enabled=false or ONELOOP_DEPLOY=0)');
  if (!c.host) return fail('no deploy host configured');

  // Packages: default false, opt in only when the ref genuinely changed them.
  // npm install re-resolves to latest (no committed lockfile) and has broken
  // the frontend build before, so speculative `true` is the expensive mistake.
  let fe = 'false';
  let be = 'false';
  if (c.autoDetectPackages) {
    const diff = await sh(
      `cd ${c.repoDir} && sudo -u erp_user git diff --name-only HEAD ${c.remote}/${ref} ` +
      `-- package.json requirements/ 2>/dev/null || true`);
    if (/package\.json/.test(diff.stdout)) fe = 'true';
    if (/requirements\//.test(diff.stdout)) be = 'true';
  }

  const logFile = `/tmp/deploy-${lane}-${ref.replace(/\//g, '-')}.log`;
  const command =
    `cd ${c.scriptDir} && setsid nohup ${c.script} ${ref} ${fe} ${be} ${c.remote} ` +
    `> ${logFile} 2>&1 < /dev/null & echo STARTED $!`;

  if (req.dryRun) {
    return {
      ok: true, ref, reason: 'dry run — nothing was executed',
      checks: [], logPath: logFile,
      command: `ssh ${c.host} '${command}'`,
    };
  }

  // A deploy inside the box's post-reboot window takes roughly twice as long:
  // wazuh-syscheckd runs a full FIM baseline scan on boot and floods the same
  // kernel audit queue the build competes for.
  const up = await sh('awk \'{print int($1/60)}\' /proc/uptime');
  const upMin = Number(up.stdout.trim());
  const budget = Number.isFinite(upMin) && upMin < c.rebootGraceMin ? c.timeoutMs * 2 : c.timeoutMs;

  const lock = await acquireLock(`${lane}:${ref}`);
  if (!lock.ok) {
    return fail(`another lane holds the deploy lock: ${lock.holder}. ` +
      'One box, one live build — wait for it to finish rather than racing it.');
  }

  logEvent({
    loop: 'supervisor', ticket: req.ticket ?? null, event: 'deploy_started',
    detail: JSON.stringify({ lane, ref, remote: c.remote, fe, be, budget_min: Math.round(budget / 60000) }),
  });

  try {
    const start = await sh(command, 60_000);
    if (!/STARTED/.test(start.stdout)) {
      await releaseLock();
      return fail(`could not start the build: ${(start.stderr || start.stdout).slice(0, 300)}`);
    }

    // Poll for the script's own completion marker. The site is DOWN between
    // "stop services" and "start services"; that is the build working, not a
    // failure, so nothing here treats a non-200 during the window as fatal.
    const deadline = Date.now() + budget;
    let finished = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, c.pollMs));
      const tail = await sh(`tail -3 ${logFile} 2>/dev/null || true`, 30_000);
      if (/Build complete\./.test(tail.stdout)) { finished = true; break; }
    }
    if (!finished) {
      await releaseLock();
      return fail(`build did not finish within ${Math.round(budget / 60000)} min — see ${logFile} on the box`);
    }

    // "Build complete." is NOT success. Now prove it.
    const checks = await verifyDeployed(ref, req.sha ?? null);
    const svcBefore = await sh(`sudo supervisorctl status | grep ${c.supervisorPrefix}`);
    checks.push(await stablePids(svcBefore.stdout));

    const bad = checks.filter((k) => !k.ok);
    if (bad.length) {
      await releaseLock();
      logEvent({
        loop: 'supervisor', ticket: req.ticket ?? null, event: 'deploy_failed',
        detail: JSON.stringify({ lane, ref, failed: bad.map((k) => `${k.name}: ${k.detail}`) }).slice(0, 400),
      });
      return { ok: false, ref, checks, logPath: logFile, command,
        reason: `verification failed: ${bad.map((k) => k.name).join(', ')}` };
    }

    // Proven. This is the row that opens the QA gate.
    recordDeploy({ ref, ticket: req.ticket ?? null, actor: lane, source: 'runner-verified' });
    logEvent({
      loop: 'supervisor', ticket: req.ticket ?? null, event: 'deploy_verified',
      detail: JSON.stringify({ lane, ref, sha: req.sha ?? null, checks: checks.length }),
    });
    if (!req.keepLock) await releaseLock();

    const dir = join(ROOT, 'state', 'deploys');
    mkdirSync(dir, { recursive: true });
    const rec = join(dir, `${new Date().toISOString().replace(/:/g, '-')}-${ref.replace(/\//g, '-')}.json`);
    writeFileSync(rec, JSON.stringify({ lane, ref, sha: req.sha ?? null, checks }, null, 2));

    return { ok: true, ref, reason: 'deployed and verified', checks, logPath: logFile, command };
  } catch (e) {
    await releaseLock();
    return fail(`deploy threw: ${String(e).slice(0, 300)}`);
  }
}

/**
 * Is there a verified deploy for this ref newer than the given time? Used by
 * the QA gate to answer "is what I am about to test actually live?" without
 * asking a model.
 */
export function lastVerifiedDeploy(ref: string): { at: string; actor: string | null } | null {
  const r = db.prepare(
    "SELECT at, actor FROM deploys WHERE ref = ? AND source = 'runner-verified' ORDER BY id DESC LIMIT 1",
  ).get(ref) as { at: string; actor: string | null } | undefined;
  return r ?? null;
}

export const deployStateDir = (): string => {
  const d = join(ROOT, 'state', 'deploys');
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
};
