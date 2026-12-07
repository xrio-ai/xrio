#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs the runner image's pinned uv and managed Pythons on a hosted
# Linux x64 runner. uv verifies its managed Python downloads.
set -euo pipefail

die() {
  echo "install-python.sh: $*" >&2
  exit 1
}

(($# == 0)) || die "usage: install-python.sh"
[[ -n ${RUNNER_TEMP:-} && -n ${GITHUB_PATH:-} && -n ${GITHUB_ENV:-} ]] ||
  die "RUNNER_TEMP, GITHUB_PATH and GITHUB_ENV must name this job's files"
dockerfile=$(dirname "$0")/../ci-runner/Dockerfile
version=$(sed -n 's/^ARG UV_VERSION=//p' "$dockerfile")
sha256=$(sed -n 's/^ARG UV_SHA256=//p' "$dockerfile")
read -r -a pythons <<<"$(sed -n 's/^ARG PYTHON_VERSIONS="\([^"]*\)"$/\1/p' "$dockerfile")"
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ && ${#pythons[@]} -gt 0 ]] ||
  die "$dockerfile does not pin uv, its SHA-256 and the Python versions"
for python in "${pythons[@]}"; do
  [[ $python =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$python is not a pinned Python version"
done

target=x86_64-unknown-linux-gnu
archive=uv-$target.tar.gz
bin=$RUNNER_TEMP/uv
curl -fsSL --retry 3 -o "$RUNNER_TEMP/$archive" "https://github.com/astral-sh/uv/releases/download/$version/$archive"
echo "$sha256  $RUNNER_TEMP/$archive" | sha256sum --check --strict -
mkdir -p "$bin"
tar -xzf "$RUNNER_TEMP/$archive" --strip-components=1 --no-same-owner -C "$bin" "uv-$target/uv"
export UV_PYTHON_INSTALL_DIR=$RUNNER_TEMP/python UV_PYTHON_BIN_DIR=$bin
"$bin/uv" python install "${pythons[@]}"
{
  echo "UV_PYTHON_INSTALL_DIR=$UV_PYTHON_INSTALL_DIR"
  echo "UV_PYTHON_DOWNLOADS=never"
  echo "UV_PYTHON_PREFERENCE=only-managed"
} >>"$GITHUB_ENV"
echo "$bin" >>"$GITHUB_PATH"
