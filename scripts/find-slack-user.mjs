#!/usr/bin/env node
// Look up Slack user ids by name/email fragment, for config/humans.json.
//   node scripts/find-slack-user.mjs nouman hassam
// Prints "U… — Real Name (@handle) email" for each match. Never prints a token.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = {};
for (const line of readFileSync(join(ROOT, '.env'), 'utf8').split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith('#') || !t.includes('=')) continue;
  const i = t.indexOf('=');
  env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}
const token = env.SLACK_BOT_TOKEN_MONITOR;
if (!token) { console.error('SLACK_BOT_TOKEN_MONITOR missing'); process.exit(1); }

const needles = process.argv.slice(2).map((s) => s.toLowerCase());
if (!needles.length) { console.error('usage: find-slack-user.mjs <name> [name…]'); process.exit(1); }

let cursor = '', scanned = 0, hits = [];
do {
  const url = `https://slack.com/api/users.list?limit=200${cursor ? `&cursor=${cursor}` : ''}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json();
  if (!d.ok) { console.error('slack error:', d.error); process.exit(1); }
  for (const m of d.members) {
    if (m.deleted || m.is_bot) continue;
    scanned++;
    const hay = `${m.name} ${m.real_name || ''} ${m.profile?.email || ''}`.toLowerCase();
    if (needles.some((n) => hay.includes(n))) {
      hits.push(`  ${m.id}  ${m.real_name || m.name} (@${m.name})${m.profile?.email ? '  ' + m.profile.email : ''}`);
    }
  }
  cursor = d.response_metadata?.next_cursor || '';
} while (cursor);

console.log(`scanned ${scanned} humans, ${hits.length} match(es):`);
console.log(hits.join('\n') || '  (none)');
