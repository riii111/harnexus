#!/usr/bin/env bash
set -euo pipefail

base=${1:?expected the pull request base SHA}
if git diff --quiet "$base" HEAD -- bun.lock package.json bunfig.toml .npmrc; then
  echo 'Dependency files are unchanged.'
  exit 0
fi

# Use the same registry for both snapshots, independent of PR-supplied configuration.
snapshot=$(mktemp -d)
trap 'rm -rf "$snapshot"' EXIT
read_snapshot() {
  git show "$1:package.json" > "$snapshot/package.json"
  git show "$1:bun.lock" > "$snapshot/bun.lock"
}

read_snapshot "$base"
status=0
report=$(bun audit --cwd "$snapshot" --json) || status=$?
ignore=()
if (( status != 0 )); then
  # Bun also exits 1 on registry errors. Only accept a report with advisory IDs.
  if (( status != 1 )) || ! ids=$(jq -er '
    select(type == "object") | .[][] | .id |
    if type == "number" then . else error("invalid advisory ID") end
  ' <<< "$report"); then
    echo 'Cannot establish the base dependency audit.' >&2
    exit 1
  fi
  while read -r id; do
    ignore+=(--ignore "$id")
  done <<< "$ids"
fi

# HEAD is GitHub's test merge, so changes already on the base are included.
read_snapshot HEAD
bun audit --cwd "$snapshot" "${ignore[@]}"
