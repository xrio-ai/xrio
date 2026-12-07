#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs the runner image's Node and its bundled npm on a GitHub-hosted
# Linux x64 runner. Only the archive whose SHA-256 the image pins is used.
set -euo pipefail

die() {
  echo "install-node-runtime.sh: $*" >&2
  exit 1
}

(($# == 1)) || die "usage: install-node-runtime.sh <out>"
out=$1
dockerfile=$(dirname "$0")/../ci-runner/Dockerfile
# The value of the image's ARG <name>.
pinned() { # <name>
  sed -n "s/^ARG $1=\"\\{0,1\\}\\([^\"]*\\)\"\\{0,1\\}\$/\\1/p" "$dockerfile"
}
version=$(pinned NODE_VERSION)
sha256=$(pinned NODE_SHA256)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ ]] ||
  die "$dockerfile pins no Node version and SHA-256 this reads"

archive=node-v$version-linux-x64.tar.xz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/$archive" "https://nodejs.org/dist/v$version/$archive"
echo "$sha256  $work/$archive" | sha256sum --check --strict -
mkdir -p -- "$out"
tar -xJf "$work/$archive" -C "$out" --strip-components=1
