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
pnpm_version=$(sed -n 's/^ARG PNPM_VERSION="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$dockerfile")
[[ $pnpm_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$dockerfile pins no pnpm version this reads"

bash "$(dirname "$0")/install-node-runtime.sh" "$RUNNER_TEMP/node"
"$RUNNER_TEMP/node/bin/npm" install --global --prefix "$RUNNER_TEMP/node" "pnpm@$pnpm_version"
echo "$RUNNER_TEMP/node/bin" >>"$GITHUB_PATH"
