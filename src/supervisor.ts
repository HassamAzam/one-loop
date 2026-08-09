/**
 * src/supervisor.ts — the One Loop scheduler. One long-lived process:
 *   - cadence per loop (PM hourly, worker loops every 5 min, orchestrator 3h)
 *   - per-loop semaphores (designer 5, codereview 10, devloop 3, qa 2, else 1)
 *   - PAUSE / DRAIN-<loop> touch-file checks in state/
 *   - global + per-loop daily budget gates (SQLite cost rows are the source)
 *   - heartbeats + events into state/oneloop.db
 *   - one fresh Agent SDK query() per iteration via run-iteration.ts
 *   - worktree reaper (30 min) + iteration-log rotation (daily, keep 14 days)
 *
 * The supervisor — not the model — enforces concurrency, and never runs two
 * workers on one ticket (inFlight keyed by loop:iid). Durable state lives in
 * GitLab labels/branches/MRs, so a crashed session is repaired by the next
 * scan from GitLab truth.
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, dailyCapUsd, loopBudgetUsd } from './config.js';
import { logEvent, heartbeat, todaySpend, loopSpendToday } from './lib/db.js';
import { reapMergedWorktrees } from './lib/worktrees.js';
import { runScan, runWorker, runOrchestrator, type WorkItem } from './run-iteration.js';
import { LOOPS, type LoopSpec } from './loops/index.js';

class Semaphore {
  private q: (() => void)[] = [];
  constructor(private slots: number) {}
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.slots <= 0) await new Promise<void>((r) => this.q.push(r));
    this.slots--;
    try {
      return await fn();
    } finally {
      this.slots++;
      this.q.shift()?.();
    }
  }
}

const sems = new Map<string, Semaphore>(LOOPS.map((l) => [l.name, new Semaphore(l.concurrency)]));
const running = new Set<string>();                    // loops with a scan/monitor in progress
const inFlight = new Map<string, Promise<void>>();    // "loop:iid" -> worker promise

const STATE = join(ROOT, 'state');
mkdirSync(STATE, { recursive: true });
const lastRunFile = join(STATE, 'last-run.json');
const lastRun: Record<string, number> = existsSync(lastRunFile)
  ? JSON.parse(readFileSync(lastRunFile, 'utf8'))
  : {};

const paused = (): boolean => existsSync(join(STATE, 'PAUSE'));
const draining = (l: string): boolean => existsSync(join(STATE, `DRAIN-${l}`));
const overBudget = (): boolean => todaySpend() >= dailyCapUsd();

const budget80Warned = new Set<string>();             // "<loop>:<day>" latch
function loopOverBudget(loop: LoopSpec): boolean {
  const budget = loopBudgetUsd(loop.name);
  if (budget == null) return false;
  const spent = loopSpendToday(loop.name);
  const day = new Date().toISOString().slice(0, 10);
  const key = `${loop.name}:${day}`;
  if (spent >= 0.8 * budget && !budget80Warned.has(key)) {
    budget80Warned.add(key);
    logEvent({
      loop: loop.name, event: 'budget_80',
      detail: JSON.stringify({ spent: +spent.toFixed(2), budget }),
    });
  }
  return spent >= budget;
}

function due(loop: LoopSpec, now: number): boolean {
  return now - (lastRun[loop.name] ?? 0) >= loop.schedule.intervalMs;
}

async function iterate(loop: LoopSpec): Promise<void> {
  lastRun[loop.name] = Date.now();
  writeFileSync(lastRunFile, JSON.stringify(lastRun, null, 2));

  if (loop.singlePhase) {                              // orchestrator: no scan, no fan-out
    await runOrchestrator(loop);
    heartbeat(loop.name);
    return;
  }

  const items: WorkItem[] = await runScan(loop);       // fresh Haiku session, read-only
  heartbeat(loop.name);
  logEvent({
    loop: loop.name, event: 'scan',
    detail: JSON.stringify({ found: items.map((i) => i.iid) }),
  });

  for (const item of items) {
    const key = `${loop.name}:${item.iid}`;
    if (inFlight.has(key) || paused() || draining(loop.name) || overBudget() || loopOverBudget(loop)) continue;
    const p = sems.get(loop.name)!
      .use(() => runWorker(loop, item))                // fresh tier-model session
      .catch((e) => logEvent({
        loop: loop.name, ticket: item.iid,
        event: 'worker_error', detail: String(e).slice(0, 400),
      }))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
}

function tick(): void {
  const now = Date.now();
  if (paused()) return;                                // global freeze: claim nothing
  for (const loop of LOOPS) {
    if (running.has(loop.name) || draining(loop.name) || !due(loop, now)) continue;
    if (overBudget() || loopOverBudget(loop)) continue;
    running.add(loop.name);
    iterate(loop)
      .catch((e) => {
        heartbeat(loop.name, { ok: false, error: String(e).slice(0, 400) });
        logEvent({ loop: loop.name, event: 'scan_error', detail: String(e).slice(0, 400) });
      })
      .finally(() => running.delete(loop.name));
  }
}

/** Daily roll of logs/iterations/** — the supervisor owns those file handles. */
function rotateIterationLogs(keepDays = 14): void {
  const base = join(ROOT, 'logs', 'iterations');
  if (!existsSync(base)) return;
  const cutoff = Date.now() - keepDays * 86_400_000;
  for (const loopDir of readdirSync(base)) {
    const dir = join(base, loopDir);
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const p = join(dir, f);
      try {
        if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
      } catch { /* best effort */ }
    }
  }
}

setInterval(tick, 60_000);                             // scheduler resolution: 1 minute
setInterval(() => reapMergedWorktrees().catch(() => {}), 30 * 60_000);
setInterval(() => rotateIterationLogs(), 24 * 3600_000);
tick();
rotateIterationLogs();
logEvent({ loop: 'supervisor', event: 'supervisor_start', detail: String(process.pid) });
console.log(`[supervisor] up — pid ${process.pid}, ${LOOPS.length} loops, cap $${dailyCapUsd()}/day`);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    logEvent({ loop: 'supervisor', event: 'supervisor_stop', detail: sig });
    console.log(`[supervisor] ${sig} — exiting; in-flight sessions die with their AbortControllers`);
    process.exit(0);
  });
}
