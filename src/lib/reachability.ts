/**
 * src/lib/reachability.ts — is GitLab actually reachable, and the network
 * CIRCUIT BREAKER built on top of that answer.
 *
 * WHY THIS EXISTS
 * gitlab.arbisoft.com is only reachable over the FortiClient VPN, and the VPN
 * drops. Observed live: the tunnel died, every GitLab call started failing, the
 * label guard failed closed (correct), and the fleet went right on dispatching
 * scans and workers into a network black hole — burning subscription quota to
 * produce nothing, filling the event log with scan errors and the dashboard
 * with red. A partition is not an error to be logged once per call; it is a
 * FLEET STATE, and this module is where that state lives.
 *
 * THE BREAKER
 *   OK          reachable; the fleet dispatches normally.
 *   DEGRADED    N consecutive failures (ONELOOP_NET_FAIL_THRESHOLD, default 2).
 *               The supervisor stops dispatching new scans/workers, state/
 *               PAUSE-NETWORK appears, and we re-probe on an exponential
 *               backoff (30s -> 60s -> 2m -> 5m, capped).
 *   RECOVERING  a probe succeeded while degraded. Dispatch stays closed until
 *               ONELOOP_NET_RECOVERY_PROBES (default 2) consecutive successes
 *               confirm it, so a five-second VPN blip cannot flap the fleet —
 *               or the alert channel — back and forth.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - It never kills a session that is already running. A dev agent mid-edit in
 *     its worktree is doing useful LOCAL work; it just must not start new
 *     GitLab calls, which the hook guards handle (hooks/_common.js networkCheck)
 *     and which fail closed regardless.
 *   - It never creates or removes state/PAUSE. That file is the human's kill
 *     switch. PAUSE-NETWORK is a separate, auto-clearing, machine-owned file —
 *     exactly the relationship PAUSE-QUOTA has (src/lib/quota.ts).
 *   - It alerts EXACTLY ONCE on OK->DEGRADED and once on recovery (with the
 *     downtime). Never per failure: an outage that pages you forty times is
 *     the same outage.
 *
 * AUTH IS NOT A PARTITION. A 401/403 means the server answered — the token is
 * wrong. That must never trip the network breaker, or a bad token would look
 * like an outage forever and quietly park the fleet.
 *
 * PUBLIC API: probe(), isReachable(), state(), networkGate() (the supervisor's
 * per-tick gate), noteApiFailure()/noteApiResponse() (real traffic feeds the
 * breaker), networkPause()/NETWORK_PAUSE (the touch file).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GITLAB_HOST, ROOT, envOr } from '../config.js';
import { logEvent } from './db.js';

// ------------------------------------------------------------------ config

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

/** Short on purpose: this runs inside the supervisor's 60s tick. */
const PROBE_TIMEOUT_MS = num(process.env.ONELOOP_NET_TIMEOUT_MS, 5_000);
/** A probe result is reused for this long, so ticks never hammer /version. */
const CACHE_MS = num(process.env.ONELOOP_NET_CACHE_MS, 30_000);
const FAIL_THRESHOLD = num(process.env.ONELOOP_NET_FAIL_THRESHOLD, 2);
const RECOVERY_PROBES = num(process.env.ONELOOP_NET_RECOVERY_PROBES, 2);
/** Recovery-poll ladder. The supervisor ticks every 60s, so 30s is a floor. */
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
/**
 * How long PAUSE-NETWORK stays believable without a refresh. The supervisor
 * re-stamps it every tick while degraded, so anything older than this means the
 * supervisor is gone — and a dead supervisor must not wedge every hook forever.
 */
const STALE_MS = num(process.env.ONELOOP_NET_STALE_MS, 15 * 60_000);

const HOST = (() => {
  try { return new URL(GITLAB_HOST).host; } catch { return GITLAB_HOST; }
})();

// ------------------------------------------------------------------- types

export type Circuit = 'ok' | 'degraded' | 'recovering';

export interface ProbeResult {
  reachable: boolean;
  status: number | null;
  /** ok/auth => the server answered. server/network/timeout => it did not. */
  kind: 'ok' | 'auth' | 'server' | 'network' | 'timeout';
  error: string | null;
  at: number;
}

