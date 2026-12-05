#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Uploads the signed release list to the draft release its run made:
#
#   GITHUB_TOKEN=... upload-signed-list.sh <owner/name> <tag> <commit> <sha256> <list>
#
# <list> is release-list.json as sign-list.mjs wrote it, and <sha256> the
# SHA-256 of the text the list's writer wrote in the run, as the job that
# wrote it gave it. It refuses, uploading nothing:
# - a <list> that is not a regular file named release-list.json, or whose
#   signed text, the string it carries as its list, is not that text, so
#   that what reaches the draft signs what the run wrote;
# - a tag with no release, more than one, or one published, so that the
#   list goes to a draft alone;
# - a draft whose release-list.unsigned.json is not that text, by the
#   SHA-256 GitHub keeps for it, or that holds a release-list.json already;
# - a tag that no longer names <commit>, the commit the run ran on.
# It prints the draft's address.
#
# It talks to GitHub's REST API through github-api.sh, which keeps the token
# out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "upload-signed-list.sh: $*" >&2
  exit 1
}

(($# == 5)) || die "usage: GITHUB_TOKEN=... upload-signed-list.sh <owner/name> <tag> <commit> <sha256> <list>"
repository=$1
tag=$2
commit=$3
sha256=$4
list=$5
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $tag =~ ^[A-Za-z0-9_.-]+$ ]] || die "the tag $tag is not of letters, digits, dots, dashes and underscores"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "$sha256 is not a SHA-256 in hexadecimal"
[[ -f $list && ! -L $list && ${list##*/} == release-list.json ]] || die "$list is not a regular file named release-list.json"
signed=$(json '
  if (typeof value.list !== "string") return undefined
  return require("node:crypto").createHash("sha256").update(value.list, "utf8").digest("hex")
' <"$list") || die "$list is no signed release list"
[[ $signed == "$sha256" ]] || die "$list signs a text whose SHA-256 is $signed, not $sha256, the text the run wrote"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read"
draft_of "$work/releases.json" "$tag" >"$work/draft.json" ||
  die "$tag has no draft release, or more than one release, or one published"
json '
  const assets = value.assets ?? []
  const unsigned = assets.filter((asset) => asset.name === "release-list.unsigned.json")
  if (unsigned.length !== 1 || unsigned[0].digest !== "sha256:" + args[0]) return undefined
  return assets.some((asset) => asset.name === "release-list.json") ? undefined : ""
' "$sha256" <"$work/draft.json" >/dev/null ||
  die "the draft of $tag holds no release-list.unsigned.json of the text the run wrote, or holds a release-list.json already"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read"
[[ $named == "$commit" ]] || die "$tag names $named, not $commit, the commit the run ran on"
uploads=$(field upload_url <"$work/draft.json") || die "the draft names no address for uploads"
address=$(field html_url <"$work/draft.json") || die "the draft names no address"
# The upload address is a template, ending in {?name,label}.
uploads=${uploads%%\{*}
github --fail-with-body -X POST --header "Content-Type: application/octet-stream" --upload-file "$list" \
  "$uploads?name=release-list.json" >/dev/null || die "release-list.json was not uploaded to the draft of $tag"
echo "Uploaded the signed release-list.json to the draft release of $tag: $address"
