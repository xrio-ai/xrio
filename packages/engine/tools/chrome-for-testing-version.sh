#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prints the version of Chrome for Testing that the checks take as the
# reference for Xrio Browser's Chromium version, browser/chromium_version.txt:
# the version that chrome-for-testing-references.txt, beside this script,
# gives for it, or that version itself where the file gives none. A malformed
# line in the file, or a second line for one Chromium version, fails it, so
# that a mistake there does not pass as a version without a line. The parity
# harness reads the file by the same rules (tests/reference/ReferenceVersion.ts):
# a line's carriage return at its end is left out, a line of blanks or one
# whose first character after blanks is # is passed over, and every other
# line is two versions apart from blanks, each a version as Xrio's contract
# writes one. Blanks are spaces and tabs alone, whatever the locale calls a
# blank, and browser/chromium_version.txt is its version with nothing but
# line feeds after it.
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
# The contract's BrowserVersion: four numbers without leading zeros, the first
# of up to four digits and the others of up to five.
pattern='^[1-9][0-9]{0,3}\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$'
skipped=$'^[ \t]*(#|$)'
version=$(<"$here/../../../browser/chromium_version.txt")
[[ $version =~ $pattern ]] || die "browser/chromium_version.txt holds '$version', not a version"
[[ -f $record ]] || die "$record is missing"

# Written for bash 3.2, macOS's, which has no associative arrays: the
# Chromium versions already given are kept as one string, each between blanks.
number=0 given=' ' reference=$version
while IFS= read -r line || [[ -n $line ]]; do
  number=$((number + 1))
  line=${line%$'\r'}
  if [[ $line =~ $skipped ]]; then continue; fi
  chromium='' chrome_for_testing='' rest=''
  read -r chromium chrome_for_testing rest <<<"$line"
  if [[ -n $rest || ! $chromium =~ $pattern || ! $chrome_for_testing =~ $pattern ]]; then
    die "$record, line $number: write a Chromium version and a Chrome for Testing version, and nothing else"
  fi
  if [[ $chromium == "$chrome_for_testing" ]]; then die "$record, line $number: a version needs no line for itself"; fi
  if [[ $given == *" $chromium "* ]]; then die "$record, line $number: a second line for $chromium"; fi
  given+="$chromium "
  if [[ $chromium == "$version" ]]; then reference=$chrome_for_testing; fi
done <"$record"
echo "$reference"
