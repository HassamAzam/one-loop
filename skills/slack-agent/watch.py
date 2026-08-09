#!/usr/bin/env python3
"""Fast-path watcher for the slack-agent loop.

Prints a marker line when something has happened that the loop should wake for,
and prints nothing otherwise. Meant to be called repeatedly by a Monitor.

  SLACK-CHANNEL-FOUND: <id> #<name>        -> bot invited; loop should adopt it
  SLACK-MENTION: <n> msg(s) from <names>   -> bot was @-mentioned at top level
  SLACK-THREAD-REPLY: <thread_ts> <n> ...  -> new replies in a thread the bot is in
  SLACK-WATCH-BROKEN: <error>              -> API failure; token/scope/membership

TRIGGER RULE (Hassam, 2026-08-06): the agent responds only when it is @-mentioned,
or when someone is talking in a thread it has already replied in. Everything else in
the channel is ignored — Hassam and Nouman also use it to talk to each other, and a
bot that answered every message would be noise. This is deliberately
**author-agnostic**: a mention from Nouman counts exactly like one from Hassam.

Three filtering traps, all learned from the real channel:

1. `conversations.history` does NOT return thread replies, so threads the bot is in
   must be polled separately via `conversations.replies`.
2. The agent's own past output is authored by *Hassam's own user id*, because an
   earlier integration posted through a user token. Author filtering is not enough;
   agent output is also recognised by its `:art:` prefix / "Sent using" footer.
3. Posts from the claudelocal bot itself are dropped at the read layer by bot id,
   so the bot cannot wake itself.

The loop advances the cursors in state.json, so a condition stays true until the
loop processes it. An identical marker is suppressed for RE_EMIT_AFTER seconds —
quiet enough to avoid spam, short enough that a dropped event self-heals.
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "state.json")
API = os.path.join(HERE, "slack_api.py")
SEEN = os.path.join(HERE, ".watch-last-emit.json")
RE_EMIT_AFTER = 300

# Job statuses that are finished; their threads stop being polled. Anything else —
# including awaiting_decision, waiting on a keep/discard reply — stays watched.
TERMINAL = ("posted", "discarded")

DEFAULT_BOT_UID = "U0BMZ8KV0BW"

# A dropped VPN or sleeping laptop produces a burst of DNS / TLS / reset errors that
# fix themselves. Those must not page like a revoked token does, so a transient
# failure stays silent until this many consecutive polls have failed (~20s apart).
TRANSIENT_TOLERANCE = 15
FAIL_KEY = "__consecutive_transient__"


def run(*args):
    """Invoke slack_api.py and return its parsed JSON, raising on a non-zero exit."""
    p = subprocess.run([sys.executable, API, *args], capture_output=True, text=True, timeout=90)
    if p.returncode != 0:
        tail = (p.stderr or p.stdout).strip().splitlines()
        raise RuntimeError(tail[-1] if tail else "unknown error")
    return json.loads(p.stdout)


def is_agent_output(msg):
    """Report whether a message is the agent's own output rather than someone talking to it."""
    text = (msg.get("text") or "").lstrip()
    return text.startswith(":art:") or "*Sent using*" in text


def mentions_bot(msg, bot_uid):
    """Report whether a message @-mentions the bot, which is half the trigger rule."""
    return ("<@%s>" % bot_uid) in (msg.get("text") or "")


def watched_threads(state):
    """Thread cursors the loop cares about: {thread_ts: last_seen_ts}.

    Union of threads the bot has posted in (`agent_threads`) and live job threads.
    A job's own cursor wins, since it is the one the loop maintains per design.
    """
    threads = dict(state.get("agent_threads") or {})
    for job in state.get("jobs") or []:
        tts = job.get("thread_ts")
        if tts and job.get("status") not in TERMINAL:
            threads[tts] = job.get("last_reply_ts") or tts
    return threads


def _load_seen():
    """Read the emit-memory file, discarding anything that is not a timestamp."""
    try:
        with open(SEEN) as f:
            last = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(last, dict):
        return {}
    return {k: v for k, v in last.items() if isinstance(v, (int, float))}


def _bump_transient(delta):
    """Increment the consecutive-transient counter, or reset it with delta=0."""
    seen = _load_seen()
    n = int(seen.get(FAIL_KEY, 0)) + delta if delta else 0
    seen[FAIL_KEY] = n
    try:
        with open(SEEN, "w") as f:
            json.dump(seen, f)
    except OSError:
        pass
    return n


def emit(markers):
    """Print markers, suppressing any identical one printed recently."""
    now = time.time()
    last = _load_seen()
    fresh = [m for m in markers if now - last.get(m, 0) >= RE_EMIT_AFTER]
    for m in fresh:
        print(m, flush=True)
        last[m] = now
    if fresh:
        last = {k: v for k, v in last.items() if now - v < RE_EMIT_AFTER * 20}
        try:
            with open(SEEN, "w") as f:
                json.dump(last, f)
        except OSError:
            pass


def main():
    """Run one poll: emit markers for anything the loop should wake for."""
    try:
        with open(STATE) as f:
            state = json.load(f)
    except (OSError, ValueError) as e:
        emit(["SLACK-WATCH-BROKEN: cannot read state.json (%s)" % e])
        return

    markers = []
    try:
        if not state.get("channel_id"):
            info = run("discover")
            if info["channels"]:
                markers.append("SLACK-CHANNEL-FOUND: " + " ".join(
                    "%s #%s" % (c["id"], c["name"]) for c in info["channels"]))
            elif info.get("warning"):
                markers.append("SLACK-WATCH-BROKEN: " + info["warning"])
            emit(markers)
            return

        channel = state["channel_id"]
        bot_uid = state.get("bot_user_id") or DEFAULT_BOT_UID

        # 1. top-level messages: only those that @-mention the bot
        args = ["history", channel]
        if state.get("last_ts"):
            args.append(state["last_ts"])
        hits = [m for m in run(*args)["messages"]
                if mentions_bot(m, bot_uid) and not is_agent_output(m)]
        if hits:
            who = ", ".join(sorted({m["user_name"] for m in hits}))
            markers.append("SLACK-MENTION: %d msg(s) from %s" % (len(hits), who))

        # 2. any new reply in a thread the bot is part of — no mention needed there
        for tts, cursor in watched_threads(state).items():
            replies = [m for m in run("thread", channel, tts)["messages"]
                       if float(m["ts"]) > float(cursor) and not is_agent_output(m)]
            if replies:
                who = ", ".join(sorted({m["user_name"] for m in replies}))
                markers.append("SLACK-THREAD-REPLY: %s %d reply(ies) from %s" % (
                    tts, len(replies), who))

        _bump_transient(0)  # a clean poll clears the failure streak
        emit(markers)
    except Exception as e:  # noqa: BLE001 - any failure is worth surfacing
        detail = str(e.args[0] if e.args else e)
        if "TRANSIENT:" in detail:
            # Network blip: stay silent and count. Only a sustained outage is worth
            # waking anyone for, and it clears itself the moment a poll succeeds.
            n = _bump_transient(1)
            if n == TRANSIENT_TOLERANCE:
                emit(["SLACK-WATCH-OFFLINE: no Slack connectivity for %d consecutive polls "
                      "(~%d min) — last error %s" % (n, n * 20 // 60, detail)])
            return
        _bump_transient(0)
        emit(["SLACK-WATCH-BROKEN: %s" % detail])


if __name__ == "__main__":
    main()
