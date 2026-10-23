#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Applies the patch series to a Chromium checkout: starts the `xrio` branch at
# the release tag and turns every patch in browser/patches/series into a
# commit on it, in order. A dependency with patches of its own, in
# browser/patches/<path>/series, gets an `xrio` branch too, started at the
# revision the release pins it at. It also copies our own code, browser/xrio,
# into the checkout.
#
#   browser/tools/import.sh CHROMIUM_SRC
#   browser/tools/import.sh --continue CHROMIUM_SRC
#
# Sync the checkout to the pinned version first (sync.sh). If an xrio branch
# already holds commits, they are kept on a backup branch before it is reset.
# A dependency on an xrio branch that the series no longer patches goes back
# to its pinned revision, its branch kept only as a backup.
#
# Patches are applied with three-way merges, so a patch whose surroundings
# changed in a new Chromium version still applies when git can merge it. When
# it cannot, git stops with conflict markers in the files of that repository:
# resolve them, `git add` the files, run `git am --continue` there, then
# `import.sh --continue` to apply the repositories that remain, and save the
# result with export.sh. git remembers each resolution (rerere), so the same
# conflict is resolved only once. Until the import finishes, export.sh,
# build.sh and sync.sh refuse the checkout, which holds only some of the
# patches; import.sh without --continue starts it again.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

continuing=false
if [[ ${1:-} == --continue ]]; then
  continuing=true
  shift
