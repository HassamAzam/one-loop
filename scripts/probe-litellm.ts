/**
 * scripts/probe-litellm.ts — sanity check the LiteLLM proxy from the fleet's
 * point of view. Two passes:
 *   1. GET /v1/models — endpoint reachable, key valid, list of ids.
 *   2. POST /v1/messages "say hi" against each model configured in
 *      config/models.json's litellm block. Report OK / ERR per model, response
 *      time, and the first line of text. Never echoes the API key.
 *
 * Run:  npm run models:probe
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function loadEnv(): void {
  try {
    const raw = readFileSync(resolve(ROOT, '.env'), 'utf8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      if (!(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env yet */ }
}
loadEnv();

const BASE = process.env.LITELLM_BASE_URL || 'https://litellm.arbisoft.com';
const KEY = process.env.LITELLM_API_KEY || '';
if (!KEY) {
  console.error('LITELLM_API_KEY not set in env or .env');
  process.exit(2);
}

interface Block { tiers: Record<string, string>; loops?: Record<string, string>; overrides?: Record<string, string>; }
interface Models { providers?: { litellm?: Block }; tiers?: Record<string, string>; }

function configuredModels(): string[] {
  const cfg = JSON.parse(readFileSync(resolve(ROOT, 'config', 'models.json'), 'utf8')) as Models;
  const block = cfg.providers?.litellm;
  if (!block) return [];
  const ids = new Set<string>(Object.values(block.tiers));
  for (const v of Object.values(block.overrides || {})) if (v && !v.startsWith('_')) ids.add(v);
  return [...ids];
}

async function listModels(): Promise<string[]> {
  const r = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${KEY}` } });
  if (!r.ok) throw new Error(`GET /v1/models -> ${r.status} ${r.statusText}`);
  const j = await r.json() as { data?: { id: string }[] };
  return (j.data || []).map((m) => m.id);
}

async function sayHi(model: string): Promise<{ ok: boolean; ms: number; text: string; error?: string }> {
  const t0 = Date.now();
  try {
    const r = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEY}`,
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 40,
        messages: [{ role: 'user', content: 'Reply with the single word: hello' }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, ms, text: '', error: `${r.status} ${r.statusText}` };
    const j = await r.json() as { content?: { type: string; text?: string }[]; error?: { message?: string } };
    if (j.error) return { ok: false, ms, text: '', error: j.error.message || 'unknown' };
    const text = (j.content || []).map((c) => c.text || '').join('').trim().split('\n')[0].slice(0, 80);
    return { ok: true, ms, text };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, text: '', error: String((err as Error).message || err) };
  }
}

async function main(): Promise<void> {
  console.log(`# LiteLLM probe — ${BASE}`);
  console.log(`# key: sk-...${KEY.slice(-4)} (${KEY.length} chars)\n`);

  const available = await listModels();
  console.log(`Reachable: ${available.length} models registered on proxy.\n`);

  const configured = configuredModels();
  if (!configured.length) {
    console.log('No models configured in config/models.json providers.litellm — nothing to probe.');
    return;
  }

  console.log(`Probing ${configured.length} configured model(s):\n`);
  for (const model of configured) {
    const registered = available.includes(model);
    if (!registered) {
      console.log(`  ${model.padEnd(40)}  ✗ NOT LISTED on proxy — check spelling`);
      continue;
    }
    const r = await sayHi(model);
    const status = r.ok ? '✓' : '✗';
    const msTag = `${r.ms}ms`.padStart(7);
    const detail = r.ok ? `"${r.text}"` : `ERR ${r.error}`;
    console.log(`  ${model.padEnd(40)}  ${status} ${msTag}  ${detail}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
