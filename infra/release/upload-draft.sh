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
# - another draft of the same channel, not yet published or removed: published
#   after this one, its list would leave out this one's build, and published
#   before it, this one's list would leave out its build;
# - a newest published release of the channel other than <earlier>, as
#   browser_releases in github-api.sh reads it, or whose list is another
#   file than <earlier>'s, as when one was published, or its list replaced,
#   since the list was written;
# - a tag that no longer names <commit>.
# It reads the newest release and the tag before the draft is made and
# again once the files are uploaded, so that a change during the run fails
# it while the draft is still a draft; a change after that is a person's to
# see before publishing.
# GitHub keeps the names as given, with the nightly unsigned list uploaded
# as release-list.next.unsigned.json. Names use letters, digits, dots,
# dashes and underscores. It prints
# the draft's id on standard output, for the job that uploads the signed
# list to this draft and no other; what it did, and the draft's address, go
# to standard error.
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
channel=$(browser_channel "$tag")
browser_release_version "$tag" "$channel" >/dev/null || die "$tag is not a browser release tag"
prerelease=false
[[ $channel != next ]] || prerelease=true
list=$(browser_list_name "$channel")
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ -z $earlier || $earlier =~ ^[A-Za-z0-9_.-]+\ [0-9]+$ ]] || die "the earlier release $earlier is not its tag and its list's id"
[[ -f $notes ]] || die "$notes is not a file"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || die "$file is not a regular file"
  [[ ${file##*/} =~ ^[A-Za-z0-9_.-]+$ ]] || die "${file##*/} is not named with letters, digits, dots, dashes and underscores alone"
done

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

releases=$(browser_releases "$repository" "$tag" "" "$channel") || die "the releases of $repository cannot be read"
read -r what pending <<<"$releases"
[[ $what != same ]] || die "$tag has a release already, draft or not: remove it, or tag the build again"
[[ $what != pending ]] ||
  die "$pending has a draft release not yet published or removed: publish or remove it first, so that each list holds the builds before it"
still_newest "$releases" "run the release again"
named_now "before the draft is made"

draft=$(create_draft "$repository" "$tag" "$notes" "$prerelease") || die "no draft of $tag was made"
{ read -r id && read -r uploads && read -r address; } <<<"$draft"

for file in "$@"; do
  name=${file##*/}
  [[ $name != release-list.unsigned.json ]] || name=$list.unsigned.json
  upload_asset "$uploads" "$file" "$name" || die "$name was not uploaded to the draft $id"
  echo "Uploaded $name" >&2
done
named_now "after the upload: remove the draft $address"
releases=$(browser_releases "$repository" "$tag" "" "$channel") ||
  die "the releases of $repository cannot be read after the upload: remove the draft $address"
still_newest "$releases" "remove the draft $address, then run the release again"
echo "The draft release of $tag, which a person publishes: $address" >&2
echo "$id"
