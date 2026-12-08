#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Makes a draft for a stable or nightly package tag and uploads the packages of that
# release of xrio to it:
#
#   GITHUB_TOKEN=... upload-package-draft.sh <owner/name> <tag> <commit> <notes> <file>...
#
# <commit> is the commit the packages were built from, which the tag must
# name. The release stays a draft: publishing it is a person's step, once
# they have read it. It refuses, reading every page of the repository's
# releases, a tag that has a release already, a draft among them, so that a
# second run makes no second draft; and a tag that no longer names
# <commit>, read before the draft is made and again once the files are
# uploaded, so that a tag moved during the run fails it while the draft is
# still a draft. Each file is uploaded under its own name, which must be of
# letters, digits, dots, dashes and underscores alone, as GitHub keeps it.
# It prints the draft's id on standard output; what it did, and the draft's
# address, go to standard error.
#
# It talks to GitHub's REST API through github-api.sh, which keeps the token
# out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "upload-package-draft.sh: $*" >&2
  exit 1
}

(($# >= 5)) || die "usage: GITHUB_TOKEN=... upload-package-draft.sh <owner/name> <tag> <commit> <notes> <file>..."
repository=$1
tag=$2
commit=$3
notes=$4
shift 4
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
# shellcheck source=package-tag.sh
source "$(dirname "$0")/package-tag.sh"
github_needs "$repository"
read_package_tag "$tag" || die "the tag $tag is not v<version> or v<version>-next.<yyyymmdd>"
prerelease=false
[[ -z $nightly_date ]] || prerelease=true
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ -f $notes ]] || die "$notes is not a file"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || die "$file is not a regular file"
  [[ ${file##*/} =~ ^[A-Za-z0-9_.-]+$ ]] || die "${file##*/} is not named with letters, digits, dots, dashes and underscores alone"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read"
same=$(json 'return value.some((release) => release.tag_name === args[0]) ? "same" : ""' "$tag" <"$work/releases.json") ||
  die "the releases of $repository cannot be read"
[[ -z $same ]] || die "$tag has a release already, draft or not: remove it, or release another version"
tag_names "$repository" "$tag" "$commit" || die "$tag no longer names the commit the packages were built from"

draft=$(create_draft "$repository" "$tag" "$notes" "$prerelease") || die "no draft of $tag was made"
{ read -r id && read -r uploads && read -r address; } <<<"$draft"
for file in "$@"; do
  upload_asset "$uploads" "$file" "${file##*/}" || die "${file##*/} was not uploaded to the draft $id: remove the draft $address"
  echo "Uploaded ${file##*/}" >&2
done
tag_names "$repository" "$tag" "$commit" || die "$tag was moved during the upload: remove the draft $address"
echo "The draft release of $tag, which a person publishes: $address" >&2
echo "$id"
