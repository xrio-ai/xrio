#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Makes a draft release of a tag and uploads a release's files to it:
#
#   GITHUB_TOKEN=... upload-draft.sh <owner/name> <tag> <commit> <earlier> <notes> <file>...
#
# <commit> is the commit the files were checked against, which the tag must
# name; <earlier> is the published release whose list the new list was
# written on, as earlier-list.sh printed it, its tag and the list's id, or
# "" for none.
#
# The release stays a draft: publishing it is a person's step, once they
# have read it. Each release's list is written on top of the list before
# it, so it refuses, reading every page of the repository's releases:
# - a tag that has a release already, a draft among them, so that a second
#   run makes no second draft;
# - another browser-* tag's draft, not yet published or removed: published
#   after this one, its list would leave out this one's build, and published
#   before it, this one's list would leave out its build;
# - a newest published browser release other than <earlier>, as
#   browser_releases in github-api.sh reads it, or whose list is another
#   file than <earlier>'s, as when one was published, or its list replaced,
#   since the list was written;
# - a tag that no longer names <commit>.
# It reads the newest release and the tag before the draft is made and
# again once the files are uploaded, so that a change during the run fails
# it while the draft is still a draft; a change after that is a person's to
# see before publishing.
# Each file is uploaded under its own name, which must be of letters,
# digits, dots, dashes and underscores alone, as GitHub keeps it. It prints
# the draft's address.
#
# It talks to GitHub's REST API through github-api.sh, which keeps the token
# out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "upload-draft.sh: $*" >&2
  exit 1
}

(($# >= 6)) || die "usage: GITHUB_TOKEN=... upload-draft.sh <owner/name> <tag> <commit> <earlier> <notes> <file>..."
repository=$1
tag=$2
commit=$3
earlier=$4
notes=$5
shift 5
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $tag =~ ^[A-Za-z0-9_.-]+$ ]] || die "the tag $tag is not of letters, digits, dots, dashes and underscores"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ -z $earlier || $earlier =~ ^[A-Za-z0-9_.-]+\ [0-9]+$ ]] || die "the earlier release $earlier is not its tag and its list's id"
[[ -f $notes ]] || die "$notes is not a file"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || die "$file is not a regular file"
  [[ ${file##*/} =~ ^[A-Za-z0-9_.-]+$ ]] || die "${file##*/} is not named with letters, digits, dots, dashes and underscores alone"
done

draft_request=$(mktemp)
trap 'rm -f "$draft_request"' EXIT

# The newest published browser release, in <releases> as browser_releases
# printed them, must still be <earlier>, with the same list.
still_newest() { # <releases> <what to do otherwise>
  local newest
  newest=$(sed -n 2p <<<"$1")
  [[ $newest == "$earlier" ]] ||
    die "the newest published release and its list are ${newest:-none}, not ${earlier:-none}, which this list was written on: $2"
}
named_now() { # <when>
  local named
  named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read $1"
  [[ $named == "$commit" ]] || die "$tag names $named $1, not $commit, the commit the files were checked against"
}

releases=$(browser_releases "$repository" "$tag") || die "the releases of $repository cannot be read"
read -r what pending <<<"$releases"
[[ $what != same ]] || die "$tag has a release already, draft or not: remove it, or tag the build again"
[[ $what != pending ]] ||
  die "$pending has a draft release not yet published or removed: publish or remove it first, so that each list holds the builds before it"
still_newest "$releases" "run the release again"
named_now "before the draft is made"

# The request goes in a file: curl's standard input carries the token.
node -e '
  const [tag, notes] = process.argv.slice(1)
  const body = require("node:fs").readFileSync(notes, "utf8").replace(/\n+$/u, "")
  console.log(JSON.stringify({ tag_name: tag, name: tag, body, draft: true, prerelease: false }))
' "$tag" "$notes" >"$draft_request"
release=$(github --fail-with-body -X POST --data-binary "@$draft_request" "$api/repos/$repository/releases") ||
  die "the draft of $tag cannot be made"
id=$(field id <<<"$release") || die "GitHub's answer names no release"
json 'return value.draft === true ? "draft" : undefined' <<<"$release" >/dev/null ||
  die "the release $id of $tag is not a draft: unpublish it by hand before anyone reads it"
uploads=$(field upload_url <<<"$release") || die "GitHub's answer names no address for uploads"
address=$(field html_url <<<"$release") || die "GitHub's answer names no address"
# The answer's upload address is a template, ending in {?name,label}.
uploads=${uploads%%\{*}

# Each file is streamed, not read whole into memory as --data-binary would.
for file in "$@"; do
  github --fail-with-body -X POST --header "Content-Type: application/octet-stream" --upload-file "$file" \
    "$uploads?name=${file##*/}" >/dev/null || die "${file##*/} was not uploaded to the draft $id"
  echo "Uploaded ${file##*/}"
done
named_now "after the upload: remove the draft $address"
releases=$(browser_releases "$repository" "$tag") ||
  die "the releases of $repository cannot be read after the upload: remove the draft $address"
still_newest "$releases" "remove the draft $address, then run the release again"
echo "The draft release of $tag, which a person publishes: $address"
