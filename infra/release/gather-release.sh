#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gathers a release's files for the release workflow, which runs it in each
# job that gathers them, files and draft, so that both check the same tag
# the same way:
#
#   gather-release.sh <tag> <folder> <out> <notes> <outputs>
#
# <tag> must be browser-<version> or browser-<version>-<n>, a release of one
# build of Xrio Browser. It runs release-files.sh on <folder> for that
# version, with the working directory, the workflow's checkout, as the
# repository: that writes the files into <out> and the release's text to
# <notes>, and prints the build's arguments to the list's writer, which this
# script prints too. It appends to <outputs>, a job's GITHUB_OUTPUT, the
# output sums, <out>/SHA256SUMS: files gives them, and draft checks against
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
[[ $tag =~ ^browser-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)(-[0-9]+)?$ ]] ||
  die "the tag $tag is not browser-<version> or browser-<version>-<n>"
bash "$here/release-files.sh" . "${BASH_REMATCH[1]}" "$folder" "$out" "$notes"
{
  echo "sums<<SHA256SUMS"
  cat "$out/SHA256SUMS"
  echo SHA256SUMS
} >>"$outputs"
