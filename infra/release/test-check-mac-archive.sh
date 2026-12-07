#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-mac-archive.sh's own refusals, on Linux as CI runs it: its
# arguments, the Team ID among them, the signed archive against SHA256SUMS,
# and each archive's app.
# Its checks of the signatures need codesign, and test-sign-mac-app.sh holds
# them on a Mac; here a pair of archives that passes every check before them
# is refused only because codesign is macOS's.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}

[[ $(uname -s) != Darwin ]] || fail "test-check-mac-archive.sh holds the refusals before codesign; on a Mac, run test-sign-mac-app.sh"

name=xrio-browser-156.0.8078.80-darwin-arm64.tar.xz
# Writes <archive> holding the entries given, each a folder made for it.
archive() { # <archive> <entry>...
  local archive=$1
  shift
  rm -rf "$work/tree"
  mkdir "$work/tree"
  for entry in "$@"; do mkdir -p "$work/tree/$entry"; done
  tar -cJf "$archive" -C "$work/tree" .
}
archive "$work/unsigned.tar.xz" Chromium.app/Contents/MacOS "Chromium Packaging"
mkdir "$work/draft"
archive "$work/draft/$name" Chromium.app/Contents/MacOS personas
sums() { (cd "$work/draft" && sha256sum --binary -- "$name" >"$work/SHA256SUMS"); }
sums

refusals=0
run() {
  refusals=$((refusals + 1))
  rm -rf "$work/out"
  bash "$here/check-mac-archive.sh" "$@" >"$work/stdout" 2>"$work/stderr"
}
archive_refused() {
  refused "$@"
  [[ ! -s $work/stdout ]] || fail "Printed an executable though refused: $2"
}
arguments=("$work/unsigned.tar.xz" "$work/draft/$name" "$work/SHA256SUMS" "$work/out")

archive_refused "usage: check-mac-archive.sh" "four arguments" ad-hoc "${arguments[@]:0:3}"
archive_refused "other is neither ad-hoc nor developer-id" "a mode it does not know" other "${arguments[@]}"
archive_refused "unsigned.tar.xz is not a Team ID" "developer-id without a team" developer-id "${arguments[@]}"
archive_refused "abcde12345 is not a Team ID" "a team that is not ten capitals and digits" developer-id abcde12345 "${arguments[@]}"
archive_refused "usage: check-mac-archive.sh" "a team given to ad-hoc" ad-hoc ABCDE12345 "${arguments[@]}"
archive_refused "$work/none is not a file" "an unsigned archive that does not exist" ad-hoc "$work/none" "${arguments[@]:1}"
mkdir "$work/out"
if bash "$here/check-mac-archive.sh" ad-hoc "${arguments[@]}" 2>"$work/stderr"; then fail "Not refused: an out folder that exists"; fi
grep -qF "$work/out exists already" "$work/stderr" || fail "An out folder that exists is refused without saying so"
[[ -z $(ls -A "$work/out") ]] || fail "An out folder that exists was written to"

# SHA256SUMS: a line for another name, a line of another SHA-256, and a
# line as sha256sum writes it in text mode, which the release never writes.
sha256sum --binary -- "$work/unsigned.tar.xz" | sed "s|\*.*|*other.tar.xz|" >"$work/SHA256SUMS"
archive_refused "names no $name" "SHA256SUMS that names another archive" ad-hoc "${arguments[@]}"
printf '%064d *%s\n' 0 "$name" >"$work/SHA256SUMS"
archive_refused "$name's SHA-256 is" "a signed archive other than the one SHA256SUMS gives" ad-hoc "${arguments[@]}"
(cd "$work/draft" && sha256sum -- "$name" >"$work/SHA256SUMS")
archive_refused "names no $name" "a line sha256sum writes in text mode" ad-hoc "${arguments[@]}"

# Each archive holds one app at its top.
archive "$work/draft/$name" personas
sums
archive_refused "$work/draft/$name holds no single app at its top" "a signed archive with no app" ad-hoc "${arguments[@]}"
archive "$work/draft/$name" Chromium.app/Contents Other.app/Contents
sums
archive_refused "$work/draft/$name holds no single app at its top" "a signed archive with two apps" ad-hoc "${arguments[@]}"
archive "$work/draft/$name" Chromium.app/Contents/MacOS personas
sums
archive "$work/unsigned.tar.xz" "Chromium Packaging"
archive_refused "$work/unsigned.tar.xz holds no single app at its top" "an unsigned archive with no app" ad-hoc "${arguments[@]}"
echo "not an archive" >"$work/unsigned.tar.xz"
archive_refused "$work/unsigned.tar.xz cannot be unpacked" "an unsigned file that is not an archive" ad-hoc "${arguments[@]}"

# A pair that passes each check above reaches codesign.
archive "$work/unsigned.tar.xz" Chromium.app/Contents/MacOS "Chromium Packaging"
archive_refused "codesign, which only macOS has" "a pair that passes every check before codesign, in ad-hoc" ad-hoc "${arguments[@]}"
archive_refused "codesign, which only macOS has" "a pair that passes every check before codesign, in developer-id" \
  developer-id ABCDE12345 "${arguments[@]}"

echo "check-mac-archive.sh: $((refusals + 1)) refusals before codesign, each saying why"
