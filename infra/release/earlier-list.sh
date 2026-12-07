#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Fetches the release list a new release's list is written on top of: the
# file release-list.json of the repository's newest published browser
# release, as it is served, signed:
#
#   GITHUB_TOKEN=... earlier-list.sh <owner/name> <out>
#
# browser_releases in github-api.sh orders published browser releases by
# publication time, with the greater release id first for ties. This script
# writes the list to <out>, a file that must not exist, and prints that
# release's tag and the list's id as GitHub keeps the file, which
# upload-draft.sh checks are still the newest's before it makes a draft and
# again after the upload; with no release published, as before the first,
# it writes and prints nothing. A newest release without release-list.json
# fails, so that no list is written without the builds of the lists before
# it. A failed download or SHA-256 check leaves nothing at <out>.
set -euo pipefail

die() {
  echo "earlier-list.sh: $*" >&2
  exit 1
}

(($# == 2)) || die "usage: GITHUB_TOKEN=... earlier-list.sh <owner/name> <out>"
repository=$1
out=$2
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new file"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
releases=$(browser_releases "$repository" "" "$work/release.json") || die "the releases of $repository cannot be read"
newest=$(sed -n 2p <<<"$releases")
[[ -n $newest ]] || exit 0
read -r tag list <<<"$newest"
[[ $list != none ]] || die "the newest release of $repository, $tag, has no release-list.json: write no list without its builds"
if ! release_asset "$repository" "$work/release.json" release-list.json "$out" >/dev/null; then
  rm -f -- "$out"
  die "could not verify and download the release-list.json of $tag"
fi
echo "$tag $list"
