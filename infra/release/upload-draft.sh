#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Makes a draft release of a tag and uploads a release's files to it:
#
#   GITHUB_TOKEN=... upload-draft.sh <owner/name> <tag> <commit> <earlier> <notes> <file>...
#
# <commit> is the commit the files were checked against, which the tag must
# name; <earlier> is the tag of the published release whose list the new
# list was written on, as earlier-list.sh printed it, or "" for none.
#
# The release stays a draft: publishing it is a person's step, once they
# have read it. Each release's list is written on top of the list before
# it, so it refuses, reading every page of the repository's releases:
# - a tag that has a release already, a draft among them, so that a second
#   run makes no second draft;
# - another browser-* tag's draft, not yet published or removed: published
#   after this one, its list would leave out this one's build, and published
#   before it, this one's list would leave out its build;
# - a newest published release other than <earlier>, as when one was
#   published since the list was written;
# - a tag that no longer names <commit>, read before the draft is made and
#   again once the files are uploaded, as when the tag was moved during the
#   run; a tag moved after that is a person's to see before publishing.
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
[[ -z $earlier || $earlier =~ ^[A-Za-z0-9_.-]+$ ]] || die "the earlier tag $earlier is not of letters, digits, dots, dashes and underscores"
[[ -f $notes ]] || die "$notes is not a file"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || die "$file is not a regular file"
  [[ ${file##*/} =~ ^[A-Za-z0-9_.-]+$ ]] || die "${file##*/} is not named with letters, digits, dots, dashes and underscores alone"
done

# Each answer, and the request for the draft, in turn.
page_file=$(mktemp)
trap 'rm -f "$page_file"' EXIT
# Every page of the releases, drafts among them, which GitHub lists only to
# those who can write: a page shorter than a hundred is the last.
page=1
while :; do
  github --fail-with-body --output "$page_file" "$api/repos/$repository/releases?per_page=100&page=$page" ||
    die "the releases of $repository cannot be listed"
  found=$(json '
    if (!Array.isArray(value)) return undefined
    const [tag] = args
    const same = value.find((release) => release.tag_name === tag)
    const pending = value.find((release) => release.draft === true && release.tag_name?.startsWith("browser-"))
    return [value.length, same ? "same" : pending ? "pending " + pending.tag_name : "none"].join(" ")
  ' "$tag" <"$page_file") || die "the releases of $repository cannot be read"
  read -r count what pending <<<"$found"
  [[ $what != same ]] || die "$tag has a release already, draft or not: remove it, or tag the build again"
  [[ $what != pending ]] ||
    die "$pending has a draft release not yet published or removed: publish or remove it first, so that each list holds the builds before it"
  ((count == 100)) || break
  page=$((page + 1))
done

status=$(github --output "$page_file" --write-out '%{http_code}' "$api/repos/$repository/releases/latest") ||
  die "the newest release of $repository cannot be asked for"
case $status in
  404) newest= ;;
  200) newest=$(field tag_name <"$page_file") || die "the newest release of $repository names no tag" ;;
  *) die "asking for the newest release of $repository was answered with HTTP $status" ;;
esac
[[ $newest == "$earlier" ]] ||
  die "the newest published release is ${newest:-none}, not ${earlier:-none}, whose list this one was written on: run the release again"

named_now() { # <when>
  local named
  named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read $1"
  [[ $named == "$commit" ]] || die "$tag names $named $1, not $commit, the commit the files were checked against"
}
named_now "before the draft is made"

# The request goes in a file: curl's standard input carries the token.
node -e '
  const [tag, notes] = process.argv.slice(1)
  const body = require("node:fs").readFileSync(notes, "utf8").replace(/\n+$/u, "")
  console.log(JSON.stringify({ tag_name: tag, name: tag, body, draft: true, prerelease: false }))
' "$tag" "$notes" >"$page_file"
release=$(github --fail-with-body -X POST --data-binary "@$page_file" "$api/repos/$repository/releases") ||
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
echo "The draft release of $tag, which a person publishes: $address"
