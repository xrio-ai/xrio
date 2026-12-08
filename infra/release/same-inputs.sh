#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Prints the browser releases' tags of this checkout whose commits have the
# browser inputs of <commit>, so that a release of xrio pins a build of its
# own commit's browser:
#
#   same-inputs.sh <commit> [<nightly date>]
#
# For a nightly date, only the matching browser tag at the same commit
# qualifies. Its commit already proves the browser inputs match.
#
# A line for each such tag, "<tag> <the commit it names>", in the order Git
# lists the tags; nothing when none has. A browser release's tag is one
# browser_release_version in github-api.sh takes. Each commit's inputs are
# hashed by its own browser-inputs.sh for Linux and Windows, as
# release-files.sh holds a browser release's archives to its commit's hash: two commits whose inputs
# are the same but are hashed by two versions of that script that disagree
# are not taken as the same, and a new browser release is made. The checkout
# must hold the tags and their commits, as one made with the whole history
# does. Nothing is written but to a folder of its own, removed at the end.
set -euo pipefail

die() {
  echo "same-inputs.sh: $*" >&2
  exit 1
}

(($# == 1 || $# == 2)) || die "usage: same-inputs.sh <commit> [<nightly date>]"
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=github-api.sh
source "$here/github-api.sh"
commit=$(git rev-parse --verify --quiet "$1^{commit}") || die "$1 is no commit of this checkout"
if (($# == 2)); then
  [[ $2 =~ ^[0-9]{8}$ ]] || die "$2 is not a nightly date"
  version=$(git show "$commit:browser/chromium_version.txt")
  tag=browser-$version-next.$2
  browser_release_version "$tag" next >/dev/null || die "$tag is not a nightly browser tag"
  named=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") || die "$tag is missing: release the browser first"
  [[ $named == "$commit" ]] || die "$tag does not name $commit"
  echo "$tag $commit"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The browser inputs' hash of <commit>, from its browser/ folder, written
# out once for each commit.
hash_of() { # <commit>
  local tree=$work/$1
  if [[ ! -d $tree ]]; then
    mkdir "$tree" && git archive "$1" browser infra/ci-runner/browser-inputs.sh | tar -x -C "$tree" || return 1
  fi
  bash "$tree/infra/ci-runner/browser-inputs.sh" "$tree" release &&
    bash "$tree/infra/ci-runner/browser-inputs.sh" "$tree" release win
}

wanted=$(hash_of "$commit") || die "the browser inputs of $commit cannot be hashed"
tags=$(git tag --list 'browser-*') || die "the tags of this checkout cannot be read"
while IFS= read -r tag; do
  if [[ -z $tag ]] || ! browser_release_version "$tag" >/dev/null; then continue; fi
  named=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}") || die "$tag names no commit of this checkout"
  hash=$(hash_of "$named") || die "the browser inputs of $named, which $tag names, cannot be hashed"
  [[ $hash != "$wanted" ]] || echo "$tag $named"
done <<<"$tags"
