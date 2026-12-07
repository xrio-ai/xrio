#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-sums.sh: a folder of the files its sums name, each of its
# SHA-256, nested ones among them, passes; one that holds another file, an
# empty folder, a link where a file is named or beside the files, lacks a
# file, or holds one of another SHA-256, is refused, each saying why; and so
# are sums that name no file.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}
# A folder of two files, one nested, and its sums, made new.
made() {
  rm -rf "$work/folder" "$work/sums"
  mkdir -p "$work/folder/files"
  printf 'notes' >"$work/folder/notes.md"
  printf 'package' >"$work/folder/files/xrio-dev-0.1.0.tgz"
  (cd "$work/folder" && sha256sum -- notes.md files/*) >"$work/sums"
}
passes() { # <the case>
  bash "$here/check-sums.sh" "$work/folder" "$work/sums" 2>"$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}
refused() { # <what the refusal says> <the case>
  if bash "$here/check-sums.sh" "$work/folder" "$work/sums" 2>"$work/stderr"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}

made
passes "the files the sums name, each of its SHA-256"
made
printf 'more' >"$work/folder/files/other.tgz"
refused "and $work/sums names" "a file the sums do not name"
made
mkdir "$work/folder/empty"
refused "holds what is not a regular file: empty" "an empty folder"
made
rm "$work/folder/files/xrio-dev-0.1.0.tgz"
refused "and $work/sums names" "a file the sums name missing"
made
printf 'packagE' >"$work/folder/files/xrio-dev-0.1.0.tgz"
refused "is not of the SHA-256" "a file of another SHA-256"
made
mv "$work/folder/notes.md" "$work/notes.md"
ln -s "$work/notes.md" "$work/folder/notes.md"
refused "holds what is not a regular file: notes.md" "a link where a file is named"
made
ln -s notes.md "$work/folder/link"
refused "and $work/sums names" "a link beside the files"
made
: >"$work/sums"
refused "names no file" "sums that name no file"
echo "check-sums.sh: every case passed"