export interface ReachabilityState {
  reachable: boolean;
  circuit: Circuit;
  /** ISO time the current circuit state began. */
  since: string;
  consecutiveFailures: number;
  lastError: string | null;
  lastProbeAt: string | null;
  /** When the next recovery probe is due; null while OK. */
  nextProbeAt: string | null;
  /** 0 while OK. */
  downtimeMs: number;
  host: string;
}

// ------------------------------------------------------------ module state

let circuit: Circuit = 'ok';
let since = Date.now();
let degradedSince = 0;
let consecutiveFailures = 0;
let successes = 0;              // consecutive successes while degraded/recovering
let attempt = 0;                // backoff ladder index
let lastError: string | null = null;
let lastProbeAt = 0;
let nextProbeAt = 0;
let cached: ProbeResult | null = null;
let inFlight: Promise<ProbeResult> | null = null;

// ------------------------------------------------------------ error shapes

const TIMEOUT_RE = /timeout|timedout|etimedout|abort/i;

/** Network vs timeout. Both mean "did not reach GitLab"; only the wording differs. */
export function classifyError(e: unknown): 'network' | 'timeout' {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const blob = [err?.name, err?.message, err?.cause?.code, err?.cause?.message]
    .filter(Boolean).join(' ');
  return TIMEOUT_RE.test(blob) ? 'timeout' : 'network';
}

/**
 * A retry is worth it for a FAST failure (connection refused/reset, DNS) but
 * not for a timeout — a call that already burned its whole timeout budget is
 * not going to succeed 750ms later, it is just going to burn it again.
 */
export function isRetriable(e: unknown): boolean {
  return classifyError(e) === 'network';
}

/**
 * Readable one-liner for an error. `fetch` reports partitions as a bare
 * "TypeError: fetch failed" and hides the real code on `.cause`, which is the
 * difference between a useful alert and a useless one. Never carries a token:
 * the probe passes credentials in a header, never in the URL.
 */