fi
(( $# == 1 )) || die "usage: import.sh [--continue] CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
tag="refs/tags/$version"
marker=$(import_marker "$src")

# Prints the patch files of a repository, named by its path in src, in the
# order of its series, and fails if the series names a file that does not
# exist.
series_patches() {
  local repository=$1 directory line
  directory=$(repository_patches "$repository")
  # The `|| [[ -n $line ]]` keeps a last line that has no newline after it.
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    [[ -f $directory/$line ]] || die "the series of $(repository_name "$repository") names $line, which does not exist"
    echo "$directory/$line"
  done <"$directory/series"
}

# Removes the first line of the marker, and the marker with the last one.
finish_first() {
  local left
  left=$(tail -n +2 "$marker")
  if [[ -n $left ]]; then
    printf '%s\n' "$left" >"$marker.new"
    mv "$marker.new" "$marker"
  else
    rm "$marker"
  fi
}

# Applies the patches of the repositories the marker still lists, in its
# order, removing each from the marker once its patches are commits.
apply_remaining() {
  local repository directory list patch patches
  while [[ -e $marker ]]; do
    repository=$(head -n 1 "$marker")
    directory=$(repository_dir "$src" "$repository") || exit
    list=$(series_patches "$repository") || exit
    patches=()
    while IFS= read -r patch; do patches+=("$patch"); done <<<"$list"
    # -k keeps each subject exactly as written, as export.sh does, and
    # --keep-cr the carriage returns of files with Windows line endings, which
    # some dependencies have, so that their patches apply as exported.
    git -C "$directory" am --3way --keep --keep-cr "${patches[@]}" ||
      die "a patch to $(repository_name "$repository") stopped at a conflict: resolve it in $directory, git add the files and run git am --continue there, then import.sh --continue $src"
    echo "Applied ${#patches[@]} patches to $(repository_name "$repository") on its xrio branch"
    finish_first
  done
}

if $continuing; then
  [[ -e $marker ]] || die "no import of the patches into $src is unfinished"
  repository=$(head -n 1 "$marker")
  [[ $repository != "$import_resetting" ]] ||
    die "the import into $src stopped while it reset the branches, before any patch applied: start it again with import.sh"
  directory=$(repository_dir "$src" "$repository")
  require_no_am_in_progress "$directory" "$src"
  # A `git am --abort` or `--skip` also ends the stopped import, without some
  # of its commits, and so does a failure before its patches were applied:
  # continuing would then leave patches out.
  list=$(series_patches "$repository")
  expected=0
  while IFS= read -r _; do expected=$((expected + 1)); done <<<"$list"
  base=$(repository_base "$src" "$version" "$repository")
  applied=$(git -C "$directory" rev-list --count "$base..xrio" 2>/dev/null || echo 0)
  (( applied == expected )) ||
    die "the xrio branch of $(repository_name "$repository") holds $applied commits where its series has $expected patches: start the import again with import.sh"
  echo "Applied $expected patches to $(repository_name "$repository") on its xrio branch"
  finish_first
  apply_remaining
  echo "Finished importing the patches into $src"
  exit 0
fi

require_no_am_in_progress "$src"
# The source must already be at the pinned version: switching to a new tag
# here would leave every dependency at the old one.
actual=$(source_version "$src")
[[ $actual == "$version" ]] || die "the checkout is at $actual, not the pinned $version: run sync.sh first"
git -C "$src" rev-parse --verify --quiet "$tag^{commit}" >/dev/null ||
  die "the checkout has no tag $version: run sync.sh first"

# The dependencies this import changes: those the series patches, and those
# on an xrio branch from an earlier import, which it puts back. A dependency
# that moved off its pinned revision some other way is not ours to reset.
patched=$(patched_dependencies)
moved=$(moved_xrio_dependencies "$src" "run sync.sh first")
dependencies=$(sorted_paths "$patched" "$moved")

# Whether a repository takes patches from its series: src does, and so does
# each dependency with a series; the others go back to their pinned revisions.
takes_patches() {
  [[ $1 == . ]] || grep -qxF "$1" <<<"$patched"
}

# Every repository is checked before any of them changes: a refusal halfway
# would leave some of them reset and the others not.
repositories=(.)
while IFS= read -r path; do
  if [[ -n $path ]]; then repositories+=("$path"); fi
done <<<"$dependencies"
for repository in "${repositories[@]}"; do
  # The base first: a path the release does not pin is no dependency at all.
  base=$(repository_base "$src" "$version" "$repository")
  directory=$(repository_dir "$src" "$repository")
  require_no_am_in_progress "$directory" "$src"
  # The base of a dependency must be in its repository, as a sync leaves it.
  git -C "$directory" rev-parse --verify --quiet "$base^{commit}" >/dev/null ||
    die "$(repository_name "$repository") does not have the revision $version pins: run sync.sh first"
  if takes_patches "$repository"; then
    series_patches "$repository" >/dev/null
    # git am creates commits, so it needs a committer name and email in each
    # repository it applies patches to, a dependency's own configuration
    # included. Checked now, before a branch is reset, rather than when the
    # first patch fails.
    git -C "$directory" var GIT_COMMITTER_IDENT >/dev/null 2>&1 ||
      die "git has no committer identity in $directory: set user.name and user.email with git config"
  fi
  [[ $repository == . ]] || require_clean "$directory"
done
# The dependencies' gitlinks are theirs to change; anything else in src is not.
# shellcheck disable=SC2086 # Dependency paths are single words.
require_clean "$src" $moved

# Our code goes in before the branches change. A copy that cannot be made, or
# a copy that was changed in the checkout, then stops the import with the
# patches still in place.
copy_xrio "$src"

# Keeps a repository's xrio branch on a backup branch when it holds commits
# beyond the repository's base.
back_up() {
  local repository=$1 directory=$2 base=$3 backup_prefix backup backup_index=0
  git -C "$directory" rev-parse --verify --quiet refs/heads/xrio >/dev/null || return 0
  [[ -n $(git -C "$directory" rev-list "$base..xrio") ]] || return 0
  backup_prefix="xrio-backup-$(date -u +%Y%m%dT%H%M%SZ)"
  backup=$backup_prefix
  # A reused timestamp must not stop the next import.
  while git -C "$directory" show-ref --verify --quiet "refs/heads/$backup"; do
    backup_index=$((backup_index + 1))
    backup="$backup_prefix-$backup_index"
  done
  git -C "$directory" branch "$backup" xrio
  echo "Kept the previous xrio branch of $(repository_name "$repository") as $backup"
}

echo "$import_resetting" >"$marker.new"
for repository in "${repositories[@]}"; do
  if takes_patches "$repository" && [[ -n $(series_patches "$repository") ]]; then
    echo "$repository" >>"$marker.new"
  fi
done
# Listed before the first branch changes, so that a stop anywhere, at a
# conflict or before, leaves a record of what remains, which --continue and
# the other tools read.
mv "$marker.new" "$marker"

for repository in "${repositories[@]}"; do
  directory=$(repository_dir "$src" "$repository")
  base=$(repository_base "$src" "$version" "$repository")
  back_up "$repository" "$directory" "$base"
  if takes_patches "$repository"; then
    git -C "$directory" switch --quiet --force-create xrio "$base"
    git -C "$directory" config rerere.enabled true
  else
    # The series no longer patches it: back at its pinned revision, as a sync
    # leaves it, with its commits on the backup branch.
    git -C "$directory" switch --quiet --detach "$base"
    git -C "$directory" branch --quiet -D xrio
    echo "Put $repository back at the revision $version pins"
  fi
done

# Every branch is reset: what is left is to apply the patches.
finish_first
if [[ ! -e $marker ]]; then
  echo "No series holds a patch: xrio is $version unchanged"
  exit 0
fi
apply_remaining
