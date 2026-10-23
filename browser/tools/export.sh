#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Writes the commits of a checkout's xrio branch back to browser/patches, one
# patch file per commit, and lists them in browser/patches/series in the same
# order. A dependency on an xrio branch of its own is written the same way,
# into browser/patches/<path>, its path in src; a dependency the series
# patched whose xrio branch has no commits left loses its directory.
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
require_no_import_in_progress "$src"
require_no_am_in_progress "$src"
git -C "$src" rev-parse --verify --quiet refs/heads/xrio >/dev/null ||
  die "the checkout has no xrio branch: run import.sh first"
git -C "$src" merge-base --is-ancestor "$tag" xrio ||
  die "the xrio branch is not based on $version: run import.sh first"

# The dependencies to write: every one the series patches, and every one on
# an xrio branch, which may hold a dependency's first commits. A dependency
# that moved off its pinned revision some other way holds commits no series
# would apply in the same place.
patched=$(patched_dependencies)
moved=$(moved_xrio_dependencies "$src" "put its commits on an xrio branch, or run sync.sh")
dependencies=$(sorted_paths "$patched" "$moved")
# shellcheck disable=SC2086 # Dependency paths are single words.
require_clean "$src" $moved

# Every repository is checked before any file is written. Each is named by
# its path in src, "." for src itself, and exported from its base: the
# release tag, or the revision the release pins a dependency at.
repositories=(.)
while IFS= read -r path; do
  [[ -n $path ]] || continue
  require_dependency_xrio_branch "$src" "$version" "$path"
  directory=$(dependency_dir "$src" "$path")
  require_no_am_in_progress "$directory" "$src"
  require_clean "$directory"
  repositories+=("$path")
done <<<"$dependencies"

# Our own code is copied into the checkout, never committed there: a patch
# that held it would collide with the copy on every import.
[[ -z $(git -C "$src" diff --name-only "$tag" refs/heads/xrio -- xrio/) ]] ||
  die "a commit on the xrio branch changes files in xrio/: our code belongs in browser/xrio, not in a patch"
require_release_gitlinks "$src" "$version"

counts=()
for repository in "${repositories[@]}"; do
  directory=$(repository_dir "$src" "$repository")
  base=$(repository_base "$src" "$version" "$repository")
  # format-patch leaves merge commits out, so their changes would be lost.
  [[ -z $(git -C "$directory" rev-list --merges "$base..xrio") ]] ||
    die "the xrio branch of $directory has a merge commit: rebuild it with import.sh instead of merging"
  count=0
  for commit in $(git -C "$directory" rev-list --reverse "$base..xrio"); do
    subject=$(git -C "$directory" log -1 --format=%s "$commit")
    trailers=$(git -C "$directory" log -1 --format=%B "$commit" | git interpret-trailers --parse)
    grep -q '^License: ' <<<"$trailers" || die "the commit \"$subject\" in $directory has no License: trailer"
    grep -q '^Verified-By: ' <<<"$trailers" || die "the commit \"$subject\" in $directory has no Verified-By: trailer"
    count=$((count + 1))
  done
  counts+=("$count")
done

staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
for index in "${!repositories[@]}"; do
  repository=${repositories[$index]}
  directory=$(repository_dir "$src" "$repository")
  base=$(repository_base "$src" "$version" "$repository")
  out=$staging/repository-$index
  mkdir -p "$out/named"
  if (( counts[index] > 0 )); then
    # Without the commit hashes and the git version, which change on every
    # export, a patch file changes only when the patch does. Full blob ids
    # give import.sh's three-way merge the exact original of every file.
    # Personal and system git settings are ignored, and every option that
    # such settings could change is given here, so the files are the same
    # for everyone.
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -C "$directory" format-patch --quiet \
      --zero-commit --no-signature --no-numbered --full-index --keep-subject \
      --suffix=.patch --no-cover-letter --no-thread --no-attach --no-notes --no-signoff \
      --no-to --no-cc --no-add-header --src-prefix=a/ --dst-prefix=b/ --no-relative \
      -o "$out/numbered" "$base..xrio"
  fi

  # format-patch numbers the files (0001-...). The order lives in the series
  # instead, so that inserting a patch does not rename every later one.
  if [[ $repository == . ]]; then
    {
      echo "# The patches of Xrio Browser, applied in this order by tools/import.sh."
      echo "# Written by tools/export.sh from the commits of the xrio branch: change"
      echo "# the commits, not this file."
    } >"$out/series"
  else
    {
      echo "# The patches of Xrio Browser to $repository, applied in this order by"
      echo "# tools/import.sh. Written by tools/export.sh from the commits of its"
      echo "# xrio branch: change the commits, not this file."
    } >"$out/series"
  fi
  for numbered in "$out"/numbered/*.patch; do
    [[ -e $numbered ]] || continue
    name=$(basename "$numbered")
    name=${name#[0-9][0-9][0-9][0-9]-}
    [[ ! -e $out/named/$name ]] || die "two commits in $directory would both be saved as $name: give them different subjects"
    mv "$numbered" "$out/named/$name"
    echo "$name" >>"$out/series"
  done
done

for index in "${!repositories[@]}"; do
  repository=${repositories[$index]}
  out=$staging/repository-$index
  target=$(repository_patches "$repository")
  if [[ $repository == . ]]; then
    rm -f "$target"/*.patch
  else
    # A dependency's directory holds its series and patches only, so it is
    # replaced whole, and goes when no patch is left.
    rm -rf "$target"
    if (( counts[index] == 0 )); then
      parent=$(dirname "$target")
      while [[ $parent != "$browser_dir/patches" ]] && rmdir "$parent" 2>/dev/null; do
        parent=$(dirname "$parent")
      done
      echo "Removed the patches to $repository, whose xrio branch has none"
      continue
    fi
    mkdir -p "$target"
  fi
  for named in "$out"/named/*.patch; do
    [[ -e $named ]] || continue
    mv "$named" "$target/"
  done
  mv "$out/series" "$target/series"
  if [[ $repository == . ]]; then
    echo "Exported ${counts[index]} patches from the xrio branch on $version"
  else
    echo "Exported ${counts[index]} patches from the xrio branch of $repository"
  fi
done
