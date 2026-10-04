#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Writes the commits of a checkout's xrio branch back to browser/patches, one
# patch file per commit, and lists them in browser/patches/series in the same
# order.
#
#   browser/tools/export.sh CHROMIUM_SRC
#
# Every commit message must end with these two trailers, or nothing is
# written:
#
#   License: AGPL-3.0-only
#   Verified-By: the test that shows the patch still works
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: export.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
tag="refs/tags/$version"
# An unfinished import or uncommitted work would leave patches out of the
# export, and then out of the repository.
require_no_am_in_progress "$src"
require_clean "$src"
git -C "$src" rev-parse --verify --quiet refs/heads/xrio >/dev/null ||
  die "the checkout has no xrio branch: run import.sh first"
git -C "$src" merge-base --is-ancestor "$tag" xrio ||
  die "the xrio branch is not based on $version: run import.sh first"
# format-patch leaves merge commits out, so their changes would be lost.
[[ -z $(git -C "$src" rev-list --merges "$tag..xrio") ]] ||
  die "the xrio branch has a merge commit: rebuild it with import.sh instead of merging"

# Our own code is copied into the checkout, never committed there: a patch
# that held it would collide with the copy on every import.
[[ -z $(git -C "$src" diff --name-only "$tag" refs/heads/xrio -- xrio/) ]] ||
  die "a commit on the xrio branch changes files in xrio/: our code belongs in browser/xrio, not in a patch"

# Every commit is checked before any file is written.
count=0
for commit in $(git -C "$src" rev-list --reverse "$tag..xrio"); do
  subject=$(git -C "$src" log -1 --format=%s "$commit")
  trailers=$(git -C "$src" log -1 --format=%B "$commit" | git interpret-trailers --parse)
  grep -q '^License: ' <<<"$trailers" || die "the commit \"$subject\" has no License: trailer"
  grep -q '^Verified-By: ' <<<"$trailers" || die "the commit \"$subject\" has no Verified-By: trailer"
  count=$((count + 1))
done

staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
if (( count > 0 )); then
  # Without the commit hashes and the git version, which change on every
  # export, a patch file changes only when the patch does. Full blob ids give
  # import.sh's three-way merge the exact original of every file. Personal and
  # system git settings are ignored, and every option that such settings
  # could change is given here, so the files are the same for everyone.
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -C "$src" format-patch --quiet \
    --zero-commit --no-signature --no-numbered --full-index --keep-subject \
    --suffix=.patch --no-cover-letter --no-thread --no-attach --no-notes --no-signoff \
    --no-to --no-cc --no-add-header --src-prefix=a/ --dst-prefix=b/ --no-relative \
    -o "$staging/numbered" "$tag..xrio"
fi

# format-patch numbers the files (0001-...). The order lives in the series
# instead, so that inserting a patch does not rename every later one.
mkdir "$staging/named"
{
  echo "# The patches of Xrio Browser, applied in this order by tools/import.sh."
  echo "# Written by tools/export.sh from the commits of the xrio branch: change"
  echo "# the commits, not this file."
} >"$staging/series"
for numbered in "$staging"/numbered/*.patch; do
  [[ -e $numbered ]] || continue
  name=$(basename "$numbered")
  name=${name#[0-9][0-9][0-9][0-9]-}
  [[ ! -e $staging/named/$name ]] || die "two commits would both be saved as $name: give them different subjects"
  mv "$numbered" "$staging/named/$name"
  echo "$name" >>"$staging/series"
done

rm -f "$browser_dir"/patches/*.patch
for named in "$staging"/named/*.patch; do
  [[ -e $named ]] || continue
  mv "$named" "$browser_dir/patches/"
done
mv "$staging/series" "$browser_dir/patches/series"
echo "Exported $count patches from the xrio branch on $version"
