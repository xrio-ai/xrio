#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Packs each package named, as a registry would receive it, and checks the
# packed file, so that a package that would install or resolve wrongly fails
# before anything is published: publint checks its manifest, its exports and
# the files they name, warnings included, and attw (@arethetypeswrong/cli)
# checks that its types resolve as Node's ESM resolution and a bundler
# resolve them. The packages are ESM only, so attw's CommonJS and node10
# resolutions are not checked. And the packed file must carry the
# package's LICENSE and NOTICE (license-files.sh), and boundary-check.mjs
# holds each, an MIT package, to the license boundary as packed: its
# archive's entries, its dependencies' versions and licenses, and the lint
# rules that refuse an import it does not declare, as
# `lint/PackedBoundary.ts` says. Each package is built and packed as pack.sh
# says. Nothing is published. With --packed, it checks the packed files
# named instead, as its test does to files it has broken.
#
# usage: check-packed.sh <package directory>...
#        check-packed.sh --packed <packed file>...
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=license-files.sh
source "$here/license-files.sh"

# Every check, whatever the first finds, so that a failure shows every problem.
failed=0
check() {
  echo "== $(basename "$1")"
  "$root/node_modules/.bin/publint" --strict "$1" || failed=1
  "$root/node_modules/.bin/attw" --profile esm-only "$1" || failed=1
  check_license_files "$1" || failed=1
  node "$here/boundary-check.mjs" "$1" || failed=1
}

if [[ ${1-} == --packed ]]; then
  shift
  for packed in "$@"; do check "$packed"; done
  exit "$failed"
fi

out="$(mktemp -d)"
readonly out
trap 'rm -rf "$out"' EXIT
for package in "$@"; do
  packed="$(pack_package "$package" "$out")"
  check "$packed"
done
exit "$failed"
