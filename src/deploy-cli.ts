/**
 * src/deploy-cli.ts — `npm run deploy`
 *
 * Deploys THIS fleet's ref (one-loop: dev, one-shot: stage) to ws-ai-demo and
 * verifies it. Same code path the automated callers use, so what you see by
 * hand is exactly what runs unattended.
 *
 *   npm run deploy -- --dry-run            print the ssh command, run nothing
 *   npm run deploy -- --sha <merge-sha>    require that commit to be live after
 *   npm run deploy -- --ticket 7           attribute the deploy to a ticket
 *   npm run deploy -- --verify-only        run the six proofs against the box now
 *   npm run deploy -- --unlock             drop a stale cross-lane lock
 */
import 'dotenv/config';
import {
  acquireLock, deployAndVerify, deployConfig, deployRef, laneName,
  releaseLock, verifyDeployed,
} from './lib/deploy.js';

const argv = process.argv.slice(2);
const has = (f: string): boolean => argv.includes(f);
const val = (f: string): string | undefined => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

const line = (k: { name: string; ok: boolean; detail: string }): string =>
  `  ${k.ok ? '[32mPASS[0m' : '[31mFAIL[0m'}  ${k.name.padEnd(34)} ${k.detail}`;

async function main(): Promise<number> {
  const c = deployConfig();
  const ref = deployRef();
  console.log(`[deploy] lane '${laneName()}' -> ref '${ref}' on ${c.host || '(no host configured)'}`);

  if (has('--unlock')) {
    await releaseLock();
    console.log('[deploy] cross-lane lock cleared.');
    return 0;
  }

  if (has('--verify-only')) {
    const checks = await verifyDeployed(ref, val('--sha') ?? null);
    checks.forEach((k) => console.log(line(k)));
    const bad = checks.filter((k) => !k.ok);
    console.log(bad.length
      ? `\n[deploy] ${bad.length} check(s) failed — QA must NOT run against this build.`
      : '\n[deploy] all checks pass.');
    return bad.length ? 1 : 0;
  }

  if (has('--lock-status')) {
    const l = await acquireLock(`probe:${laneName()}`);
    if (l.ok) { await releaseLock(); console.log('[deploy] lock is free.'); return 0; }
    console.log(`[deploy] lock HELD by: ${l.holder}`);
    return 1;
  }

  const ticket = Number(val('--ticket'));
  const res = await deployAndVerify({
    sha: val('--sha') ?? null,
    ticket: Number.isFinite(ticket) && ticket > 0 ? ticket : null,
    dryRun: has('--dry-run'),
    keepLock: has('--keep-lock'),
  });

  if (res.command) console.log(`\n[deploy] command:\n  ${res.command}\n`);
  res.checks.forEach((k) => console.log(line(k)));
  console.log(`\n[deploy] ${res.ok ? 'OK' : 'FAILED'} — ${res.reason}`);
  if (res.logPath) console.log(`[deploy] build log on the box: ${res.logPath}`);
  if (!res.ok) {
    console.log('[deploy] QA must NOT be dispatched for this build.');
  }
  return res.ok ? 0 : 1;
}

main()
  .then((c) => process.exit(c))
  .catch((e) => { console.error('[deploy] threw:', e); process.exit(2); });
