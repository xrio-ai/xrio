#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Says whether a checkout's xrio branches hold exactly the patches of this
# directory's series, compared by content (git patch-id): src's from the
# release tag, and each patched dependency's from the revision the release
# pins it at. A build's records name the input hash, which covers the patch
# files, but the build compiles the checkout's commits, so a record means what
# it says only where the two are the same.
#
#   browser/tools/check-series.sh CHROMIUM_SRC
#
# It prints one line and exits with its status:
#
#   same                               0, the branches hold the series
#   version <checkout's> <pinned>      3, the source is another Chromium version
#   patches <repository>...            3, naming src or each dependency path
#                                         whose xrio branch differs from its
#                                         series, or that has none, and each
#                                         dependency off the revision the
#                                         release pins that no series patches
#
# and, for a difference, says on its error output what differs and what to do.
# Any other status means it could not read the checkout or the series.
#
# It reads the branches named xrio, not what is checked out, and leaves
# uncommitted changes to the checks that read them (require_patched_checkout
# in common.sh). A commit that changes no file has no patch id, so it is not
# counted.
set -euo pipefail
# So that a command that fails inside $(...) fails the whole check, and never
# reads as a branch without patches.
shopt -s inherit_errexit
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: check-series.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
actual=$(source_version "$src")
if [[ $actual != "$version" ]]; then
  echo "version $actual $version"
  echo "the checkout's source is $actual, not the pinned $version: run sync.sh, then import.sh" >&2
  exit 3
fi

# The patch ids of a series' patches, or of a branch's commits from a base,
# one per line in order.
series_ids() {
  local patches=$1 list patch
  # Read whole first, so that a series that cannot be read fails here.
  list=$(<"$patches/series")
  while IFS= read -r patch; do
    [[ -z $patch || $patch == \#* ]] && continue
    git patch-id --stable <"$patches/$patch" | cut -d' ' -f1
  done <<<"$list"
}
branch_ids() {
  local directory=$1 base=$2 commits commit
  commits=$(git -C "$directory" log --reverse --format=%H "$base..refs/heads/xrio")
  while IFS= read -r commit; do
    [[ -n $commit ]] || continue
    git -C "$directory" show "$commit" | git patch-id --stable | cut -d' ' -f1
  done <<<"$commits"
}

dependencies=$(patched_dependencies)
differing=()
repositories=(.)
while IFS= read -r path; do
  if [[ -n $path ]]; then repositories+=("$path"); fi
done <<<"$dependencies"
for repository in "${repositories[@]}"; do
  directory=$(repository_dir "$src" "$repository")
  base=$(repository_base "$src" "$version" "$repository")
  patches=$(repository_patches "$repository")
  expected=$(series_ids "$patches")
  # A dependency the series has only begun to patch may have no xrio branch
  # yet: it holds none of the patches.
  if ! git -C "$directory" show-ref --verify --quiet refs/heads/xrio; then
    differing+=("$(repository_name "$repository")")
    echo "$directory has no xrio branch: run import.sh" >&2
    continue
  fi
  # Assigned apart, so that a failure to read the branch stops the check.
  held=$(branch_ids "$directory" "$base")
  if [[ $held != "$expected" ]]; then
    differing+=("$(repository_name "$repository")")
    echo "the xrio branch of $directory does not hold exactly the patches of $patches: run export.sh, or import.sh" >&2
  fi
done
# A dependency off its revision that no series patches puts changes in a
# build that no patch holds, which build.sh refuses and import.sh puts back.
moved=$(moved_dependencies "$src")
while IFS= read -r path; do
  if [[ -n $path ]] && ! grep -qxF "$path" <<<"$dependencies"; then
    differing+=("$path")
    echo "the dependency $path is not at the revision $version pins, and browser/patches has no patches for it: run export.sh, or import.sh" >&2
  fi
done <<<"$moved"
if (( ${#differing[@]} )); then
  echo "patches ${differing[*]}"
  exit 3
fi
echo same
