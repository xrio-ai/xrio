#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Uploads the signed release list to the draft release its run made:
#
#   GITHUB_TOKEN=... upload-signed-list.sh <owner/name> <tag> <commit> <draft> <sha256> <list>
#
# <draft> is the id of the draft release the run made, as upload-draft.sh
# printed it; <list> is release-list.json as sign-list.mjs wrote it; and
# <sha256> is the SHA-256 of the text the list's writer wrote in the run, as
# the job that wrote it gave it. It refuses, uploading nothing:
# - a <list> that is not a regular file named release-list.json, or that
#   carries, as the text it signs, another text than that one. Its
#   signature is not checked here: check-draft.sh verifies it, as an Engine
#   does, before anyone publishes the release;
# - a release <draft> that is gone, is not <tag>'s, or is published, so that
#   the list goes only to the draft this run made, never to one made again
#   under the same tag;
# - a draft whose unsigned list is not that text, by the SHA-256 GitHub
#   keeps for it, or that already holds its signed list. Stable drafts use
#   release-list.unsigned.json and release-list.json. Nightly drafts use
#   release-list.next.unsigned.json and release-list.next.json;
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

(($# == 6)) || die "usage: GITHUB_TOKEN=... upload-signed-list.sh <owner/name> <tag> <commit> <draft> <sha256> <list>"
repository=$1
tag=$2
commit=$3
draft=$4
sha256=$5
list=$6
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $tag =~ ^[A-Za-z0-9_.-]+$ ]] || die "the tag $tag is not of letters, digits, dots, dashes and underscores"
channel=$(browser_channel "$tag")
browser_release_version "$tag" "$channel" >/dev/null || die "$tag is not a browser release tag"
name=$(browser_list_name "$channel")
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ $draft =~ ^[0-9]+$ ]] || die "$draft is not a release's id"
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "$sha256 is not a SHA-256 in hexadecimal"
[[ -f $list && ! -L $list && ${list##*/} == release-list.json ]] || die "$list is not a regular file named release-list.json"
carried=$(json '
  if (typeof value.list !== "string") return undefined
  return require("node:crypto").createHash("sha256").update(value.list, "utf8").digest("hex")
' <"$list") || die "$list carries no text as a served release list does"
[[ $carried == "$sha256" ]] ||
  die "$list carries a text whose SHA-256 is $carried, not $sha256, the text the run wrote"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
github --fail-with-body --output "$work/draft.json" "$api/repos/$repository/releases/$draft" ||
  die "the release $draft, the draft this run made, cannot be read: it may have been removed"
json '
  const [id, tag, channel] = args
  return String(value.id) === id && value.tag_name === tag && value.draft === true
    && (channel !== "next" || value.prerelease === true) ? "" : undefined
' "$draft" "$tag" "$channel" <"$work/draft.json" >/dev/null || die "the release $draft is not a draft of $tag"
json '
  const [sha256, name] = args
  const assets = value.assets ?? []
  const unsigned = assets.filter((asset) => asset.name === name + ".unsigned.json")
  if (unsigned.length !== 1 || unsigned[0].digest !== "sha256:" + sha256) return undefined
  return assets.some((asset) => asset.name === name + ".json") ? undefined : ""
' "$sha256" "$name" <"$work/draft.json" >/dev/null ||
  die "the draft of $tag holds no $name.unsigned.json of the text the run wrote, or holds a $name.json already"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read"
[[ $named == "$commit" ]] || die "$tag names $named, not $commit, the commit the run ran on"
uploads=$(field upload_url <"$work/draft.json") || die "the draft names no address for uploads"
address=$(field html_url <"$work/draft.json") || die "the draft names no address"
upload_asset "$uploads" "$list" "$name.json" || die "$name.json was not uploaded to the draft of $tag"
echo "Uploaded the signed $name.json to the draft release of $tag: $address"
