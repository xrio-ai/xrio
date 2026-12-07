#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gives the registry steps the five archives of the published stable
# release. Check the version tag, asset digests and SHA256SUMS before any
# registry credential is available.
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

[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "expected a stable v<version> tag"
version=${BASH_REMATCH[1]}
commit=$(git rev-parse --verify "refs/tags/$tag^{commit}") || die "$tag is not in the checkout"
bash "$here/check-package-tag.sh" "$tag" "$commit" public
[[ ! -e $out && ! -L $out ]] || die "$out already exists"

work=$(mktemp -d -- "$(dirname "$out")/package-publish.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/packages"

read_release() {
  github --fail --output "$work/release.json" "$api/repos/$repository/releases/tags/$tag" || return 1
  json '
    const stable = value.tag_name === args[0] && value.draft === false && value.prerelease === false
      && typeof value.published_at === "string" && value.published_at.length > 0
      && Number.isSafeInteger(value.id) && Array.isArray(value.assets)
    return stable ? value.id : undefined
  ' "$tag" <"$work/release.json"
}

id=$(read_release) || die "$tag has no published stable release"
assets=$(assets_digest <"$work/release.json")
npm=(xrio-contract xrio-dev xrio-sdk)
for name in "SHA256SUMS" "${npm[@]/%/-$version.tgz}" "xrio-$version-py3-none-any.whl" "xrio-$version.tar.gz"; do
  release_asset "$repository" "$work/release.json" "$name" "$work/packages/$name" >/dev/null ||
    die "cannot verify $name of $tag"
done
mv -- "$work/packages/SHA256SUMS" "$work/SHA256SUMS"
bash "$here/check-sums.sh" "$work/packages" "$work/SHA256SUMS"

for name in "${npm[@]}"; do
  archive="$work/packages/$name-$version.tgz"
  tar -xzOf "$archive" package/package.json | json '
    const [name, version] = args
    const publishable = value.private === undefined || value.private === false
    return value.name === name && value.version === version && publishable ? "" : undefined
  ' "$name" "$version" >/dev/null || die "$name-$version.tgz is not a publishable package of this release"
done

# The draft job records the checksum file from the checked build outside
# the release's editable assets. Accept it only from the tag's package run.
artifact_name=package-checksums-$id
artifact=$(github --fail "$api/repos/$repository/actions/artifacts?name=$artifact_name&per_page=100" | json '
  const assets = value.artifacts
  if (!Array.isArray(assets) || assets.length !== value.total_count) return undefined
  const matching = assets.filter((item) => item.name === args[0] && item.expired === false)
  if (matching.length !== 1) return undefined
  const { id, workflow_run: run } = matching[0]
  return Number.isSafeInteger(id) && Number.isSafeInteger(run?.id) ? id + " " + run.id : undefined
' "$artifact_name") || die "$tag has no retained checksum manifest for release $id"
read -r artifact_id run_id <<<"$artifact"
github --fail "$api/repos/$repository/actions/runs/$run_id" | json '
  const [id, tag, commit] = args
  const matched = String(value.id) === id && value.event === "push" && value.head_branch === tag
    && value.head_sha === commit && value.path === ".github/workflows/package-release.yml"
  return matched ? "" : undefined
' "$run_id" "$tag" "$commit" >/dev/null || die "the checksum manifest is not from the package build of $tag"
github --fail --location --output "$work/checked.zip" "$api/repos/$repository/actions/artifacts/$artifact_id/zip" ||
  die "cannot download the checked package manifest"
unzip -p "$work/checked.zip" SHA256SUMS >"$work/checked-sums" ||
  die "the retained package artifact has no checksum manifest"
cmp -s "$work/SHA256SUMS" "$work/checked-sums" || die "$tag's SHA256SUMS differs from the checked package build"

[[ $(read_release) == "$id" && $(assets_digest <"$work/release.json") == "$assets" ]] ||
  die "$tag's release changed while downloading its packages"
tag_names "$repository" "$tag" "$commit" || die "$tag no longer names the checked commit"
mv -T -- "$work/packages" "$out"
