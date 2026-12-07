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
# A part differs where its record is missing, where a file it names is
# missing, or where any line differs: the inputs, the revisions compiled or a
# checksum. It exits 0 when none differs, 3 when one does, and with any other
# status when it could not read this directory, the checkout or a file that
# is there, which never reads as a difference. It does not compare the
# checkout's commits with the series, which check-series.sh does.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 2 )) || die "usage: check-build-records.sh CHROMIUM_SRC VARIANT"
src=$(chromium_src "$1")
variant=$2
require_variant "$variant"
out=$src/out/xrio-$variant

# Read first, each with its status, so that a failure to read this directory
# or the checkout is not taken for a record that differs.
inputs=$(browser_input_hash "$variant") || die "this directory's inputs cannot be read"
source_revisions "$src" >/dev/null || die "the checkout's revisions cannot be read"
built=unrecorded
if [[ -e $out/XRIO_CHROME_BUILD.txt ]]; then
  [[ -f $out/XRIO_CHROME_BUILD.txt && -r $out/XRIO_CHROME_BUILD.txt ]] || die "$out/XRIO_CHROME_BUILD.txt cannot be read"
  built=$(sed -n 's/^inputs //p' "$out/XRIO_CHROME_BUILD.txt") || die "$out/XRIO_CHROME_BUILD.txt cannot be read"
  built=${built:-unrecorded}
fi
echo "inputs $inputs $built"

# The native test binaries the list names, as build.sh records them.
native_binaries() {
  local list binary
  list=$(<"$browser_dir/unit_tests.txt") || return 1
  while read -r binary _; do
    [[ -z $binary || $binary == \#* ]] && continue
    echo "$binary"
  done <<<"$list"
}

# Whether a record holds what the function after its files would write now:
# same_record RECORD COUNT FILE... FUNCTION ARGUMENT..., where the COUNT
# files are those the record names. A record or a file it names that is
# missing differs; one that is there and cannot be read, or a record that
# cannot be written again for another reason, stops the command.
same_record() {
  local record=$1 count=$2 file actual expected
  shift 2
  [[ -e $record ]] || return 1
  [[ -f $record && -r $record ]] || die "$record cannot be read"
  actual=$(cat "$record") || die "$record cannot be read"
  while (( count > 0 )); do
    file=$1
    shift
    count=$((count - 1))
    [[ -e $file ]] || return 1
    [[ -r $file ]] || die "$file cannot be read"
  done
  expected=$("$@") || die "the record $record cannot be written again to compare it"
  [[ $actual == "$expected" ]]
}

binaries=$(native_binaries) || die "$browser_dir/unit_tests.txt cannot be read"
native_files=()
while IFS= read -r binary; do
  if [[ -n $binary ]]; then native_files+=("$out/$binary"); fi
done <<<"$binaries"
# What chrome's record names: on macOS the app bundle as a whole and, for a
# release build, the packaging folder beside it, which a release signs it
# with.
if building_for_mac; then
  chrome_files=("$out/Chromium.app")
  if [[ $variant == release ]]; then chrome_files+=("$(mac_packaging_folder "$out")"); fi
else
  chrome_files=("$(chrome_executable "$out")")
fi

differing=0
if ! same_record "$out/XRIO_CHROME_BUILD.txt" "${#chrome_files[@]}" "${chrome_files[@]}" \
  chrome_build_record "$src" "$out" "$variant"; then
  echo chrome
  differing=1
fi
# An empty list's array is written so, as Bash 3.2 takes it under set -u.
if ! same_record "$out/XRIO_NATIVE_TESTS_BUILD.txt" "${#native_files[@]}" ${native_files[@]+"${native_files[@]}"} \
  browser_native_tests_record "$src" "$out" "$variant"; then
  echo 'native tests'
  differing=1
fi
if ! same_record "$out/XRIO_PERSONA_VALIDATOR_BUILD.txt" 1 "$out/xrio_persona_validator_fixture" \
  persona_validator_build_record "$src" "$out" "$variant"; then
  echo 'Persona validator'
  differing=1
fi
copy_status=0
diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null 2>&1 || copy_status=$?
# diff exits 1 for a difference and 2 for trouble, which a missing copy is
# too: that one differs, any other is a read that failed.
case $copy_status in
  0) ;;
  1) echo src/xrio; differing=1 ;;
  *)
    if [[ ! -e $src/xrio ]]; then
      echo src/xrio
      differing=1
    else
      die "the checkout's copy of browser/xrio, $src/xrio, cannot be read"
    fi
    ;;
esac
(( differing == 0 )) || exit 3
