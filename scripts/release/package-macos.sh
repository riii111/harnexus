#!/usr/bin/env bash
set -euo pipefail

tag=${1:-}
if [[ ! $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || $(uname -sm) != "Darwin arm64" ]]; then
  echo "usage: bash scripts/release/package-macos.sh vX.Y.Z (Apple silicon Mac)" >&2
  exit 2
fi

cd "$(git rev-parse --show-toplevel)"
commit=$(git rev-parse HEAD)
if tagged=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") && [[ $tagged != "$commit" ]]; then
  echo "$tag already points to another commit" >&2
  exit 1
fi
out="$PWD/dist/$tag"
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
root="$stage/harnexus"
mkdir "$root"
git archive "$commit" LICENSE package.json bun.lock bin/harnexus-codex src \
  ':!*.test.ts' ':!**/testing/**' | tar -xf - -C "$root"
git show "$commit:scripts/release/harnexus" > "$root/harnexus"
chmod 755 "$root/harnexus"

version=$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' "$root/package.json")
hash=$(git show "$commit:flake.nix" | sed -n '/asset = "bun-darwin-aarch64.zip"/{n;s/.*"sha256-\([^"]*\)".*/\1/p;}')
curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-darwin-aarch64.zip" -o "$stage/bun.zip"
if [[ $(openssl dgst -sha256 -binary "$stage/bun.zip" | openssl base64) != "$hash" ]]; then
  echo "Bun archive does not match flake.nix" >&2
  exit 1
fi
unzip -p "$stage/bun.zip" bun-darwin-aarch64/bun > "$root/bin/bun"
chmod 755 "$root/bin/bun"
curl -fsSL "https://raw.githubusercontent.com/oven-sh/bun/bun-v$version/LICENSE.md" -o "$root/BUN-LICENSE.md"

archive="harnexus-$tag-darwin-arm64.tar.gz"
git show "$commit:scripts/release/harnexus.rb.in" > "$stage/harnexus.rb.in"
git show "$commit:scripts/release/test-macos.sh" > "$stage/test-macos.sh"
cd "$out"
COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname wheel \
  -czf "$archive" -C "$stage" harnexus
bash "$stage/test-macos.sh" "$PWD/$archive"
shasum -a 256 "$archive" > SHA256SUMS
sed -e "s/@TAG@/$tag/g" -e "s/@VERSION@/${tag#v}/" -e "s/@SHA256@/$(cut -d ' ' -f 1 SHA256SUMS)/" \
  "$stage/harnexus.rb.in" > harnexus.rb
