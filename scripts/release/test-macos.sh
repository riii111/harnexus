#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$1" -C "$work"
cd "$work"
mv harnexus "release folder"
ln -s "release folder/harnexus" harnexus

# A failed setup must leave the next invocation able to install the runtime.
mv "release folder/bin/bun" bun
ln -s /usr/bin/false "release folder/bin/bun"
if ./harnexus --help > failed.out 2> failed.err; then
  exit 1
fi
test ! -s failed.out
grep -q 'setup failed' failed.err
mv -f bun "release folder/bin/bun"

./harnexus --help > first.out
grep -q '^usage:' first.out
./harnexus --help > next.out 2> next.err
cmp first.out next.out
test ! -s next.err
cd "release folder"
test -x bin/harnexus-codex
test -x node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude
bin/bun --no-env-file --config=/dev/null --no-install -e 'await import("@anthropic-ai/claude-agent-sdk")'
