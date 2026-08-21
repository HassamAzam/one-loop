/**
 * src/loops/index.ts — the loop registry the supervisor iterates.
 *
 * ALL_LOOPS is every loop that exists; LOOPS is the subset config/loops.json
 * enables. Parking a loop is therefore a one-line config edit rather than a
 * commented-out import: the module, its prompts and its hook role all stay
 * exactly as they were, so switching it back on cannot bit-rot.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, envOr } from '../config.js';
import pm from './pm.js';
import designer from './designer.js';
import devloop from './dev.js';
import codereview from './review.js';
import qa from './qa.js';
import automation from './automation.js';
import orchestrator from './orchestrator.js';
import type { LoopSpec } from './common.js';

export const ALL_LOOPS: LoopSpec[] = [pm, designer, devloop, codereview, qa, automation, orchestrator];

function enabledNames(): string[] {
  const fromEnv = envOr('ONELOOP_LOOPS', '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  try {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, 'config/loops.json'), 'utf8')) as { enabled?: unknown };
    if (Array.isArray(cfg.enabled) && cfg.enabled.length) return cfg.enabled.map(String);
  } catch { /* missing or invalid — fall through to "everything" */ }
  return ALL_LOOPS.map((l) => l.name);
}

const enabled = new Set(enabledNames());

/** The loops the supervisor schedules, in registry order. */
export const LOOPS: LoopSpec[] = ALL_LOOPS.filter((l) => enabled.has(l.name));

/** Names present in config but matching no loop — a typo that would silently park a loop. */
export const UNKNOWN_ENABLED: string[] = [...enabled]
  .filter((n) => !ALL_LOOPS.some((l) => l.name === n));

export function loopByName(name: string): LoopSpec | undefined {
  return LOOPS.find((l) => l.name === name);
}

export type { LoopSpec, WorkItem, WorkItemCtx } from './common.js';
