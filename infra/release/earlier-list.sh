#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Fetches the release list a new release's list is written on top of: the
# file release-list.json of the repository's newest published release, as
# it is served, signed:
#
#   GITHUB_TOKEN=... earlier-list.sh <owner/name> <out>
#
# It writes the list to <out>, a file that must not exist, and prints the
# tag of the release it is from, which upload-draft.sh checks is still the
# newest before it makes a draft; with no release published, as before the
# first, it writes and prints nothing. A newest release without
# release-list.json fails, so that no list is written without the builds of
# the lists before it, and so does a download that fails, leaving nothing at
# <out>. Drafts are never read: a draft is a release no one has published.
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

answer=$(mktemp)
trap 'rm -f "$answer"' EXIT
# A 404 is GitHub's answer when no release is published, so the status is read, not failed on.
status=$(github --output "$answer" --write-out '%{http_code}' "$api/repos/$repository/releases/latest") ||
  die "the newest release of $repository cannot be asked for"
case $status in
  404) exit 0 ;;
  200) ;;
  *) die "asking for the newest release of $repository was answered with HTTP $status" ;;
esac
tag=$(field tag_name <"$answer") || die "the newest release of $repository names no tag"
asset=$(json '
  const lists = (value.assets ?? []).filter((asset) => asset.name === "release-list.json")
  return lists.length === 1 && typeof lists[0].url === "string" ? lists[0].url : undefined
' <"$answer") || die "the newest release of $repository, $tag, has no release-list.json: write no list without its builds"
if ! github --fail --location --header "Accept: application/octet-stream" --output "$out" "$asset"; then
  rm -f -- "$out"
  die "the release-list.json of $tag cannot be downloaded"
fi
echo "$tag"
