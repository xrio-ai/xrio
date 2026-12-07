#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Says which of a build's records differ from what this directory and the
# checkout would record now: the records build.sh writes, compared as
# run-asan.sh and staging compare them, and the checkout's copy of our code.
#
#   browser/tools/check-build-records.sh CHROMIUM_SRC VARIANT
#
# It reads the build in CHROMIUM_SRC/out/xrio-VARIANT, for the system it runs
# on. Its first line is `inputs <this directory's> <the build's>`, the input
# hash of each, the build's as chrome's record names it, or `unrecorded`
# where there is none. Then one line for each part that differs:
#
#   chrome              XRIO_CHROME_BUILD.txt
#   native tests        XRIO_NATIVE_TESTS_BUILD.txt
#   Persona validator   XRIO_PERSONA_VALIDATOR_BUILD.txt
#   src/xrio            the checkout's copy of browser/xrio
#
# A record differs where it is missing, where the file it names is, or where
# any line differs: the inputs, the revisions compiled or a checksum. It exits
# 0 when none differs, 3 when one does, and with any other status when it
# could not read this directory or the checkout. It does not compare the
# checkout's commits with the series, which check-series.sh does.
set -euo pipefail
# So that a command that fails inside $(...) fails the whole check.
shopt -s inherit_errexit
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 2 )) || die "usage: check-build-records.sh CHROMIUM_SRC VARIANT"
src=$(chromium_src "$1")
variant=$2
[[ $variant =~ ^[a-z]+$ && $variant != common && $variant != win && -f $browser_dir/args/$variant.gn ]] ||
  die "no build variant '$variant': see browser/args"
out=$src/out/xrio-$variant

# Read first, with their status, so that a failure to read this directory or
# the checkout is not taken for a record that differs.
inputs=$(browser_input_hash "$variant")
source_revisions "$src" >/dev/null
built=unrecorded
if [[ -f $out/XRIO_CHROME_BUILD.txt ]]; then
  built=$(sed -n 's/^inputs //p' "$out/XRIO_CHROME_BUILD.txt")
  built=${built:-unrecorded}
fi
echo "inputs $inputs $built"

# Whether a record holds what the function after it writes now. Writing it
# fails where the file it names is missing, which differs too.
same_record() {
  local record=$1 expected
  shift
  [[ -f $record ]] || return 1
  expected=$("$@" 2>/dev/null) || return 1
  [[ $(<"$record") == "$expected" ]]
}
differing=0
if ! same_record "$out/XRIO_CHROME_BUILD.txt" chrome_build_record "$src" "$out" "$variant"; then
  echo chrome
  differing=1
fi
if ! same_record "$out/XRIO_NATIVE_TESTS_BUILD.txt" browser_native_tests_record "$src" "$out" "$variant"; then
  echo 'native tests'
  differing=1
fi
if ! same_record "$out/XRIO_PERSONA_VALIDATOR_BUILD.txt" persona_validator_build_record "$src" "$out" "$variant"; then
  echo 'Persona validator'
  differing=1
fi
if ! diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null 2>&1; then
  echo src/xrio
  differing=1
fi
(( differing == 0 )) || exit 3
