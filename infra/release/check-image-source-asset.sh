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
version=$(python3 -B "$here/package_tag.py" "$tag") || die "invalid tag or digest"
[[ $digest =~ ^[0-9a-f]{64}$ ]] || die "invalid tag or digest"
if [[ -n $draft ]]; then
  [[ $draft =~ ^[0-9]+$ ]] || die "invalid draft id"
  endpoint=$draft
else
  endpoint=tags/$tag
fi
release=$(github --fail "$api/repos/$repository/releases/$endpoint") || die "cannot read the release for $tag"
json '
  const [tag, draft] = args
  const state = draft ? value.draft === true && value.id === Number(draft)
    : value.draft === false && typeof value.published_at === "string" && value.published_at.length > 0
  return value.tag_name === tag && value.prerelease === false && state ? "" : undefined
' "$tag" "$draft" <<<"$release" >/dev/null || die "wrong release for $tag"
name="xrio-image-$version-source.tar.xz"
actual=$(release_asset_sha256 "$name" <<<"$release") || die "$tag has no verified image source asset"
[[ $actual == "$digest" ]] || die "$name differs from the image source that was checked"
