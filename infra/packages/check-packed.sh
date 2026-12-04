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
# `lint/PackedBoundary.ts` says. names-check.mjs holds its name to the names
# the packages are published under, and to its folder's. Each package is
# built and packed as pack.sh says. Nothing is published. With --packed, it
# checks the packed files named instead, as its test does to files it has
# broken, each against the names alone, since no folder is given; with
# --packed-from, the one packed file named, against the name of the package
# directory given, as its test does to a file packed under another's name.
# A package directory may be given by any path to it, a link among them,
# such as the one pnpm makes in a dependent's node_modules.
#
# usage: check-packed.sh <package directory>...
#        check-packed.sh --packed <packed file>...
#        check-packed.sh --packed-from <package directory> <packed file>
set -euo pipefail
# So that `cd` in a command substitution prints nothing of its own: with
# CDPATH set, a relative directory it finds there is printed before `pwd`'s.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
# Without links, as package_folder reads each package directory.
root="$(cd "$here/../.." && pwd -P)"
readonly here root
# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=license-files.sh
source "$here/license-files.sh"

# Every check of the packed file <packed>, packed from <folder>, from the
# repository's root, if given, whatever the first finds, so that a failure
# shows every problem.
#
# usage: check <packed> [<folder>]
failed=0
check() {
  echo "== $(basename "$1")"
  "$root/node_modules/.bin/publint" --strict "$1" || failed=1
  "$root/node_modules/.bin/attw" --profile esm-only "$1" || failed=1
  check_license_files "$1" || failed=1
  node "$here/boundary-check.mjs" "$1" || failed=1
  node "$here/names-check.mjs" "$@" || failed=1
}

# The folder of the package directory <directory>, from the repository's
# root, read without links, so that any path to it gives the same folder.
#
# usage: package_folder <directory>
package_folder() {
  local folder
  folder="$(cd "$1" && pwd -P)" || { echo "no package directory $1" >&2; return 1; }
  echo "${folder#"$root"/}"
}

if [[ ${1-} == --packed ]]; then
  shift
  for packed in "$@"; do check "$packed"; done
  exit "$failed"
fi
if [[ ${1-} == --packed-from ]]; then
  check "$3" "$(package_folder "$2")"
  exit "$failed"
fi

out="$(mktemp -d)"
readonly out
trap 'rm -rf "$out"' EXIT
for package in "$@"; do
  packed="$(pack_package "$package" "$out")"
  check "$packed" "$(package_folder "$package")"
done
exit "$failed"
