#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Applies the patch series to a Chromium checkout: starts the `xrio` branch at
# the release tag and turns every patch in browser/patches/series into a
# commit on it, in order. It also copies our own code, browser/xrio, into
# the checkout.
#
#   browser/tools/import.sh CHROMIUM_SRC
#
# Sync the checkout to the pinned version first (sync.sh). If the xrio branch
# already holds commits, they are kept on a backup branch before it is reset.
#
# Patches are applied with three-way merges, so a patch whose surroundings
# changed in a new Chromium version still applies when git can merge it. When
# it cannot, git stops with conflict markers in the files: resolve them,
# `git add` the files, run `git am --continue`, and save the result with
# export.sh. git remembers each resolution (rerere), so the same conflict is
# resolved only once.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: import.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
tag="refs/tags/$version"
require_clean "$src"
require_no_am_in_progress "$src"
# The source must already be at the pinned version: switching to a new tag
# here would leave every dependency at the old one.
actual=$(source_version "$src")
[[ $actual == "$version" ]] || die "the checkout is at $actual, not the pinned $version: run sync.sh first"
git -C "$src" rev-parse --verify --quiet "$tag^{commit}" >/dev/null ||
  die "the checkout has no tag $version: run sync.sh first"
# git am creates commits, so it needs a committer name and email. Checked now,
# before the branch is reset, rather than when the first patch fails.
git -C "$src" var GIT_COMMITTER_IDENT >/dev/null 2>&1 ||
  die "git has no committer identity in $src: set user.name and user.email with git config"

# Reading the series before touching the checkout, so that a missing patch
# file stops the import before anything changes.
patches=()
# The `|| [[ -n $line ]]` keeps a last line that has no newline after it.
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
  [[ -f $browser_dir/patches/$line ]] || die "patches/series names $line, which does not exist"
  patches+=("$browser_dir/patches/$line")
done <"$browser_dir/patches/series"

# Our code goes in before the branch changes. A copy that cannot be made, or a
# copy that was changed in the checkout, then stops the import with the
# patches still in place.
copy_xrio "$src"

if git -C "$src" rev-parse --verify --quiet refs/heads/xrio >/dev/null &&
  [[ -n $(git -C "$src" rev-list "$tag..xrio") ]]; then
  backup_prefix="xrio-backup-$(date -u +%Y%m%dT%H%M%SZ)"
  backup=$backup_prefix
  backup_index=0
  # A reused timestamp must not stop the next import.
  while git -C "$src" show-ref --verify --quiet "refs/heads/$backup"; do
    backup_index=$((backup_index + 1))
    backup="$backup_prefix-$backup_index"
  done
  git -C "$src" branch "$backup" xrio
  echo "Kept the previous xrio branch as $backup"
fi

git -C "$src" switch --quiet --force-create xrio "$tag"
git -C "$src" config rerere.enabled true

if (( ${#patches[@]} == 0 )); then
  echo "patches/series is empty: xrio is $version unchanged"
  exit 0
fi
# -k keeps each subject exactly as written, as export.sh does.
git -C "$src" am --3way --keep "${patches[@]}"
echo "Applied ${#patches[@]} patches to $version on the xrio branch"
