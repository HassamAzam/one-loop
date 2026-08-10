#!/usr/bin/env node
'use strict';
/**
 * Cap blocking sleeps so an agent cannot idle away its run.
 *
 * Observed on ticket #8608: a devloop worker spent 20+ minutes on a ONE-LINE
 * aria-label change, looping `sleep 240; tail -12 /tmp/devserver-3000.log`
 * waiting for a React dev server to compile. The code was finished and pushed;
 * the MR — the only output that mattered — never got opened, because the run
 * was consumed waiting. Long sleeps are also invisible in every other guard:
 * nothing is denied, nothing errors, the session just burns wall clock and
 * quota until it times out.
 *
 * Policy: a single `sleep` may not exceed ONELOOP_MAX_SLEEP_S (default 90).
 * Short sleeps are fine — polling in 5-30s steps is legitimate. The deny text
 * tells the agent what to do instead, because a refusal it cannot act on just
 * becomes a retry loop.
 *
 * Only `sleep` invoked AS A COMMAND is matched (start of the command, or after
 * a shell separator), so the word inside a commit message or a filename is
 * left alone.
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

const MAX_S = Number(process.env.ONELOOP_MAX_SLEEP_S) > 0
  ? Number(process.env.ONELOOP_MAX_SLEEP_S) : 90;

// `sleep 240`, `; sleep 240`, `&& sleep 5m`, `| sleep 90`. Suffixes: s/m/h.
const SLEEP_RE = /(?:^|[;&|]\s*|\n\s*)sleep\s+(\d+(?:\.\d+)?)\s*([smh])?\b/gi;

function seconds(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (unit === 'm') return n * 60;
  if (unit === 'h') return n * 3600;
  return n;                                  // bare number = seconds
}

try {
  const data = C.readInput();
  if ((data.tool_name || '') === 'Bash') {
    const cmd = String((data.tool_input || {}).command || '');
    let m, worst = 0;
    while ((m = SLEEP_RE.exec(cmd)) !== null) {
      const s = seconds(m[1], (m[2] || '').toLowerCase());
      if (s > worst) worst = s;
    }
    if (worst > MAX_S) {
      C.deny(
        `Blocking sleep of ${Math.round(worst)}s exceeds the ${MAX_S}s cap. Long sleeps ` +
        'burn your run and your quota while producing nothing, and the work that matters ' +
        '(opening the MR, posting the result) never happens. Instead: poll in short ' +
        'steps with a bounded total wait, or run the slow thing in the background and ' +
        'check it once. If something genuinely is not ready in time, SAY SO in your ' +
        'report and continue with what you can complete — a slow compile is not a reason ' +
        'to abandon the ticket. Do not re-issue this command with the same duration.',
        { tool: 'Bash', sleep_s: Math.round(worst), cap_s: MAX_S },
      );
    }
  }
} catch (err) {
  C.logFailure('sleep-cap', err);            // fail-open, logged
}

C.allow();
