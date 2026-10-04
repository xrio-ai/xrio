#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Tests the other tools against a real Chromium checkout.
#
#   browser/tools/test.sh CHROMIUM_SRC
#
# The tools run from a temporary copy of browser/, so this repository's
# patches are never touched. The checkout must be on the xrio branch at the
# release tag, with no patches applied, because the tests commit to it and
# reset it; they leave it that way again, and delete only the branches they
# create. Never run it while a build of the same checkout is running: the
# tests change source files.
set -uo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: test.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
tag=refs/tags/$version
require_clean "$src"
require_xrio_branch "$src" "$version"
[[ $(git -C "$src" rev-parse xrio) == $(git -C "$src" rev-parse "$tag") ]] ||
  die "the xrio branch has patches applied: test on a checkout without them"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$browser_dir" "$work/browser"
copy=$work/browser
tools=$copy/tools
existing_branches=$(git -C "$src" branch --list 'xrio-*' --format='%(refname:short)')

passed=0
failed=0
# Runs a command that must succeed, and reports it.
check() {
  local what=$1
  shift
  if "$@" >"$work/check.log" 2>&1; then
    passed=$((passed + 1))
    echo "PASS  $what"
  else
    failed=$((failed + 1))
    echo "FAIL  $what"
    tail -5 "$work/check.log" | sed 's/^/      /'
  fi
}
refuses() { ! "$@"; }
head_is_tag() { [[ $(git -C "$src" rev-parse HEAD) == $(git -C "$src" rev-parse "$tag") ]]; }
detached_at_tag() { [[ -z $(git -C "$src" branch --show-current) ]] && head_is_tag; }
has_no_changes() { [[ -z $(git -C "$src" status --porcelain --untracked-files=no) ]]; }
trailers=$'License: AGPL-3.0-only\nVerified-By: browser/tools/test.sh'
# Commits a one-line change to Chromium's README with the given subject.
commit_change() {
  echo "$2" >>"$src/README.md"
  git -C "$src" commit -q -am "$1" -m "A change made by browser/tools/test.sh." -m "$trailers"
}
empty_series() {
  printf '%s\n' "# The patches of Xrio Browser, applied in this order by tools/import.sh." \
    "# Written by tools/export.sh from the commits of the xrio branch: change" \
    "# the commits, not this file." >"$copy/patches/series"
  rm -f "$copy"/patches/*.patch
}

echo "== Bad input"
check "sync.sh without arguments fails" refuses "$tools/sync.sh"
check "build.sh with an unknown variant fails" refuses "$tools/build.sh" "$src" nightly
check "build.sh fails on a misspelled setting" bash -c "
  printf 'dcheck_always_on = false\nsafe_browsing_use_unrarr = false\n' >'$copy/args/typo.gn'
  ! '$tools/build.sh' --gen-only '$src' typo"
rm -f "$copy/args/typo.gn"
rm -rf "$src/out/xrio-typo"

echo "== sync.sh"
xrio_before=$(git -C "$src" rev-parse xrio)
check "sync.sh succeeds from the xrio branch" "$tools/sync.sh" "$src"
check "it leaves HEAD detached at the tag" detached_at_tag
check "it leaves the xrio branch as it was" bash -c "[[ \$(git -C '$src' rev-parse xrio) == $xrio_before ]]"
check "build.sh then refuses the unpatched checkout" refuses "$tools/build.sh" --gen-only "$src" release

echo "== import.sh refusals"
echo 1.0.0.0 >"$copy/chromium_version.txt"
check "import.sh refuses a checkout at another version" refuses "$tools/import.sh" "$src"
echo "$version" >"$copy/chromium_version.txt"
check "import.sh refuses without a committer name" refuses env GIT_COMMITTER_NAME= "$tools/import.sh" "$src"
check "the refusals changed nothing" detached_at_tag
check "import.sh succeeds with the empty series" "$tools/import.sh" "$src"
check "the xrio branch is the tag" head_is_tag

echo "== A round trip"
commit_change "[Persona] A subject in brackets" "First line added by browser/tools/test.sh."
commit_change "A second change" "Second line added by browser/tools/test.sh."
tree=$(git -C "$src" rev-parse "HEAD^{tree}")
check "export.sh writes two patches" "$tools/export.sh" "$src"
check "a subject in brackets names its file" test -f "$copy/patches/Persona-A-subject-in-brackets.patch"
cp -R "$copy/patches" "$work/first-export"
printf '%s' "$(cat "$copy/patches/series")" >"$work/series" && cp "$work/series" "$copy/patches/series"
check "the series now ends without a newline" bash -c "[[ \$(tail -c1 '$copy/patches/series' | od -An -tx1 | tr -d ' ') != 0a ]]"
check "import.sh applies both patches" "$tools/import.sh" "$src"
check "the files are the same as before" bash -c "[[ \$(git -C '$src' rev-parse 'HEAD^{tree}') == $tree ]]"
check "the subject in brackets is kept" bash -c "git -C '$src' log --format=%s -2 | grep -qxF '[Persona] A subject in brackets'"
check "export.sh again" "$tools/export.sh" "$src"
check "the second export is byte-identical" diff -r "$work/first-export" "$copy/patches"
mkdir "$work/home"
printf '%s\n' "[format]" "suffix = .diff" "coverLetter = true" "thread = shallow" "signOff = true" \
  "numbered = true" "[diff]" "noprefix = true" "mnemonicPrefix = true" >"$work/home/.gitconfig"
check "export.sh under personal settings that change format-patch" env HOME="$work/home" "$tools/export.sh" "$src"
check "the export is still byte-identical" diff -r "$work/first-export" "$copy/patches"

echo "== export.sh refusals"
git -C "$src" switch -q -c xrio-test-merge "$tag"
echo "A line added by browser/tools/test.sh." >"$src/xrio-test-merge.txt"
git -C "$src" add xrio-test-merge.txt
git -C "$src" commit -q -m "A change on another branch" -m "$trailers"
git -C "$src" switch -q xrio
git -C "$src" merge -q --no-edit --no-ff xrio-test-merge
check "a merge commit exists" bash -c "[[ -n \$(git -C '$src' rev-list --merges '$tag..xrio') ]]"
check "export.sh refuses it" refuses "$tools/export.sh" "$src"
git -C "$src" reset -q --hard HEAD~1
git -C "$src" branch -q -D xrio-test-merge
printf '%s\n' "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001" \
  "From: Test <test@example.invalid>" "Subject: A patch that cannot apply" "" "---" \
  "diff --git a/README.md b/README.md" "--- a/README.md" "+++ b/README.md" "@@ -1 +1 @@" \
  "-A line that does not exist" "+Its replacement" >"$work/broken.patch"
git -C "$src" am --3way "$work/broken.patch" >/dev/null 2>&1
check "an import is stopped at a conflict" test -d "$(git -C "$src" rev-parse --absolute-git-dir)/rebase-apply"
check "export.sh refuses to run during it" refuses "$tools/export.sh" "$src"
check "import.sh refuses to run during it" refuses "$tools/import.sh" "$src"
check "sync.sh refuses to run during it" refuses "$tools/sync.sh" "$src"
git -C "$src" am --abort

echo "== export-protocol.sh"
check "it refuses without OUT_DIR outside the repository" refuses "$tools/export-protocol.sh" "$src"
check "it exports on the xrio branch" "$tools/export-protocol.sh" "$src" "$work/protocol"

echo "== Putting the checkout back"
empty_series
"$tools/import.sh" "$src" >/dev/null
for branch in $(git -C "$src" branch --list 'xrio-backup-*' --format='%(refname:short)'); do
  grep -qxF "$branch" <<<"$existing_branches" || git -C "$src" branch -q -D "$branch"
done
check "the xrio branch is the tag again" head_is_tag
check "no uncommitted changes" has_no_changes
check "no branches left by the tests" bash -c "[[ \$(git -C '$src' branch --list 'xrio-*' --format='%(refname:short)') == '$existing_branches' ]]"

echo
echo "$passed passed, $failed failed"
(( failed == 0 ))
