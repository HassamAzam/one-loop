/**
 * src/loops/index.ts — the loop registry the supervisor iterates.
 * Order matters only for log readability.
 */
import pm from './pm.js';
import designer from './designer.js';
import devloop from './dev.js';
import codereview from './review.js';
import qa from './qa.js';
import automation from './automation.js';
import orchestrator from './orchestrator.js';
import type { LoopSpec } from './common.js';

export const LOOPS: LoopSpec[] = [pm, designer, devloop, codereview, qa, automation, orchestrator];

export function loopByName(name: string): LoopSpec | undefined {
  return LOOPS.find((l) => l.name === name);
}

export type { LoopSpec, WorkItem, WorkItemCtx } from './common.js';
