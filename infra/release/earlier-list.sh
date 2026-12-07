#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Fetches the release list a new release's list is written on top of: the
# signed list of the repository's newest published browser release in the
# requested channel. The stable asset is release-list.json and the nightly
# asset is release-list.next.json.
#
#   GITHUB_TOKEN=... earlier-list.sh <owner/name> <out> [stable|next]
#
# browser_releases in github-api.sh orders published browser releases by
# publication time, with the greater release id first for ties. This script
# writes the list to <out>, a file that must not exist, and prints that
# release's tag and the list's id as GitHub keeps the file, which
# upload-draft.sh checks are still the newest's before it makes a draft and
# again after the upload; with no release published, as before the first,
# it writes and prints nothing. A newest release without its list fails,
# so that no list is written without the builds of the lists before it.
# If the release-list branch exists, a stable predecessor also has to
# keep every build that branch serves. A failed check or download leaves
# nothing at <out>.
set -euo pipefail

die() {
  echo "earlier-list.sh: $*" >&2
  exit 1
}

(($# == 2 || $# == 3)) || die "usage: GITHUB_TOKEN=... earlier-list.sh <owner/name> <out> [stable|next]"
repository=$1
out=$2
channel=${3:-stable}
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=github-api.sh
source "$here/github-api.sh"
github_needs "$repository"
browser_pattern "$channel" >/dev/null || die "unknown release channel: $channel"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new file"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
releases=$(browser_releases "$repository" "" "$work/release.json" "$channel") || die "the releases of $repository cannot be read"
newest=$(sed -n 2p <<<"$releases")
branch=none
if [[ $channel == stable ]]; then
  branch=$(list_branch "$repository") || die "the release-list branch cannot be read"
fi
if [[ -z $newest ]]; then
  [[ $branch == none ]] || die "the release-list branch already serves a list: restore its published browser release"
  exit 0
fi
read -r tag list <<<"$newest"
name=$(browser_list_name "$channel").json
[[ $list != none ]] || die "the newest release of $repository, $tag, has no $name: write no list without its builds"
release_asset "$repository" "$work/release.json" "$name" "$work/earlier.json" >/dev/null ||
  die "could not verify and download the $name of $tag"
if [[ $branch != none ]]; then
  branch_list_at "$repository" "$branch" "$work/branch.json" ||
    die "the list the release-list branch serves at $branch cannot be read"
  root=$(cd "$here/../.." && pwd)
  env -u GITHUB_TOKEN node "$root/packages/engine/scripts/check-predecessor-list.ts" "$work/earlier.json" "$work/branch.json" ||
    die "the release-list.json of $tag cannot be used as the predecessor"
fi
mv -- "$work/earlier.json" "$out"
echo "$tag $list"
