#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/home" "$work/tmp"
isolated() {
  env -i HOME="$work/home" TMPDIR="$work/tmp" PATH=/usr/bin:/bin "$@"
}
tar -xzf "$1" -C "$work"
cd "$work"
mv harnexus "release folder"
ln -s "release folder/harnexus" harnexus

# A failed setup must leave the next invocation able to install the runtime.
mv "release folder/bin/bun" bun
ln -s /usr/bin/false "release folder/bin/bun"
if isolated ./harnexus --help > failed.out 2> failed.err; then
  exit 1
fi
test ! -s failed.out
grep -q 'setup failed' failed.err
mv -f bun "release folder/bin/bun"

isolated ./harnexus --help > first.out
grep -q '^usage:' first.out
isolated ./harnexus --help > next.out 2> next.err
cmp first.out next.out
test ! -s next.err
cd "release folder"
test -x bin/harnexus-codex
test -x node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude
isolated bin/bun --no-env-file --config=/dev/null --no-install -e 'await import("@anthropic-ai/claude-agent-sdk")'
isolated bin/bun --no-env-file --config=/dev/null --no-install -e '
  await import("@cursor/sdk");
  const { SqliteLocalAgentStore } = await import("@cursor/sdk/sqlite");
  const options = { workspaceRef: process.cwd(), stateRoot: `${process.env.HOME}/cursor-state` };
  const agent = { agentId: "test-agent", cwd: options.workspaceRef, status: "idle", createdAt: 1, updatedAt: 1 };
  const store = await SqliteLocalAgentStore.open(options);
  await store.agents.create({ agent });
  await store.dispose();
  const reopened = await SqliteLocalAgentStore.open(options);
  if ((await reopened.agents.get({ agentId: agent.agentId }))?.agentId !== agent.agentId) throw new Error("Cursor SQLite persistence failed");
  await reopened.dispose();
'
isolated node_modules/@cursor/sdk-darwin-arm64/bin/rg --version > /dev/null
isolated node_modules/@cursor/sdk-darwin-arm64/bin/cursorsandbox --help > /dev/null
