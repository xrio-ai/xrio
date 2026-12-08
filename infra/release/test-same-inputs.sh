#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks same-inputs.sh in a Git repository of its own, made from this
# checkout's browser/ folder: of the browser releases' tags, it prints those
# whose commits have the browser inputs of the commit given, a change
# outside the inputs, in browser/ or not, changing nothing, each with the
# commit it names, through an annotated tag too, and passes over a tag that
# is no browser release's; it prints none where the inputs differ, or where
# the commit's own hashing script hashes them otherwise. It refuses, saying
# why, a commit the checkout does not have, a commit whose inputs cannot be
# hashed, and a browser release's tag naming one.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

fail() {
  echo "$*" >&2
  exit 1
}
repository=$work/repository
git init -q "$repository"
cp -R "$root/browser" "$repository/browser"
mkdir -p "$repository/infra/ci-runner"
cp "$root/infra/ci-runner/browser-inputs.sh" "$repository/infra/ci-runner/"
committed() { # <message>
  git -C "$repository" add -A && git -C "$repository" commit -q -m "$1" && git -C "$repository" rev-parse HEAD
}
first=$(committed "the browser")
git -C "$repository" tag browser-1.0.0.0
git -C "$repository" tag browser-next
git -C "$repository" tag v0.1.0
echo "not an input" >"$repository/browser/tools/note.txt"
outside=$(committed "a file beside the inputs")
git -C "$repository" tag -a -m "annotated" browser-1.0.0.0-2
input=$(find "$repository/browser/xrio" -type f | LC_ALL=C sort | head -n 1)
echo "// changed" >>"$input"
changed=$(committed "an input changed")
git -C "$repository" tag browser-2.0.0.0
echo "Xrio" >"$repository/README.md"
head=$(committed "outside the browser")
sed -i 's/cut -c1-16/cut -c1-15/' "$repository/browser/tools/common.sh"
grep -qF 'cut -c1-15' "$repository/browser/tools/common.sh" || fail "The fixture's hashing script was not changed"
rehashed=$(committed "the inputs hashed otherwise")
git -C "$repository" checkout "$head" -- browser/tools/common.sh
echo 'echo "changed hasher"' >>"$repository/infra/ci-runner/browser-inputs.sh"
hasher=$(committed "the hasher changed")
git -C "$repository" checkout "$head" -- infra/ci-runner/browser-inputs.sh
printf '\n# changed\n' >>"$repository/browser/args/win.gn"
windows=$(committed "only Windows inputs changed")
git -C "$repository" rm -q browser/patches/series
broken=$(committed "the patch series removed")

prints() { # <the case> <commit> <what it must print>
  (cd "$repository" && bash "$here/same-inputs.sh" "$2") >"$work/stdout" 2>"$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
  [[ $(<"$work/stdout") == "$3" ]] || fail "It printed '$(<"$work/stdout")', not '$3': $1"
}
run() {
  (cd "$repository" && bash "$here/same-inputs.sh" "$@") >"$work/stdout" 2>"$work/stderr"
}

prints "a commit beside the inputs" "$outside" "browser-1.0.0.0 $first"$'\n'"browser-1.0.0.0-2 $outside"
prints "a commit outside the browser" "$head" "browser-2.0.0.0 $changed"
prints "a commit by its tag" browser-2.0.0.0 "browser-2.0.0.0 $changed"
prints "inputs hashed otherwise" "$rehashed" ""
prints "the browser inputs script changed" "$hasher" ""
prints "Windows inputs changed" "$windows" ""
refused "is no commit of this checkout" "a commit the checkout lacks" dddddddddddddddddddddddddddddddddddddddd
refused "the browser inputs of $broken cannot be hashed" "a commit whose inputs cannot be hashed" "$broken"
git -C "$repository" tag browser-3.0.0.0 "$broken"
refused "which browser-3.0.0.0 names, cannot be hashed" "a tag naming a commit whose inputs cannot be hashed" "$head"
version=$(cat "$repository/browser/chromium_version.txt")
nightly=browser-$version-next.20261208
git -C "$repository" tag "$nightly" "$changed"
passes "the nightly browser tag points at its package commit" "$changed" 20261208
[[ $(<"$work/stdout") == "$nightly $changed" ]] || fail "The nightly browser tag was not selected"
refused "$nightly does not name $head" "the nightly tag points at a different commit with the same browser inputs" "$head" 20261208
refused "is missing: release the browser first" "the date has no nightly browser tag" "$changed" 20261209
echo "same-inputs.sh: every case passed"
