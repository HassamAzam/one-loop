#!/usr/bin/env node
/**
 * scripts/verify-label-machine.mjs — the label state machine is declared TWICE
 * on purpose: config/labels.json is what the prompts render from, and
 * hooks/label-guard.js is what actually enforces it (a hook must stay
 * dependency-free and cannot import the loader). Two declarations of one truth
 * drift, and the drift is invisible: the prompt tells an agent a swap is legal,
 * the guard denies it, and the run is spent arguing with a hook.
 *
 * So: compare them. Every transition in the JSON must exist in the guard with
 * the same remove/add sets and be listed for the same role, and vice versa.
 * Exits non-zero with a diff on any mismatch.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = JSON.parse(readFileSync(resolve(ROOT, 'config/labels.json'), 'utf8'));
const src = readFileSync(resolve(ROOT, 'hooks/label-guard.js'), 'utf8');

/** Pull an object literal out of the hook source and evaluate it in isolation. */
function literal(name) {
  const m = new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n\\});`).exec(src);
  if (!m) throw new Error(`could not find ${name} in hooks/label-guard.js`);
  const DESIGN_TAG = /const DESIGN_TAG = '([^']+)'/.exec(src)?.[1] ?? 'Design';
  // eslint-disable-next-line no-new-func
  return new Function('DESIGN_TAG', `return ${m[1]};`)(DESIGN_TAG);
}

const guardTransitions = literal('TRANSITIONS');
const guardRoles = literal('ROLE_TRANSITIONS');

const sorted = (a) => [...a].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const problems = [];

for (const [name, t] of Object.entries(json.transitions)) {
  const g = guardTransitions[name];
  if (!g) { problems.push(`config/labels.json declares '${name}' but the guard has no such transition`); continue; }
  if (!same(t.remove, g[0]) || !same(t.add, g[1])) {
    problems.push(`'${name}' differs: config ${JSON.stringify([sorted(t.remove), sorted(t.add)])} ` +
      `vs guard ${JSON.stringify([sorted(g[0]), sorted(g[1])])}`);
  }
  const roleList = guardRoles[t.role];
  if (!roleList) problems.push(`'${name}' names role '${t.role}', which the guard does not know`);
  else if (!roleList.includes(name)) {
    problems.push(`'${name}' is config-legal for '${t.role}' but that role's guard list is [${roleList.join(', ')}]`);
  }
}

for (const name of Object.keys(guardTransitions)) {
  if (!json.transitions[name]) {
    problems.push(`the guard permits '${name}' but config/labels.json does not declare it ` +
      '(the prompts will never mention it, so no agent will ever use it)');
  }
}

// A human-only swap must appear in NO role's list — that is what "human-only" means.
for (const h of json.humanOnly ?? []) {
  for (const [role, names] of Object.entries(guardRoles)) {
    for (const n of names) {
      const g = guardTransitions[n];
      if (g && same(g[0], h.remove) && same(g[1], h.add)) {
        problems.push(`humanOnly swap ${JSON.stringify([sorted(h.remove), sorted(h.add)])} is reachable ` +
          `by role '${role}' via '${n}'`);
      }
    }
  }
}

if (problems.length) {
  console.error('label machine MISMATCH between config/labels.json and hooks/label-guard.js:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`label machine consistent: ${Object.keys(guardTransitions).length} transitions, ` +
  `${Object.keys(guardRoles).length} roles`);
