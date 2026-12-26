#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prints the version of Chrome for Testing that the checks take as the
# reference for Xrio Browser's Chromium version, browser/chromium_version.txt:
# the version that chrome-for-testing-references.txt, beside this script,
# gives for it, or that version itself where the file gives none. A malformed
# line in the file, or a second line for one Chromium version, fails it, so
# that a mistake there does not pass as a version without a line.
#
# Usage: chrome-for-testing-version.sh
set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

(($# == 0)) || die "usage: chrome-for-testing-version.sh"
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
record=$here/chrome-for-testing-references.txt
version=$(<"$here/../../../browser/chromium_version.txt")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "browser/chromium_version.txt holds '$version', not a version"
[[ -f $record ]] || die "$record is missing"

awk -v version="$version" -v record="$record" '
  function refuse(why) {
    printf "error: %s, line %d: %s\n", record, FNR, why > "/dev/stderr"
    failed = 1
    exit 1
  }
  /^[ \t]*(#|$)/ { next }
  {
    if (NF != 2 || $1 !~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ || $2 !~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/)
      refuse("write a Chromium version and a Chrome for Testing version, and nothing else")
    if ($1 == $2) refuse("a version needs no line for itself")
    if ($1 in given) refuse("a second line for " $1)
    given[$1] = $2
  }
  END {
    if (failed) exit 1
    print (version in given) ? given[version] : version
  }
' "$record"
