#!/usr/bin/env node
// Verifies every One Loop Slack app: token validity, granted scopes vs required,
// Socket Mode readiness for the monitor app, and channel id resolution.
// Never prints a token value. Run: node scripts/check-slack.mjs
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (!existsSync(envPath)) {
  console.error('No .env found. Run: cp .env.example .env');
  process.exit(1);
}
const env = {};
for (const line of readFileSync(envPath, 'utf8').split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith('#') || !t.includes('=')) continue;
  const i = t.indexOf('=');
  env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const PERSONA_SCOPES = ['chat:write', 'channels:read', 'channels:join'];
const MONITOR_SCOPES = [...PERSONA_SCOPES, 'channels:history', 'reactions:read', 'app_mentions:read'];
const APPS = [
  ['PM', PERSONA_SCOPES], ['DESIGNER', PERSONA_SCOPES], ['DEV', PERSONA_SCOPES],
  ['REVIEW', PERSONA_SCOPES], ['QA', PERSONA_SCOPES], ['AUTOMATION', PERSONA_SCOPES],
  ['MONITOR', MONITOR_SCOPES],
];

const slack = async (method, token, params = {}) => {
  const url = `https://slack.com/api/${method}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return { body: await res.json(), scopes: res.headers.get('x-oauth-scopes') || '' };
};

let problems = 0;
console.log('APP TOKENS & SCOPES');
for (const [name, required] of APPS) {
  const token = env[`SLACK_BOT_TOKEN_${name}`];
  if (!token || token.includes('REPLACE_ME')) {
    console.log(`  ✗ ${name.padEnd(11)} token missing from .env`); problems++; continue;
  }
  const { body, scopes } = await slack('auth.test', token);
  if (!body.ok) {
    console.log(`  ✗ ${name.padEnd(11)} auth failed: ${body.error}`); problems++; continue;
  }
  const granted = scopes.split(',').map((s) => s.trim()).filter(Boolean);
  const missing = required.filter((s) => !granted.includes(s));
  if (missing.length) {
    console.log(`  ✗ ${name.padEnd(11)} ${body.user} — MISSING: ${missing.join(', ')}`); problems++;
  } else {
    console.log(`  ✓ ${name.padEnd(11)} ${body.user} (${body.user_id})`);
  }
}

const appToken = env.SLACK_APP_TOKEN_MONITOR;
console.log('\nSOCKET MODE (approver — button-based human gates)');
if (!appToken || appToken.includes('REPLACE_ME')) {
  console.log('  ✗ SLACK_APP_TOKEN_MONITOR missing — approver cannot start');
  console.log('    Basic Information → App-Level Tokens → Generate → scope connections:write');
  problems++;
} else {
  const res = await fetch('https://slack.com/api/apps.connections.open', {
    method: 'POST', headers: { Authorization: `Bearer ${appToken}` },
  });
  const body = await res.json();
  console.log(body.ok ? '  ✓ app-level token valid, Socket Mode reachable'
                      : `  ✗ ${body.error} (needs connections:write + Socket Mode enabled)`);
  if (!body.ok) problems++;
}

console.log('\nCHANNELS');
const CHANNELS = ['ONELOOP_FEED_CHANNEL', 'ONELOOP_DESIGN_CHANNEL',
                  'ONELOOP_APPROVALS_CHANNEL', 'ONELOOP_ALERTS_CHANNEL', 'ONELOOP_MANAGEMENT_CHANNEL'];
for (const key of CHANNELS) {
  const id = env[key];
  if (!id || id.includes('REPLACE_ME')) {
    console.log(`  ✗ ${key.padEnd(26)} not set`); problems++; continue;
  }
  const { body } = await slack('conversations.info', env.SLACK_BOT_TOKEN_MONITOR, { channel: id });
  console.log(body.ok ? `  ✓ ${key.padEnd(26)} #${body.channel.name}`
                      : `  ✗ ${key.padEnd(26)} ${body.error}`);
  if (!body.ok) problems++;
}

console.log(problems ? `\n${problems} problem(s) to fix.` : '\nAll Slack checks passed.');
process.exit(problems ? 1 : 0);
