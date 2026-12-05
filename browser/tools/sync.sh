#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Puts a Chromium checkout at the version in browser/chromium_version.txt:
# fetches the release tag, checks it out in src and syncs every dependency to
# it.
#
#   browser/tools/sync.sh CHROMIUM_SRC
#
# CHROMIUM_SRC is the `src` directory of a checkout made with depot_tools'
# `fetch chromium`, and depot_tools must be on PATH. The xrio branch is left
# as it is, and so is each patched dependency's; run import.sh afterwards to
# put the patches back on top.
# XRIO_SYNC_JOBS sets how many repositories are fetched at once (6 by
# default).
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: sync.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
require_no_import_in_progress "$src"
require_no_am_in_progress "$src"
# The dependencies on xrio branches of their own, which import.sh put there,
# are synced too, after the same checks as src. Any other dependency off its
# pinned revision holds changes the sync would throw away.
moved=$(moved_xrio_dependencies "$src" "check it out at that revision, or put its commits on an xrio branch")
while IFS= read -r path; do
  [[ -n $path ]] || continue
  require_no_am_in_progress "$src/$path" "$src"
  require_clean "$src/$path"
done <<<"$moved"
# shellcheck disable=SC2086 # Dependency paths are single words.
require_clean "$src" $moved
command -v gclient >/dev/null || die "gclient not found: put depot_tools on PATH"

# gclient fetches without tags, so a fresh checkout may not have this one.
git -C "$src" fetch --quiet --no-tags origin "+refs/tags/$version:refs/tags/$version"
# On a branch that tracks no remote, such as xrio, gclient would try to rebase
# the branch onto the new version. Detached, it only moves HEAD.
git -C "$src" switch --quiet --detach
while IFS= read -r path; do
  if [[ -n $path ]]; then git -C "$src/$path" switch --quiet --detach; fi
done <<<"$moved"

# Chromium's source server limits how fast anonymous clients may fetch (HTTP
# 429), so fetch with few parallel jobs, and retry the whole sync after a
# pause rather than fail on the first refusal.
jobs=${XRIO_SYNC_JOBS:-6}
# A checkout that also targets Windows runs Chromium's win_toolchain hook,
# which would download Microsoft's toolchain from Google's storage, open to
# Google's own machines only, and mount a case-insensitive file system inside
# src for it. A sync never fetches the toolchain: build.sh sets it up for each
# Windows build from where it lies (XRIO_WIN_TOOLCHAIN).
export DEPOT_TOOLS_WIN_TOOLCHAIN=0
attempts=5
for attempt in $(seq "$attempts"); do
  echo "== $(date -u +%FT%TZ) syncing to $version, attempt $attempt of $attempts"
  # -D deletes dependencies that this version no longer uses; --reset and
  # --force discard local changes inside dependencies.
  if (cd "$src/.." && gclient sync -D --force --reset --jobs "$jobs" --revision "src@refs/tags/$version"); then
    actual=$(source_version "$src")
    [[ $actual == "$version" ]] || die "after the sync, the source says it is $actual"
    echo "== $(date -u +%FT%TZ) $src is at $version"
    exit 0
  fi
  if (( attempt < attempts )); then
    sleep 120
  fi
done
die "gclient sync failed $attempts times"
