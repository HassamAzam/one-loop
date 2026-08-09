/**
 * src/lib/skills.ts — load a loop's skills (config/skill-map.json) into its
 * system prompt at prompt-build time.
 *
 * Skills are vendored under skills/<name>/SKILL.md by the skills agent
 * (possibly in parallel with this code) — reference by path and tolerate
 * absence with a warning rather than failing the iteration.
 *
 * Small SKILL.md files are inlined verbatim; large ones are excerpted with a
 * pointer to the full file (the session can Read it — skill dirs live inside
 * the repo, and coding sessions have the Read tool).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, skillMap, type LoopName } from '../config.js';

const INLINE_LIMIT = 8_000;   // chars — inline whole file below this
const EXCERPT_LEN = 2_000;    // chars — head excerpt for oversized files

export function skillsBlockFor(loop: LoopName): string {
  const names = skillMap()[loop] ?? [];
  if (!names.length) return '';
  const sections: string[] = ['## Skills\nFollow these vendored skills for this role:'];
  for (const name of names) {
    const path = join(ROOT, 'skills', name, 'SKILL.md');
    if (!existsSync(path)) {
      console.warn(`[skills] missing skill '${name}' for loop '${loop}' (expected ${path})`);
      sections.push(
        `### Skill: ${name}\n(NOT YET VENDORED at ${path} — proceed with your best judgment ` +
        'and note the gap in your final summary.)',
      );
      continue;
    }
    const body = readFileSync(path, 'utf8');
    if (body.length <= INLINE_LIMIT) {
      sections.push(`### Skill: ${name}\n(full text of ${path})\n\n${body}`);
    } else {
      sections.push(
        `### Skill: ${name}\n(excerpt — READ THE FULL FILE at ${path} before applying it)\n\n` +
        `${body.slice(0, EXCERPT_LEN)}\n…[truncated — read ${path}]`,
      );
    }
  }
  return sections.join('\n\n');
}
