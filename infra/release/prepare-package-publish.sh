#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gives the registry steps the five archives of the published package
# release. Check the version tag, asset digests and SHA256SUMS before the
# registry clients run and exchange the job's OIDC identity.
set -euo pipefail

die() {
  echo "prepare-package-publish.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: prepare-package-publish.sh <owner/name> <tag> <out>"
repository=$1
tag=$2
out=$3
here=$(dirname "$0")
# shellcheck source=github-api.sh
source "$here/github-api.sh"
github_needs "$repository"

# shellcheck source=package-tag.sh
source "$here/package-tag.sh"
read_package_tag "$tag" || die "expected a stable or nightly package release tag"
prerelease=false
[[ -z $nightly_date ]] || prerelease=true
commit=$(git rev-parse --verify "refs/tags/$tag^{commit}") || die "$tag is not in the checkout"
bash "$here/check-package-tag.sh" "$tag" "$commit" public
[[ ! -e $out && ! -L $out ]] || die "$out already exists"

work=$(mktemp -d -- "$(dirname "$out")/package-publish.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/packages"

read_release() {
  github --fail --output "$work/release.json" "$api/repos/$repository/releases/tags/$tag" || return 1
  json '
    const matches = value.tag_name === args[0] && value.draft === false
      && value.prerelease === (args[1] === "true")
      && typeof value.published_at === "string" && value.published_at.length > 0
      && Number.isSafeInteger(value.id) && Array.isArray(value.assets)
    return matches ? value.id : undefined
  ' "$tag" "$prerelease" <"$work/release.json"
}

id=$(read_release) || die "$tag has no published release with the matching prerelease flag"
assets=$(assets_digest <"$work/release.json")
source_name="xrio-image-$npm_version-source.tar.xz"
source_digest=$(release_asset_sha256 "$source_name" <"$work/release.json") ||
  die "$tag has no verified image source asset"
npm=(xrio-contract xrio-dev xrio-sdk)
for name in "SHA256SUMS" "${npm[@]/%/-$npm_version.tgz}" "xrio-$python_version-py3-none-any.whl" "xrio-$python_version.tar.gz"; do
  release_asset "$repository" "$work/release.json" "$name" "$work/packages/$name" >/dev/null ||
    die "cannot verify $name of $tag"
done
mv -- "$work/packages/SHA256SUMS" "$work/SHA256SUMS"
bash "$here/check-sums.sh" "$work/packages" "$work/SHA256SUMS"

for name in "${npm[@]}"; do
  archive="$work/packages/$name-$npm_version.tgz"
  tar -xzOf "$archive" package/package.json | json '
    const [name, version] = args
    const publishable = value.private === undefined || value.private === false
    return value.name === name && value.version === version && publishable ? "" : undefined
  ' "$name" "$npm_version" >/dev/null || die "$name-$npm_version.tgz is not a publishable package of this release"
done

# Bind the checksum file to this release ID. Its attestation remains
# available independently of the build's retained Actions artifacts.
{
  printf 'release %s\n' "$id"
  cat "$work/SHA256SUMS"
  printf '%s  %s\n' "$source_digest" "$source_name"
} >"$work/package-manifest"
GH_TOKEN=$GITHUB_TOKEN gh attestation verify "$work/package-manifest" --repo "$repository" \
  --signer-workflow "$repository/.github/workflows/package-release.yml" \
  --source-ref "refs/tags/$tag" --source-digest "$commit" --deny-self-hosted-runners ||
  die "$tag's SHA256SUMS has no matching attestation from the checked package build"

[[ $(read_release) == "$id" && $(assets_digest <"$work/release.json") == "$assets" ]] ||
  die "$tag's release changed while downloading its packages"
tag_names "$repository" "$tag" "$commit" || die "$tag no longer names the checked commit"
mv -T -- "$work/packages" "$out"
