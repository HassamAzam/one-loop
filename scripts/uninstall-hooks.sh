#!/bin/sh
# uninstall-hooks.sh -- reverse scripts/install-hooks.sh: remove every One Loop
# hook entry (recognized by "one-loop/hooks" in the command) from
# ~/.claude/settings.json, leaving all other hooks and settings untouched.
# Backs up first. Idempotent: safe to run when nothing is installed.
set -eu

SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"

command -v jq >/dev/null 2>&1 || {
  echo "ERROR: jq is required (brew install jq)." >&2; exit 1; }

if [ ! -f "$SETTINGS" ]; then
  echo "Nothing to do: $SETTINGS does not exist."
  exit 0
fi
jq empty "$SETTINGS" || {
  echo "ERROR: $SETTINGS is not valid JSON; fix it manually first (refusing to overwrite)." >&2
  exit 1; }

BEFORE=$(jq '[.hooks? // {} | .[][]? | .hooks[]? | select((.command // "") | contains("one-loop/hooks"))] | length' "$SETTINGS")
if [ "$BEFORE" = "0" ]; then
  echo "Nothing to do: no One Loop hook entries found in $SETTINGS."
  exit 0
fi

BACKUP="$SETTINGS.oneloop-backup-$(date +%Y%m%d-%H%M%S)-$$"
cp -p "$SETTINGS" "$BACKUP"
echo "Backed up $SETTINGS -> $BACKUP"

TMP=$(mktemp "${TMPDIR:-/tmp}/oneloop-settings.XXXXXX")
trap 'rm -f "$TMP"' EXIT

jq '
  .hooks = ((.hooks // {})
    | with_entries(
        .value |= (
          map(.hooks |= map(select(((.command // "") | contains("one-loop/hooks")) | not)))
          | map(select((.hooks | length) > 0))
        )
      )
    | with_entries(select((.value | length) > 0)))
  | if .hooks == {} then del(.hooks) else . end
' "$SETTINGS" > "$TMP"

jq empty "$TMP" || {
  echo "ERROR: edit produced invalid JSON; $SETTINGS left untouched." >&2; exit 1; }
mv "$TMP" "$SETTINGS"
trap - EXIT

echo "Removed $BEFORE One Loop hook command(s) from $SETTINGS"
