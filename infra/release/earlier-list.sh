#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Fetches the release list a new release's list is written on top of: the
# file release-list.json of the repository's newest published release, as
# it is served, signed:
#
#   GITHUB_TOKEN=... earlier-list.sh <owner/name> <out>
#
# It writes the list to <out>, a file that must not exist, and prints its
# path; with no release published, as before the first, it writes and prints
# nothing. A newest release without release-list.json fails, so that no
# list is written without the builds of the lists before it. Drafts are
# never read: a draft is a release no one has published yet.
set -euo pipefail

die() {
  echo "earlier-list.sh: $*" >&2
  exit 1
}

(($# == 2)) || die "usage: GITHUB_TOKEN=... earlier-list.sh <owner/name> <out>"
repository=$1
out=$2
[[ -n ${GITHUB_TOKEN:-} ]] || die "GITHUB_TOKEN is not set"
[[ $repository =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "$repository is not <owner>/<name>"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new file"
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"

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
asset=$(node -e '
  const release = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
  if (lists.length !== 1 || typeof lists[0].url !== "string") process.exit(1)
  console.log(lists[0].url)
' "$answer") || die "the newest release of $repository has no release-list.json: write no list without its builds"
github --fail-with-body --location --header "Accept: application/octet-stream" --output "$out" "$asset" ||
  die "the newest release's release-list.json cannot be downloaded"
echo "$out"
