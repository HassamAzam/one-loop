/**
 * src/up.ts — the single entrypoint: `npx tsx src/up.ts`
 *
 * Starts the three always-on processes as children with prefixed log lines:
 *   [sup]   src/supervisor.ts        (scheduler + loops)
 *   [dash]  dashboard server         (dashboard/server.{ts,js} or monitor/server.js)
 *   [slack] Slack approver           (slack/approver.{ts,js})
 *
 * Missing children (still being built by their agents) are warned about and
 * skipped — the supervisor runs fine without them. Clean shutdown on SIGINT/
 * SIGTERM: SIGTERM to every child, 5s grace, then SIGKILL. If the supervisor
 * itself dies, up.ts tears everything down and exits non-zero so a process
 * manager (launchd/systemd) restarts the whole set.
 */
import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ROOT } from './config.js';

interface Child { name: string; prefix: string; proc: ChildProcess; critical: boolean }

const children: Child[] = [];
let shuttingDown = false;

function tsxBin(): string {
  const local = join(ROOT, 'node_modules', '.bin', 'tsx');
  return existsSync(local) ? local : 'tsx';
}

function pipePrefixed(prefix: string, stream: NodeJS.ReadableStream | null, err = false): void {
  if (!stream) return;
  const rl = createInterface({ input: stream });
  rl.on('line', (line) => (err ? console.error : console.log)(`${prefix} ${line}`));
}

function launch(name: string, prefix: string, cmd: string, args: string[], critical: boolean): void {
  const proc = spawn(cmd, args, { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  pipePrefixed(prefix, proc.stdout);
  pipePrefixed(prefix, proc.stderr, true);
  proc.on('exit', (code, signal) => {
    console.log(`${prefix} exited (code=${code} signal=${signal})`);
    if (shuttingDown) return;
    if (critical) {
      console.error(`${prefix} was critical — shutting everything down`);
      void shutdown(1);
    }
  });
  proc.on('error', (e) => console.error(`${prefix} spawn error: ${e.message}`));
  children.push({ name, prefix, proc, critical });
  console.log(`${prefix} started (pid ${proc.pid ?? '?'})`);
}

function firstExisting(paths: string[]): string | null {
  return paths.find((p) => existsSync(join(ROOT, p))) ?? null;
}

function launchScript(name: string, prefix: string, rel: string, critical: boolean): void {
  if (rel.endsWith('.ts')) launch(name, prefix, tsxBin(), [join(ROOT, rel)], critical);
  else launch(name, prefix, process.execPath, [join(ROOT, rel)], critical);
}

// --- supervisor (critical) ---------------------------------------------------
launchScript('supervisor', '[sup]', 'src/supervisor.ts', true);

// --- dashboard (optional until the dashboard agent lands it) -----------------
const dash = firstExisting(['dashboard/server.ts', 'dashboard/server.js', 'monitor/server.js']);
if (dash) launchScript('dashboard', '[dash]', dash, false);
else console.warn('[dash] no dashboard server found (dashboard/server.{ts,js}) — skipping');

// --- Slack approver (optional until the slack agent lands it) ----------------
const approver = firstExisting(['slack/approver.ts', 'slack/approver.js']);
if (approver) launchScript('approver', '[slack]', approver, false);
else console.warn('[slack] no approver found (slack/approver.{ts,js}) — skipping (gates degrade to reactions)');

// --- shutdown ----------------------------------------------------------------
async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[up] shutting down children…');
  for (const c of children) {
    if (c.proc.exitCode == null) c.proc.kill('SIGTERM');
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && children.some((c) => c.proc.exitCode == null && c.proc.signalCode == null)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const c of children) {
    if (c.proc.exitCode == null && c.proc.signalCode == null) {
      console.warn(`${c.prefix} did not exit in 5s — SIGKILL`);
      c.proc.kill('SIGKILL');
    }
  }
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

console.log('[up] One Loop is up. Ctrl-C for clean shutdown.');
