#!/usr/bin/env bash
# npm run test:upgrade: installs of older releases, filled by those releases and then updated to the code in this folder.
# Needs git and the tags v0.2.0 to v0.6.0. Those before v0.6.0 are in no public repository: OLD_RELEASES names a clone that has
# them. What that one lacks is taken from this one. Never fetch the old ones into a clone of the public one (docs/FORK.md).
# The bundle of a release is built once on a computer and kept in $UPGRADE_CACHE, under a name
# made from everything the release holds, its lock file too: another content is another name.
set -euo pipefail
cd "$(dirname "$0")/../.."
export UPGRADE_WORK="${UPGRADE_WORK:-$PWD/.upgrade-work}" WRANGLER_SEND_METRICS=false
cache="${UPGRADE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/brainlocker-upgrade}"
old="$(cd "${OLD_RELEASES:-.}" && pwd)"
tags=(v0.2.0 v0.3.2 v0.3.3 v0.4.0 v0.5.0 v0.5.1 v0.6.0)
here="$PWD"
holder() { local d; for d in "$old" "$here"; do git -C "$d" rev-parse --verify --quiet "$1^{tree}" >/dev/null && echo "$d" && return; done; return 1; }
for tag in "${tags[@]}"; do
  holder "$tag" >/dev/null && continue
  echo "test:upgrade did NOT run: neither $old nor this clone has the tag $tag. Our releases before 0.6.0 are in no public repository. Whoever has a clone with them starts it with OLD_RELEASES=<that clone> npm run test:upgrade" >&2
  exit 1
done
mkdir -p "$UPGRADE_WORK" "$cache"
UPGRADE_WORK="$(cd "$UPGRADE_WORK" && pwd)" cache="$(cd "$cache" && pwd)" # The builds below run in another folder.
half="$(mktemp -d "$cache/half-XXXXXX")"
trap 'rm -rf "$half"' EXIT

bundle() { # <tag>
  local kept src from
  from="$(holder "$1")"
  kept="$cache/$1-$(git -C "$from" rev-parse --verify --short=16 "$1^{tree}")" src="$half/$1"
  if [ ! -f "$kept/index.js" ]; then
    mkdir "$src"
    git -C "$from" archive "$1" | tar -x -C "$src"
    (cd "$src" && npm ci --legacy-peer-deps --ignore-scripts --silent && npx wrangler deploy --dry-run --outdir "$half/$1-out") >"$half/$1.log" 2>&1 || { cat "$half/$1.log"; return 1; }
    # In one step, so that nobody sees half of it. Whoever was faster has built the same.
    mv "$half/$1-out" "$kept" 2>/dev/null || [ -f "$kept/index.js" ]
  fi
  local out="$UPGRADE_WORK/${1//./}"
  [[ "$1" = v0.[56].* ]] && out="$UPGRADE_WORK/r${out##*/v}" # v050 is the code in this folder, below.
  rm -rf "$out"
  ln -s "$kept" "$out"
}
builds=()
for tag in "${tags[@]}"; do bundle "$tag" & builds+=($!); done
npx wrangler deploy --dry-run --outdir "$UPGRADE_WORK/v050" >"$half/now.log" 2>&1 || { cat "$half/now.log"; exit 1; }
for pid in "${builds[@]}"; do wait "$pid"; done
npx vitest run test/upgrade --testTimeout=1200000 --hookTimeout=300000 "$@"
