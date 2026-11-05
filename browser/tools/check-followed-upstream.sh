#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Compares the upstream files that Xrio's code copies behavior or tables from,
# which browser/followed_upstream.txt lists by path and blob, with the same
# paths in the pinned Chromium release. A test that holds a copy against a
# fixed capture keeps passing when upstream moves, so this is what notices.
#
#   browser/tools/check-followed-upstream.sh CHROMIUM_SRC
#   browser/tools/check-followed-upstream.sh --update CHROMIUM_SRC
#
# It lists each path that differs, a file by its blob and a directory by its
# tree, what follows it and the command that shows how it changed, and fails.
# Once the code that follows it has been read against the new text and changed
# as it needs, --update records the release's ids. A path the release no longer
# has is never updated, since no id can say where its behavior went: change
# that line by hand.
#
# It reads the release's own objects, so patches on the checkout's branches
# change nothing, but every repository the list names must be synced to the
# pinned version.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

updating=false
if [[ ${1:-} == --update ]]; then
  updating=true
  shift
fi
(( $# == 1 )) || die "usage: check-followed-upstream.sh [--update] CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
record=$browser_dir/followed_upstream.txt
tag=refs/tags/$version
git -C "$src" rev-parse --verify --quiet "$tag^{commit}" >/dev/null ||
  die "the checkout has no tag $version: run sync.sh first"

# The blob a repository's file holds at the release, or the tree of a
# directory, or nothing if it has no such path. Fails for a repository that
# lacks the revision the release pins, which no line can say anything about.
release_blob() {
  local repository=$1 file=$2 directory base
  base=$(repository_base "$src" "$version" "$repository") || exit
  directory=$(repository_dir "$src" "$repository") || exit
  git -C "$directory" cat-file -e "$base^{commit}" 2>/dev/null ||
    die "$directory does not have the revision $version pins: run sync.sh first"
  git -C "$directory" rev-parse --verify --quiet "$base:$file" || true
}

checked=0
differing=0
missing=0
updated=$(mktemp)
trap 'rm -f "$updated"' EXIT
# A last line without its newline counts too.
while IFS= read -r line || [[ -n $line ]]; do
  if [[ -z $line || $line == \#* ]]; then
    printf '%s\n' "$line" >>"$updated"
    continue
  fi
  read -r repository file blob follower extra <<<"$line"
  [[ -n ${follower:-} && -z ${extra:-} && $blob =~ ^[0-9a-f]{40}$ ]] ||
    die "browser/followed_upstream.txt: '$line' is not a repository, a file, a blob and a follower"
  checked=$((checked + 1))
  current=$(release_blob "$repository" "$file")
  name=$file
  [[ $repository == . ]] || name=$repository/$file
  if [[ -z $current ]]; then
    missing=$((missing + 1))
    echo "$version has no $name, which $follower follows"
  elif [[ $current != "$blob" ]]; then
    differing=$((differing + 1))
    echo "$name changed in $version, which $follower follows: git -C $(repository_dir "$src" "$repository") diff $blob $current"
    blob=$current
  fi
  printf '%s %s %s %s\n' "$repository" "$file" "$blob" "$follower" >>"$updated"
done <"$record"

if $updating && (( differing > 0 )); then
  cat "$updated" >"$record"
  echo "Recorded $version's ids in browser/followed_upstream.txt, on $differing of its $checked lines"
  differing=0
fi
(( missing == 0 )) ||
  die "browser/followed_upstream.txt names paths gone from $version, on $missing of its $checked lines: find where each one's behavior went, and change its line by hand"
(( differing == 0 )) ||
  die "browser/followed_upstream.txt differs from $version, on $differing of its $checked lines: read the code that follows each against the new text, change it as it needs, then run check-followed-upstream.sh --update"
echo "browser/followed_upstream.txt matches $version, on all $checked of its lines"
