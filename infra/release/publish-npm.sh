#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Stages checked npm archives for maintainer approval. A retry can skip
# an already published archive once its bytes are confirmed.
set -euo pipefail
unset CDPATH

die() {
  echo "publish-npm.sh: $*" >&2
  exit 1
}

(($# == 2)) || die "usage: publish-npm.sh <tag> <checked-packages>"
# shellcheck source=package-tag.sh
source "$(dirname "$0")/package-tag.sh"
read_package_tag "$1" || die "expected a stable or nightly package release tag"
version=$npm_version
cd -- "$2"
# Let npm exchange GitHub's OIDC identity without loading registry credentials
# from the runner's npm configuration. npm loads these as distinct files.
global_config=$(mktemp)
trap 'rm -f -- "$global_config"' EXIT
export NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=$global_config
registry=https://registry.npmjs.org/

for name in xrio-contract xrio-dev xrio-sdk; do
  archive="./$name-$version.tgz"
  if [[ -n $nightly_date ]]; then
    tag=next
  else
    tag=latest
    if ! latest=$(npm view "$name" dist-tags.latest --json --prefer-online --registry="$registry"); then
      # A package's first release has no registry entry. Other read failures
      # leave us unable to tell whether approving the stage would move latest backward.
      node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(0, "utf8")).error?.code === "E404" ? 0 : 1)' \
        <<<"$latest" || die "cannot read the latest npm version of $name"
      latest=
    fi
    if [[ -n $latest ]]; then
      [[ $latest =~ ^\"([0-9]+\.[0-9]+\.[0-9]+)([-+][0-9A-Za-z.+-]+)?\"$ ]] ||
        die "invalid latest npm version of $name"
      current=${BASH_REMATCH[1]}
      if ! printf '%s\n' "$current" "$version" | sort -V -C; then
        tag="release-$version"
      fi
    fi
  fi
  if npm stage publish "$archive" --tag="$tag" --registry="$registry" --access=public --ignore-scripts --provenance=false; then
    continue
  fi
  integrity=$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)
  existing=$(npm view "$name@$version" dist.integrity --json --prefer-online --registry="$registry") ||
    die "cannot confirm a published copy of $name@$version after staging failed. Check pending stages on npmjs.com before retrying."
  [[ $existing == "\"sha512-$integrity\"" ]] || die "npm does not hold these bytes for $name@$version"
  echo "npm already published the checked archive of $name@$version"
done
