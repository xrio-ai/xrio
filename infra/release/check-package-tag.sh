#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A version tag belongs on the commit that introduced that version. A live
# release must come from main. A draft rehearsal can use a scratch branch.
set -euo pipefail

die() {
  echo "check-package-tag.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: check-package-tag.sh <tag> <commit> <visibility>"
tag=$1
commit=$2
visibility=$3
here=$(dirname "$0")
version=$(python3 -B "$here/package_tag.py" "$tag") || die "$tag is not v<version>"
manifest_version() {
  git show "$1:apps/xrio/package.json" | node --input-type=module -e '
    import { readFileSync } from "node:fs"
    const { version } = JSON.parse(readFileSync(0, "utf8"))
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) process.exit(1)
    console.log(version)
  '
}
current=$(manifest_version "$commit") || die "the package version of $commit cannot be read"
previous=$(manifest_version "$commit^1") || die "the package version of the first parent of $commit cannot be read"
[[ $current == "$version" && $previous != "$version" ]] ||
  die "$tag must name the commit that introduced $version"
case $visibility in
  public)
    git merge-base --is-ancestor "$commit" refs/remotes/origin/main ||
      die "$commit is not on origin/main"
    ;;
  private | internal) ;;
  *) die "unknown repository visibility: $visibility" ;;
esac
