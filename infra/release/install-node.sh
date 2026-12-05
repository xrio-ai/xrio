#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs on a runner GitHub hosts, Linux on x64, the Node and pnpm the
# runners' image pins, read from its Dockerfile, so that a job there runs
# with the versions our own runners run: Node's archive checked against the
# SHA-256 the image pins, and pnpm checked by npm against the registry's
# integrity. Node goes on the PATH of the job's later steps.
#
# usage: install-node.sh
set -euo pipefail

die() {
  echo "install-node.sh: $*" >&2
  exit 1
}

(($# == 0)) || die "usage: install-node.sh"
[[ -n ${RUNNER_TEMP:-} && -n ${GITHUB_PATH:-} ]] || die "RUNNER_TEMP and GITHUB_PATH are not set: it runs in a job's step"
dockerfile=$(dirname "$0")/../ci-runner/Dockerfile
# The value of the image's ARG <name>.
pinned() { # <name>
  sed -n "s/^ARG $1=\"\\{0,1\\}\\([^\"]*\\)\"\\{0,1\\}\$/\\1/p" "$dockerfile"
}
version=$(pinned NODE_VERSION)
sha256=$(pinned NODE_SHA256)
pnpm_version=$(pinned PNPM_VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ && $pnpm_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  die "$dockerfile pins no Node version, SHA-256 and pnpm version this reads"

archive=node-v$version-linux-x64.tar.xz
curl -fsSL --retry 3 -o "$RUNNER_TEMP/$archive" "https://nodejs.org/dist/v$version/$archive"
echo "$sha256  $RUNNER_TEMP/$archive" | sha256sum --check --strict -
mkdir -p "$RUNNER_TEMP/node"
tar -xJf "$RUNNER_TEMP/$archive" -C "$RUNNER_TEMP/node" --strip-components=1
"$RUNNER_TEMP/node/bin/npm" install --global --prefix "$RUNNER_TEMP/node" "pnpm@$pnpm_version"
echo "$RUNNER_TEMP/node/bin" >>"$GITHUB_PATH"
