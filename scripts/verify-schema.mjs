#!/usr/bin/env node
/**
 * scripts/verify-schema.mjs — assert every module that opens state/oneloop.db
 * agrees about the schema.
 *
 * Four modules run `CREATE TABLE IF NOT EXISTS` against the same file, so
 * whichever one loads FIRST silently wins and the others' definitions are never
 * applied. That is fine while they agree and invisible-until-painful when they
 * drift: a column added in one place simply does not exist, and every query
 * against it fails at runtime, in whichever process happened to start second.
 *
 * This loads each module against its own throwaway ONELOOP_ROOT, dumps the
 * schema it actually creates, and compares every object the modules have in
 * common. Objects a module does not define are not its business and are
 * ignored — only genuine DISAGREEMENT fails.
 *
 * Run: npm run verify:schema
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every module that executes DDL against state/oneloop.db. */
const SOURCES = [
  { name: 'src/lib/db.ts', kind: 'ts' },
  { name: 'dashboard/db.ts', kind: 'ts' },
  { name: 'slack/db.js', kind: 'cjs' },
  { name: 'slack/listener.ts', kind: 'ts' },
];

/** Comments and whitespace are cosmetic; column order and constraints are not. */
const norm = (sql) =>
  sql.replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim();

function schemaOf(source, root) {
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  const abs = path.join(REPO, source.name);
  // Child process per module: each one opens the DB at import time, and they
  // must not share this process's handle or each other's.
  const code = source.kind === 'ts'
    ? `import(${JSON.stringify(abs)}).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); })`
    : `require(${JSON.stringify(abs)}); process.exit(0);`;
  const [cmd, args] = source.kind === 'ts'
    ? ['npx', ['tsx', '-e', code]]
    : ['node', ['-e', code]];
  execFileSync(cmd, args, {
    cwd: REPO,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      ONELOOP_ROOT: root,
      ONE_LOOP_ROOT: root,
      // Keep the listener inert: importing it must create tables, nothing else.
      ONELOOP_SLACK_LISTENER: '0',
    },
  });

  const db = new Database(path.join(root, 'state', 'oneloop.db'), { readonly: true });
  const out = new Map();
  for (const r of db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all()) {
    out.set(r.name, norm(r.sql));
  }
  db.close();
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oneloop-schema-'));
const schemas = new Map();
try {
  for (const s of SOURCES) {
    schemas.set(s.name, schemaOf(s, path.join(tmp, s.name.replace(/[^\w]/g, '_'))));
  }

  // Compare pairwise on the intersection of defined objects.
  const problems = [];
  const names = [...SOURCES.map((s) => s.name)];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const [a, b] = [names[i], names[j]];
      for (const [obj, sqlA] of schemas.get(a)) {
        const sqlB = schemas.get(b).get(obj);
        if (sqlB === undefined || sqlB === sqlA) continue;
        problems.push(`${obj}:\n    ${a}: ${sqlA}\n    ${b}: ${sqlB}`);
      }
    }
  }

  const all = new Set(names.flatMap((n) => [...schemas.get(n).keys()]));
  for (const n of names) {
    console.log(`  ${n.padEnd(20)} defines ${String(schemas.get(n).size).padStart(2)} object(s)`);
  }

  if (problems.length) {
    console.error(`\nSCHEMA DRIFT — ${problems.length} disagreement(s):\n`);
    for (const p of problems) console.error(`  ${p}\n`);
    console.error('Whichever module opens state/oneloop.db first wins; the rest no-op.');
    console.error('Make the CREATE statements identical, then re-run.');
    process.exit(1);
  }
  console.log(`\nschema agreed — ${all.size} distinct objects, 0 disagreements across ${names.length} modules`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
