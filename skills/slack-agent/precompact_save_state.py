#!/usr/bin/env python3
"""PreCompact hook for the slack-agent skill.

Compaction cannot be *triggered* by a hook — this does the achievable and actually
useful half: right before context is summarized, it snapshots the in-flight design
jobs to disk and hands Claude a short digest via `additionalContext`, so nothing
about an unfinished job is lost when the transcript is compressed.

Reads the hook payload as JSON on stdin, writes JSON to stdout. Never blocks
compaction: any failure exits 0 with no decision, because losing a digest is far
better than wedging the session.

Wire up in ~/.claude/settings.json:

  "hooks": {
    "PreCompact": [
      {"hooks": [{"type": "command",
                  "command": "python3 ~/.claude/skills/slack-agent/precompact_save_state.py"}]}
    ]
  }
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "state.json")
SNAPSHOT = os.path.join(HERE, "last-precompact.json")


def main():
    """Snapshot unfinished design jobs and hand Claude a digest via additionalContext."""
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        payload = {}

    try:
        with open(STATE) as f:
            state = json.load(f)
    except (OSError, ValueError):
        print(json.dumps({}))
        return

    jobs = state.get("jobs") or []
    open_jobs = [j for j in jobs if j.get("status") not in ("posted", "abandoned")]

    snapshot = {
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "trigger": payload.get("trigger"),
        "channel": state.get("channel_name"),
        "last_ts": state.get("last_ts"),
        "open_jobs": open_jobs,
    }
    try:
        with open(SNAPSHOT, "w") as f:
            json.dump(snapshot, f, indent=2)
    except OSError:
        pass

    if not open_jobs:
        print(json.dumps({}))
        return

    lines = []
    for j in open_jobs:
        lines.append("- thread %s | ticket %s | status %s | %d design file(s) | %s" % (
            j.get("thread_ts", "?"),
            j.get("ticket") or "none named",
            j.get("status", "?"),
            len(j.get("design_paths") or []),
            (j.get("brief") or "")[:100],
        ))

    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreCompact",
            "additionalContext": (
                "slack-agent has %d unfinished design job(s); full state is in "
                "~/.claude/skills/slack-agent/state.json (snapshot: last-precompact.json). "
                "Do not lose these:\n%s" % (len(open_jobs), "\n".join(lines))
            ),
        }
    }))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 - never block a compaction
        print(json.dumps({}))
