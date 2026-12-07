#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Publishes the npm archives already checked by prepare-package-publish.sh.
# A partial release can be retried when npm holds the very same bytes.
set -euo pipefail
unset CDPATH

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
  tag=latest
  if ! latest=$(npm view "$name" dist-tags.latest --json --prefer-online --registry="$registry"); then
    # A package's first release has no registry entry. Other read failures
    # leave us unable to tell whether publishing would move latest backward.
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
  if npm publish "$archive" --tag="$tag" --registry="$registry" --access=public --ignore-scripts --provenance=false; then
    continue
  fi
  integrity=$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)
  existing=$(npm view "$name@$version" dist.integrity --json --prefer-online --registry="$registry") ||
    die "cannot confirm $name@$version on npm after the failed upload"
  [[ $existing == "\"sha512-$integrity\"" ]] || die "npm does not hold these bytes for $name@$version"
  echo "npm already holds the checked archive of $name@$version"
done
