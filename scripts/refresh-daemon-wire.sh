#!/usr/bin/env bash
# Vendor the daemon's wire contract into spec/vendor/daemon-wire.md: a header naming the daemon commit, then the
# daemon's docs/reference/wire-protocol.mdx byte for byte. Usage: scripts/refresh-daemon-wire.sh <daemon-checkout>
# Refuses a checkout whose wire doc has uncommitted changes, so the header's sha always holds that exact body.
set -euo pipefail
daemon="${1:?usage: scripts/refresh-daemon-wire.sh <path-to-daemon-checkout>}"
doc="docs/reference/wire-protocol.mdx"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/spec/vendor/daemon-wire.md"
[ -f "$daemon/$doc" ] || { echo "refresh-daemon-wire: $daemon/$doc not found" >&2; exit 1; }
if [ -n "$(git -C "$daemon" status --porcelain -- "$doc")" ]; then
  echo "refresh-daemon-wire: $daemon/$doc has uncommitted changes; commit it in the daemon first" >&2
  exit 1
fi
sha="$(git -C "$daemon" rev-parse HEAD)"
branch="$(git -C "$daemon" rev-parse --abbrev-ref HEAD)"
mkdir -p "$(dirname "$out")"
{
  printf '%s\n' "<!--"
  printf '%s\n' "Vendored wire contract. Do not edit; run scripts/refresh-daemon-wire.sh <daemon-checkout>."
  printf '%s\n' "source: viewportai/daemon ($branch)"
  printf '%s\n' "commit: $sha"
  printf '%s\n' "path: $doc"
  printf '%s\n' "Everything after the closing line of this comment is that file, byte for byte."
  printf '%s\n' "-->"
  git -C "$daemon" show "$sha:$doc"
} > "$out"
echo "refresh-daemon-wire: wrote $out from $sha"
