#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Compare the source staged with the image to the release asset's digest.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
die() { echo "check-image-source-asset.sh: $*" >&2; exit 1; }
# shellcheck source=github-api.sh
source "$here/github-api.sh"

(($# == 3 || $# == 4)) || die "usage: check-image-source-asset.sh <owner/name> <tag> <sha256> [<draft id>]"
repository=$1 tag=$2 digest=$3 draft=${4-}
github_needs "$repository"
# shellcheck source=package-tag.sh
source "$here/package-tag.sh"
read_package_tag "$tag" && [[ $digest =~ ^[0-9a-f]{64}$ ]] || die "invalid tag or digest"
prerelease=false
[[ -z $nightly_date ]] || prerelease=true
if [[ -n $draft ]]; then
  [[ $draft =~ ^[0-9]+$ ]] || die "invalid draft id"
  endpoint=$draft
else
  endpoint=tags/$tag
fi
release=$(github --fail "$api/repos/$repository/releases/$endpoint") || die "cannot read the release for $tag"
json '
  const [tag, draft, prerelease] = args
  const state = draft ? value.draft === true && value.id === Number(draft)
    : value.draft === false && typeof value.published_at === "string" && value.published_at.length > 0
  return value.tag_name === tag && value.prerelease === (prerelease === "true") && state ? "" : undefined
' "$tag" "$draft" "$prerelease" <<<"$release" >/dev/null || die "wrong release for $tag"
name="xrio-image-$npm_version-source.tar.xz"
actual=$(release_asset_sha256 "$name" <<<"$release") || die "$tag has no verified image source asset"
[[ $actual == "$digest" ]] || die "$name differs from the image source that was checked"
