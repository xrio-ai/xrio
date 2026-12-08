#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gathers a release's files for the release workflow, which runs it in each
# job that gathers them, files and list, so that both check the same tag
# the same way:
#
#   gather-release.sh <tag> <folder> <out> <notes> <outputs>
#
# <tag> names a stable or nightly build of Xrio Browser.
# It runs release-files.sh on <folder> for that
# version, with the working directory, the workflow's checkout, as the
# repository: that writes the files into <out> and the release's text to
# <notes>, and prints the build's arguments to the list's writer, which this
# script prints too. It appends to <outputs>, a job's GITHUB_OUTPUT, the
# output sums, <out>/SHA256SUMS: files gives them, and list checks against
# them that it gathered the archives files gathered. attest attests the
# sums draft uploads, those of the signed macOS archive where there is one.
set -euo pipefail

die() {
  echo "gather-release.sh: $*" >&2
  exit 1
}

(($# == 5)) || die "usage: gather-release.sh <tag> <folder> <out> <notes> <outputs>"
tag=$1
folder=$2
out=$3
notes=$4
outputs=$5
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=github-api.sh
source "$here/github-api.sh"
channel=$(browser_channel "$tag")
version=$(browser_release_version "$tag" "$channel") ||
  die "the tag $tag is not browser-<version>, browser-<version>-<n>, or browser-<version>-next.<yyyymmdd>"
if [[ $channel == next ]]; then
  for platform in linux-x64 darwin-arm64; do
    [[ -f $folder/xrio-browser-$version-$platform.tar.xz ]] || die "the nightly release is missing the $platform archive"
  done
fi
bash "$here/release-files.sh" . "$version" "$folder" "$out" "$notes"
{
  echo "channel=$channel"
  echo "sums<<SHA256SUMS"
  cat "$out/SHA256SUMS"
  echo SHA256SUMS
} >>"$outputs"