function describe(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const parts = [err?.name, err?.message, err?.cause?.code ?? err?.cause?.message]
    .filter(Boolean).map(String);
  return (parts.length ? parts.join(': ') : String(e)).slice(0, 200);
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// ------------------------------------------------------------- touch file

/**
 * state/PAUSE-NETWORK — machine-set, auto-clearing, and DELIBERATELY a
 * different file from state/PAUSE (the human kill switch) and state/PAUSE-QUOTA
 * (the subscription park). Nothing in this module ever reads, writes, or
 * removes either of those.
 */
export const NETWORK_PAUSE = join(ROOT, 'state', 'PAUSE-NETWORK');

export interface NetworkPause {
  circuit: Circuit;
  /** ISO time the outage started. */
  since: string;
  set_at: string;
  /** Re-stamped every supervisor tick while degraded — freshness proof. */
  checked_at: string;
  next_probe_at: string;
  consecutive_failures: number;
  kind: ProbeResult['kind'] | 'unknown';
  reason: string;
}

/** The live network park, or null (absent, unparseable, or stale). */
export function networkPause(): NetworkPause | null {
  try {
    if (!existsSync(NETWORK_PAUSE)) return null;
    const p = JSON.parse(readFileSync(NETWORK_PAUSE, 'utf8')) as NetworkPause;
    const checked = Date.parse(p.checked_at ?? p.set_at ?? '');
    if (!Number.isFinite(checked) || Date.now() - checked > STALE_MS) return null;
    return p;
  } catch {
    return null;                       // never let a bad file stop the fleet
  }
}

function writeNetworkPause(res: ProbeResult | null): void {
  try {
    mkdirSync(join(ROOT, 'state'), { recursive: true });
    const nowIso = new Date().toISOString();
    let setAt = nowIso;
    try {
      const prev = JSON.parse(readFileSync(NETWORK_PAUSE, 'utf8')) as NetworkPause;
      if (prev?.set_at) setAt = prev.set_at;
    } catch { /* first write */ }
    const p: NetworkPause = {
      circuit,
      since: new Date(degradedSince || Date.now()).toISOString(),
      set_at: setAt,
      checked_at: nowIso,
      next_probe_at: new Date(nextProbeAt || Date.now()).toISOString(),
      consecutive_failures: consecutiveFailures,
      kind: res?.kind ?? (cached?.kind ?? 'unknown'),
      reason: (res?.error ?? lastError ?? `${HOST} unreachable`).slice(0, 300),
    };
    writeFileSync(NETWORK_PAUSE, JSON.stringify(p, null, 2));
  } catch (e) {
    logEvent({ loop: 'supervisor', event: 'network_pause_error', detail: String(e).slice(0, 200) });
  }
}

function clearNetworkPause(): void {
  // Removes ONLY PAUSE-NETWORK. state/PAUSE and state/PAUSE-QUOTA are other
  // people's switches and are never touched here.
  try { rmSync(NETWORK_PAUSE, { force: true }); } catch { /* next tick retries */ }
}

// ---------------------------------------------------------------- alerting

/**
 * Transition alerts, queued rather than fired-and-forgotten: a VPN drop can
 * take Slack with it, and an alert that could not be delivered should arrive
 * late rather than never. Retried on each gate() call; bounded so a long
 * offline stretch cannot grow it without limit.
 */
const pendingAlerts: string[] = [];
let flushing = false;

function owners(): string[] {
  try {
    const h = JSON.parse(readFileSync(join(ROOT, 'config', 'humans.json'), 'utf8')) as
      Record<string, string>;
    // Same convention as dashboard/blockers.ts: unfilled U_* placeholders are
    // not real Slack ids and must not be mentioned.
    return [h.owner].filter((u): u is string => Boolean(u) && !u.startsWith('U_'));
  } catch {
    return [];
  }
}

function queueAlert(text: string): void {
  pendingAlerts.push(text);
  while (pendingAlerts.length > 4) pendingAlerts.shift();
  void flushAlerts();
}

/** Same egress path as dashboard/blockers.ts: slack/post postAlert, monitor persona. */
async function flushAlerts(): Promise<void> {
  if (flushing || !pendingAlerts.length) return;
  flushing = true;
  try {
    const mod = await import(join(ROOT, 'slack', 'post.js')) as {
      postAlert?: (text: string, mentions: string[]) => Promise<unknown>;
    };
    if (typeof mod.postAlert !== 'function') throw new Error('slack/post.js exports no postAlert');
    while (pendingAlerts.length) {
      const text = pendingAlerts[0];
      await mod.postAlert(text, owners());
      pendingAlerts.shift();
    }
  } catch (e) {
    // Slack unreachable too (likely, if the whole link is down). Keep the queue
    // and say it on the console so a local tail still shows the outage.
    console.warn(`[network] alert not delivered (${String(e).slice(0, 120)}): ${pendingAlerts[0]}`);
  } finally {
    flushing = false;
  }
}

// ----------------------------------------------------------------- probing

function scheduleNextProbe(idx: number): void {
  nextProbeAt = Date.now() + BACKOFF_MS[Math.min(idx, BACKOFF_MS.length - 1)];
}

async function doProbe(): Promise<ProbeResult> {
  const at = Date.now();
  const headers: Record<string, string> = {};
  const tok = envOr('GITLAB_READ_TOKEN', envOr('GITLAB_TOKEN', ''));
  if (tok) headers['PRIVATE-TOKEN'] = tok;
  try {
    const res = await fetch(`${GITLAB_HOST}/version`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    try { await res.arrayBuffer(); } catch { /* release the socket, ignore body */ }
    if (res.status >= 500) {
      // GitLab answered but is broken (or a captive portal is answering for
      // it). Work cannot proceed either way, so the fleet treats it as down.
      return { reachable: false, status: res.status, kind: 'server',
        error: `GitLab returned HTTP ${res.status}`, at };
    }
    if (res.status === 401 || res.status === 403) {
      return { reachable: true, status: res.status, kind: 'auth',
        error: `HTTP ${res.status} — the probe token was rejected (an auth problem, not a partition)`, at };
    }
    return { reachable: true, status: res.status, kind: 'ok', error: null, at };
  } catch (e) {
    return { reachable: false, status: null, kind: classifyError(e), error: describe(e), at };
  }
}

/**
 * Probe GitLab. Cached for CACHE_MS (and warmed by real API traffic through
 * noteApiResponse), single-flighted so concurrent callers share one request.
 */
export async function probe(opts: { force?: boolean } = {}): Promise<ProbeResult> {
  if (!opts.force && cached && Date.now() - cached.at < CACHE_MS) return cached;
  if (inFlight) return inFlight;
  inFlight = doProbe()
    .then((res) => { record(res, 'probe'); return res; })
    .finally(() => { inFlight = null; });
  return inFlight;
}

// ---------------------------------------------------------------- breaker

function degrade(res: ProbeResult): void {
  circuit = 'degraded';
  since = Date.now();
  degradedSince = Date.now();
  attempt = 0;
  successes = 0;
  scheduleNextProbe(attempt);
  writeNetworkPause(res);
  const detail = {
    host: HOST, kind: res.kind, failures: consecutiveFailures,
    error: (res.error ?? '').slice(0, 200),
  };
  logEvent({ loop: 'supervisor', event: 'network_degraded', detail: JSON.stringify(detail).slice(0, 400) });
  console.warn(`[network] ${HOST} unreachable (${res.kind}: ${res.error}) — ` +
    'dispatch stopped, state/PAUSE-NETWORK written, polling for recovery');
  queueAlert(
    `BLOCKER [network_degraded] GitLab (${HOST}) is unreachable from this Mac — ` +
    `${consecutiveFailures} consecutive failures (${res.kind}: ${res.error}). One Loop has ` +
    'STOPPED dispatching new scans and workers and written state/PAUSE-NETWORK; sessions ' +
    'already running keep their local work and are not killed. It re-probes with backoff ' +
    '(30s->5m) and resumes on its own — no action needed unless the VPN needs reconnecting. ' +
    'Other blocker rules are suppressed until this clears.');
}

function recover(): void {
  const downtime = Date.now() - (degradedSince || Date.now());
  circuit = 'ok';
  since = Date.now();
  attempt = 0;
  successes = 0;
  consecutiveFailures = 0;
  nextProbeAt = 0;
  clearNetworkPause();
  logEvent({
    loop: 'supervisor', event: 'network_recovered',
    detail: JSON.stringify({ host: HOST, downtime_ms: downtime, downtime: fmtDuration(downtime) }),
  });
  console.log(`[network] ${HOST} reachable again after ${fmtDuration(downtime)} — fleet resumes`);
  queueAlert(
    `RECOVERED [network] GitLab (${HOST}) is reachable again after ${fmtDuration(downtime)} of ` +
    'downtime. state/PAUSE-NETWORK is cleared and One Loop resumes dispatching on its next tick.');
  degradedSince = 0;
}

/**
 * Fold one observation into the breaker. `source` matters: only a deliberate
 * recovery probe advances the backoff ladder, so incidental API failures from
 * an in-flight session cannot push the next probe out to the 5-minute cap.
 */
function record(res: ProbeResult, source: 'probe' | 'api'): void {
  cached = res;
  lastProbeAt = res.at;

  if (res.reachable) {
    consecutiveFailures = 0;
    lastError = res.kind === 'auth' ? res.error : null;
    if (circuit === 'ok') return;
    successes += 1;
    if (circuit === 'degraded') {
      circuit = 'recovering';
      since = Date.now();
      console.log(`[network] ${HOST} answered again — confirming ` +
        `(${successes}/${RECOVERY_PROBES}) before resuming dispatch`);
    }
    if (successes >= RECOVERY_PROBES) recover();
    else { scheduleNextProbe(0); writeNetworkPause(res); }
    return;
  }

  successes = 0;
  consecutiveFailures += 1;
  lastError = res.error;
  if (circuit === 'ok') {
    if (consecutiveFailures >= FAIL_THRESHOLD) degrade(res);
    return;
  }
  if (circuit === 'recovering') {
    circuit = 'degraded';                 // flapped back; still the same outage
    since = Date.now();
  }
  if (source === 'probe') { attempt += 1; scheduleNextProbe(attempt); }
  writeNetworkPause(res);
}

/** A GitLab call threw. Real traffic is better evidence than any synthetic probe. */
export function noteApiFailure(e: unknown): void {
  try {
    record({ reachable: false, status: null, kind: classifyError(e), error: describe(e), at: Date.now() }, 'api');
  } catch { /* the breaker must never break its caller */ }
}

/** A GitLab call got an HTTP response — including 4xx, which proves reachability. */
export function noteApiResponse(status: number): void {
  try {
    if (status >= 500) {
      record({ reachable: false, status, kind: 'server', error: `GitLab returned HTTP ${status}`, at: Date.now() }, 'api');
      return;
    }
    record({
      reachable: true, status,
      kind: status === 401 || status === 403 ? 'auth' : 'ok',
      error: null, at: Date.now(),
    }, 'api');
  } catch { /* never break the caller */ }
}

// ------------------------------------------------------------- public view

/** Cheap, synchronous: is the circuit closed? Optimistic before the first probe. */
export function isReachable(): boolean {
  return circuit === 'ok';
}

export function state(): ReachabilityState {
  return {
    reachable: circuit === 'ok',
    circuit,
    since: new Date(since).toISOString(),
    consecutiveFailures,
    lastError,
    lastProbeAt: lastProbeAt ? new Date(lastProbeAt).toISOString() : null,
    nextProbeAt: circuit === 'ok' ? null : new Date(nextProbeAt).toISOString(),
    downtimeMs: circuit === 'ok' ? 0 : Date.now() - (degradedSince || Date.now()),
    host: HOST,
  };
}

/**
 * The supervisor's per-tick gate. Returns open:false when nothing new should be
 * dispatched. Cheap by construction: while OK it probes at most once per
 * CACHE_MS, and while degraded it makes no request at all until the backoff
 * timer is due — it only re-stamps the touch file so the hooks keep trusting it.
 */
export async function networkGate(): Promise<{ open: boolean; state: ReachabilityState }> {
  try {
    if (circuit === 'ok') {
      await probe();
    } else if (Date.now() >= nextProbeAt) {
      await probe({ force: true });
    } else {
      writeNetworkPause(null);
    }
  } catch (e) {
    // A probe that throws outside fetch (never expected) must not wedge the
    // scheduler; treat it as inconclusive and let the next tick decide.
    logEvent({ loop: 'supervisor', event: 'network_probe_error', detail: String(e).slice(0, 200) });
  }
  void flushAlerts();
  return { open: circuit === 'ok', state: state() };
}

// ------------------------------------------------------------- hydration

/**
 * Restart mid-outage: adopt the existing park instead of re-alerting for an
 * outage that was already announced. An abandoned file (no refresh within
 * STALE_MS => the previous supervisor is gone) is deleted rather than inherited,
 * so a Mac that was simply asleep does not wake up claiming a 3-day outage.
 */
function hydrate(): void {
  try {
    if (!existsSync(NETWORK_PAUSE)) return;
    const raw = JSON.parse(readFileSync(NETWORK_PAUSE, 'utf8')) as NetworkPause;
    const checked = Date.parse(raw.checked_at ?? raw.set_at ?? '');
    if (!Number.isFinite(checked) || Date.now() - checked > STALE_MS) {
      rmSync(NETWORK_PAUSE, { force: true });
      logEvent({
        loop: 'supervisor', event: 'network_pause_stale',
        detail: JSON.stringify({ since: raw.since ?? null, checked_at: raw.checked_at ?? null }),
      });
      return;
    }
    circuit = 'degraded';
    degradedSince = Date.parse(raw.since) || checked;
    since = degradedSince;
    consecutiveFailures = Number(raw.consecutive_failures) || FAIL_THRESHOLD;
    lastError = raw.reason ?? null;
    attempt = 0;
    nextProbeAt = Date.now();            // re-probe on the very next tick
    console.warn(`[network] adopting existing PAUSE-NETWORK (down since ${raw.since}) — ` +
      'probing for recovery, no duplicate alert');
  } catch { /* a bad file never stops the fleet */ }
}

hydrate();
