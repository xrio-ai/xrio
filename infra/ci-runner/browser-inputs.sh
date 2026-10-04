#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prints a short hash of what a release build of Xrio Browser is made from,
# as a copy of this repository describes it: the pinned Chromium version, the
# release build's settings, the patches in the order they apply, and our own
# C++ code. The build server keeps each staged build under this hash, and CI
# tests a commit against the build of its own hash.
#
#   browser-inputs.sh <repo-dir>
set -euo pipefail

cd "${1:?usage: browser-inputs.sh <repo-dir>}/browser"
files=(chromium_version.txt args/common.gn args/release.gn)
while IFS= read -r patch; do
  [[ $patch == "" || $patch == \#* ]] || files+=("patches/$patch")
done <patches/series
if [[ -d xrio ]]; then
  while IFS= read -r -d '' file; do files+=("$file"); done < <(find xrio -type f -print0 | LC_ALL=C sort -z)
fi
for file in "${files[@]}"; do
  printf '%s %s\n' "$(sha256sum <"$file" | cut -d' ' -f1)" "$file"
done | sha256sum | cut -c1-16
