#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a folder that one job of a workflow hands on to another as the
# run's artifact against the SHA-256s the first job gave as its output:
#
#   check-sums.sh <folder> <sums>
#
# <sums> is a file of sha256sum's lines, a path from <folder> each. The
# folder must hold those files and no other file, folder or link, and each
# must be of its SHA-256, so that the job that takes the folder uses what
# the job that made it checked, and nothing added on the way.
set -euo pipefail

die() {
  echo "check-sums.sh: $*" >&2
  exit 1
}

(($# == 2)) || die "usage: check-sums.sh <folder> <sums>"
unset CDPATH
sums=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
cd "$1" || die "$1 is not a folder"
[[ -s $sums ]] || die "$2 names no file"
named=$(sed -E 's/^[0-9a-f]{64}  //' "$sums" | LC_ALL=C sort) || die "$2 cannot be read"
held=$(find . -mindepth 1 ! -type d -printf '%P\n' | LC_ALL=C sort) || die "the files of $1 cannot be listed"
[[ $held == "$named" ]] || die "$1 holds $(tr '\n' ' ' <<<"$held")and $2 names $(tr '\n' ' ' <<<"$named")"
others=$(find . -mindepth 1 \( -type d -empty -o ! -type f ! -type d \) -printf '%P\n') || die "the files of $1 cannot be listed"
[[ -z $others ]] || die "$1 holds what is not a regular file: $(tr '\n' ' ' <<<"$others")"
sha256sum --check --strict --quiet "$sums" || die "a file of $1 is not of the SHA-256 $2 gives"
