#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Publishes the npm archives already checked by prepare-package-publish.sh.
# A partial release can be retried when npm holds the very same bytes.
set -euo pipefail

die() {
  echo "publish-npm.sh: $*" >&2
  exit 1
}

(($# == 2)) || die "usage: publish-npm.sh <tag> <checked-packages>"
[[ -n ${NODE_AUTH_TOKEN:-} ]] || die "the npm publishing token is not set"
[[ $1 =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "expected a stable v<version> tag"
version=${BASH_REMATCH[1]}
cd -- "$2"
config=$(mktemp)
trap 'rm -f "$config"' EXIT
# npm expands the placeholder itself. The credential stays in the environment.
# shellcheck disable=SC2016
printf '%s\n' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' >"$config"
export NPM_CONFIG_USERCONFIG=$config
registry=https://registry.npmjs.org/

for name in xrio-contract xrio-dev xrio-sdk; do
  archive="./$name-$version.tgz"
  if npm publish "$archive" --registry="$registry" --access=public --ignore-scripts --provenance=false; then
    continue
  fi
  integrity=$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)
  existing=$(npm view "$name@$version" dist.integrity --json --prefer-online --registry="$registry") ||
    die "cannot confirm $name@$version on npm after the failed upload"
  [[ $existing == "\"sha512-$integrity\"" ]] || die "npm does not hold these bytes for $name@$version"
  echo "npm already holds the checked archive of $name@$version"
done
