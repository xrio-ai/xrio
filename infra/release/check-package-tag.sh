#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stable tag belongs on the commit that introduced that version. A live
# release or a nightly rehearsal must come from main.
set -euo pipefail

die() {
  echo "check-package-tag.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: check-package-tag.sh <tag> <commit> <visibility>"
tag=$1
commit=$2
visibility=$3
# shellcheck source=package-tag.sh
source "$(dirname "$0")/package-tag.sh"
read_package_tag "$tag" || die "$tag is not v<version> or v<version>-next.<yyyymmdd>"
manifest_version() {
  git show "$1:apps/xrio/package.json" | node --input-type=module -e '
    import { readFileSync } from "node:fs"
    const { version } = JSON.parse(readFileSync(0, "utf8"))
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) process.exit(1)
    console.log(version)
  '
}
current=$(manifest_version "$commit") || die "the package version of $commit cannot be read"
if [[ -n $nightly_date ]]; then
  next_patch=$(node -e '
    const [major, minor, patch] = process.argv[1].split(".")
    console.log([major, minor, BigInt(patch) + 1n].join("."))
  ' "$current")
  [[ $npm_version == "$next_patch-next.$nightly_date" ]] ||
    die "$tag must use the next patch version after $current"
else
  previous=$(manifest_version "$commit^1") || die "the package version of the first parent of $commit cannot be read"
  [[ $current == "$npm_version" && $previous != "$npm_version" ]] ||
    die "$tag must name the commit that introduced $npm_version"
fi
case $visibility in
  public | private | internal) ;;
  *) die "unknown repository visibility: $visibility" ;;
esac
if [[ $visibility == public || -n $nightly_date ]]; then
  git merge-base --is-ancestor "$commit" refs/remotes/origin/main ||
    die "$commit is not on origin/main"
fi
