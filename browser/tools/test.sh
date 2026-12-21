#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Tests the other tools against a real Chromium checkout.
#
#   browser/tools/test.sh CHROMIUM_SRC
#
# The tools run from a temporary copy of browser/, so this repository's
# patches are never touched. The checkout must be on the xrio branch at the
# release tag, with no patches applied, and every dependency at the revision
# the release pins, because the tests commit to src and to one dependency and
# reset them; they leave them that way again, put the copy of our code back
# as it was, and delete only the branches they create. Never run it while a
# build of the same checkout is running: the tests change source files.
set -uo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: test.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
tag=refs/tags/$version
require_no_import_in_progress "$src"
# Without patched dependencies named, any dependency off its revision fails.
require_clean "$src"
require_unchanged_xrio_copy "$src"
require_xrio_branch "$src" "$version"
[[ $(git -C "$src" rev-parse xrio) == $(git -C "$src" rev-parse "$tag") ]] ||
  die "the xrio branch has patches applied: test on a checkout without them"

work=$(mktemp -d)
# The checkout's copy of our code, its record and git's exclude file are set
# aside while the tests use stand-ins, and put back when the tests end, however
# they end. Moved, not copied again, so that no file gets a new timestamp and
# the next build compiles nothing twice.
record=$(xrio_copy_record "$src")
exclude=$(git -C "$src" rev-parse --absolute-git-dir)/info/exclude
put_back_done=false
put_back() {
  # Once only: a second run would delete what the first one put back.
  if $put_back_done; then return 0; fi
  put_back_done=true
  rm -rf "$src/xrio" "$record"
  [[ ! -e $work/xrio ]] || mv "$work/xrio" "$src/xrio"
  [[ ! -e $work/xrio-copy ]] || mv "$work/xrio-copy" "$record"
  if [[ -e $work/exclude ]]; then mv "$work/exclude" "$exclude"; else rm -f "$exclude"; fi
}
trap 'put_back; rm -rf "$work"' EXIT
[[ ! -e $src/xrio ]] || mv "$src/xrio" "$work/xrio"
[[ ! -e $record ]] || mv "$record" "$work/xrio-copy"
[[ ! -e $exclude ]] || cp "$exclude" "$work/exclude"
state_of_copy() { if [[ -d $1 ]]; then directory_checksums "$1"; else echo absent; fi; }
copy_before=$(state_of_copy "$work/xrio")
cp -R "$browser_dir" "$work/browser"
copy=$work/browser
tools=$copy/tools
existing_branches=$(git -C "$src" branch --list 'xrio-*' --format='%(refname:short)')
# The dependency the tests patch, and the branches it has.
dependency_path=third_party/swiftshader
dependency_directory=$(dependency_dir "$src" "$dependency_path") || exit
dependency_pinned=$(dependency_base "$src" "$version" "$dependency_path") || exit
dependency_branches=$(git -C "$dependency_directory" branch --list 'xrio*' --format='%(refname:short)')
[[ -z $(git -C "$dependency_directory" branch --show-current) ]] ||
  die "$dependency_directory is on a branch: test on a checkout whose dependencies sync.sh left detached"
# The tests make its xrio branch, and would reset one that holds commits.
! git -C "$dependency_directory" rev-parse --verify --quiet refs/heads/xrio >/dev/null ||
  die "$dependency_directory has an xrio branch: test on a checkout without dependency patches, as an import of an empty series leaves it, or keep the branch under another name first (git branch -m xrio xrio-backup-<time>)"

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
  # The dependencies' series too.
  find "$copy/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
}

# The tests start from a series without patches, whatever the repository has.
empty_series
# Stand-ins for our code, so that the tests do not depend on what it holds,
# but for the target args/common.gn names, without which gn gen fails, and the
# DevTools domain export-protocol.sh converts.
rm -rf "$copy/xrio"
mkdir -p "$copy/xrio/browser" "$copy/xrio/common" "$copy/xrio/protocol"
cp "$browser_dir/xrio/protocol/Xrio.pdl" "$copy/xrio/protocol/"
echo "first" >"$copy/xrio/browser/kept.txt"
echo "first" >"$copy/xrio/browser/removed.txt"
echo "first" >"$copy/xrio/browser/untouched.txt"
printf '%s\n' "# SPDX-License-Identifier: AGPL-3.0-only" 'group("persona_targets") {}' >"$copy/xrio/common/BUILD.gn"
same_as_copy() { diff -r "$copy/xrio" "$src/xrio"; }
ignored() { git -C "$src" check-ignore -q xrio/; }

echo "== Import backup names"
check "imports in one second keep every previous tip" "$tools/test-import-backups.sh"
check "patches to dependencies, in stand-in repositories" "$tools/test-dependency-patches.sh"
# The test checks that the list's followers exist, and the copy lacks them or
# has stand-ins for them.
check "followed upstream files, in stand-in repositories" "$browser_dir/tools/test-followed-upstream.sh"
check "the followed upstream list matches the release" "$tools/check-followed-upstream.sh" "$src"

echo "== Build and ASan checks"
check "default build targets and test-list inputs" "$tools/test-build-targets.sh"
# This test also needs infra/ci-runner, which the browser-only copy lacks.
check "complete browser input identities" python3 -B "$browser_dir/tools/test-browser-inputs.py"
# This test also sources tests/process-start.sh, which the browser-only copy lacks.
check "ASan wrapper: report capture, copied resources, PATH and links" env \
  CXX="${CXX:-$src/third_party/llvm-build/Release+Asserts/bin/clang++}" "$browser_dir/tools/test-asan-executable.sh"
# This test also reads the cases that crash a renderer on purpose, in packages/,
# which the browser-only copy lacks.
check "ASan result validation" python3 -B "$browser_dir/tools/test-asan-results.py"
check "ASan resource record" python3 -B "$tools/test-asan-resources.py"
check "Linux font set lines" python3 -B "$tools/test-linux-font-set.py"

echo "== Bad input"
check "sync.sh without arguments fails" refuses "$tools/sync.sh"
check "build.sh with an unknown variant fails" refuses "$tools/build.sh" "$src" nightly
check "build.sh fails on a misspelled setting" bash -c "
  printf 'dcheck_always_on = false\nsafe_browsing_use_unrarr = false\n' >'$copy/args/typo.gn'
  ! '$tools/build.sh' --gen-only '$src' typo"
rm -f "$copy/args/typo.gn"
rm -rf "$src/out/xrio-typo"

echo "== Our code in the checkout"
# build.sh has copied the stand-ins already, in the checks above. Without the
# copy and without git's entry, the next checks are about import.sh alone.
rm -rf "$src/xrio"
printf '*.swp' >"$exclude"
check "git does not ignore xrio/ yet" refuses ignored
check "import.sh copies browser/xrio into the checkout" bash -c "'$tools/import.sh' '$src' && diff -r '$copy/xrio' '$src/xrio'"
check "it makes git ignore the copy, after a last line without a newline" ignored
check "git does not see the copy" bash -c "[[ -z \$(git -C '$src' status --porcelain -- xrio) ]]"
echo "second" >"$copy/xrio/browser/kept.txt"
rm "$copy/xrio/browser/removed.txt"
echo "first" >"$copy/xrio/browser/added.txt"
chmod +x "$copy/xrio/browser/kept.txt"
# An old date on a file that does not change shows whether it is written again.
touch -t 202001010000 "$src/xrio/browser/untouched.txt"
touch "$work/marker"
printf 'dcheck_always_on = false\n' >"$copy/args/copytest.gn"
check "build.sh copies what changed, was added and was removed" bash -c "'$tools/build.sh' --gen-only '$src' copytest && diff -r '$copy/xrio' '$src/xrio'"
check "it leaves a file that did not change alone" test "$src/xrio/browser/untouched.txt" -ot "$work/marker"
check "it carries a file's mode" test -x "$src/xrio/browser/kept.txt"
rm -f "$copy/args/copytest.gn"
rm -rf "$src/out/xrio-copytest"
touch "$src/xrio/.DS_Store"
check "a .DS_Store in the checkout's copy is no change" "$tools/import.sh" "$src"
rm -f "$src/xrio/.DS_Store"
ln -s kept.txt "$copy/xrio/browser/link.txt"
check "import.sh refuses a symbolic link in browser/xrio" refuses "$tools/import.sh" "$src"
rm "$copy/xrio/browser/link.txt"
# With a commit on the branch, a refusal that came too late would show: the
# branch would be reset, and the commit kept on a backup branch.
commit_change "A change before a refused import" "A line added by browser/tools/test.sh."
xrio_with_commit=$(git -C "$src" rev-parse xrio)
branches_with_commit=$(git -C "$src" branch --list 'xrio-*' --format='%(refname:short)')
echo "changed in the checkout" >>"$src/xrio/browser/kept.txt"
check "import.sh refuses a copy that was changed in the checkout" refuses "$tools/import.sh" "$src"
check "the refusal left the branch and its commit as they were" bash -c "
  [[ \$(git -C '$src' rev-parse xrio) == $xrio_with_commit ]] &&
  [[ \$(git -C '$src' branch --list 'xrio-*' --format='%(refname:short)') == '$branches_with_commit' ]]"
check "build.sh refuses it too" refuses "$tools/build.sh" --gen-only "$src" release
check "the refusals kept the change" grep -q "changed in the checkout" "$src/xrio/browser/kept.txt"
rm -rf "$src/xrio"
echo "not a directory" >"$src/xrio"
check "import.sh refuses a copy that is a file" refuses "$tools/import.sh" "$src"
check "it left the file" test -f "$src/xrio"
rm -f "$src/xrio"
check "import.sh copies again once the changed copy is deleted" bash -c "'$tools/import.sh' '$src' && diff -r '$copy/xrio' '$src/xrio'"
chmod a-r "$copy/xrio/browser/added.txt"
echo "third" >"$copy/xrio/browser/kept.txt"
check "import.sh fails when a file cannot be copied" refuses "$tools/import.sh" "$src"
chmod a+r "$copy/xrio/browser/added.txt"
check "the next import.sh does not take the failed copy for a changed one" bash -c "'$tools/import.sh' '$src' && diff -r '$copy/xrio' '$src/xrio'"

echo "== sync.sh"
xrio_before=$(git -C "$src" rev-parse xrio)
check "sync.sh succeeds from the xrio branch" "$tools/sync.sh" "$src"
check "it leaves HEAD detached at the tag" detached_at_tag
check "it leaves our code in the checkout" same_as_copy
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
check "the subject in brackets is kept" bash -c "grep -qxF '[Persona] A subject in brackets' <<<\"\$(git -C '$src' log --format=%s -2)\""
check "export.sh again" "$tools/export.sh" "$src"
check "the second export is byte-identical" diff -r "$work/first-export" "$copy/patches"
mkdir "$work/home"
printf '%s\n' "[format]" "suffix = .diff" "coverLetter = true" "thread = shallow" "signOff = true" \
  "numbered = true" "[diff]" "noprefix = true" "mnemonicPrefix = true" >"$work/home/.gitconfig"
check "export.sh under personal settings that change format-patch" env HOME="$work/home" "$tools/export.sh" "$src"
check "the export is still byte-identical" diff -r "$work/first-export" "$copy/patches"

echo "== A dependency's patches"
git -C "$dependency_directory" switch -q -C xrio "$dependency_pinned"
echo "A line added by browser/tools/test.sh." >>"$dependency_directory/README.md"
git -C "$dependency_directory" commit -q -am "A change to a dependency" -m "A change made by browser/tools/test.sh." -m "$trailers"
dependency_tree=$(git -C "$dependency_directory" rev-parse "HEAD^{tree}")
check "export.sh writes the dependency's patch into its own directory" bash -c "
  '$tools/export.sh' '$src' && test -f '$copy/patches/$dependency_path/A-change-to-a-dependency.patch'"
cp -R "$copy/patches" "$work/dependency-export"
check "import.sh applies it on the dependency's xrio branch" bash -c "
  '$tools/import.sh' '$src' && [[ \$(git -C '$dependency_directory' rev-parse 'xrio^{tree}') == $dependency_tree ]]"
check "export.sh again is byte-identical" bash -c "'$tools/export.sh' '$src' && diff -r '$work/dependency-export' '$copy/patches'"
git -C "$dependency_directory" switch -q --detach
check "build.sh refuses the dependency off its xrio branch" bash -c "
  ! output=\$('$tools/build.sh' --gen-only '$src' release 2>&1) && [[ \$output == *'is not on its xrio branch'* ]]"
git -C "$dependency_directory" switch -q xrio
rm -r "$copy/patches/$dependency_path"
check "import.sh puts the dependency back at its revision once the series drops it" bash -c "
  '$tools/import.sh' '$src' && [[ -z \$(git -C '$dependency_directory' branch --show-current) && \$(git -C '$dependency_directory' rev-parse HEAD) == $dependency_pinned ]]"
check "src reports no change" has_no_changes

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
git -C "$src" add -f xrio/browser/kept.txt
git -C "$src" commit -q -m "Our code in a commit" -m "$trailers"
check "export.sh refuses a commit that holds files of xrio/" refuses "$tools/export.sh" "$src"
# Not --hard, which would delete the file from the copy.
git -C "$src" reset -q HEAD~1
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
for branch in $(git -C "$dependency_directory" branch --list 'xrio*' --format='%(refname:short)'); do
  grep -qxF "$branch" <<<"$dependency_branches" || git -C "$dependency_directory" branch -q -D "$branch"
done
put_back
check "the checkout's copy of our code is as it was" test "$(state_of_copy "$src/xrio")" = "$copy_before"
check "the xrio branch is the tag again" head_is_tag
check "no uncommitted changes" has_no_changes
check "no branches left by the tests" bash -c "[[ \$(git -C '$src' branch --list 'xrio-*' --format='%(refname:short)') == '$existing_branches' ]]"
check "the dependency is at its revision again" bash -c "
  [[ -z \$(git -C '$dependency_directory' branch --show-current) && \$(git -C '$dependency_directory' rev-parse HEAD) == $dependency_pinned ]]"
check "no branches left in it by the tests" bash -c "[[ \$(git -C '$dependency_directory' branch --list 'xrio*' --format='%(refname:short)') == '$dependency_branches' ]]"

echo
echo "$passed passed, $failed failed"
(( failed == 0 ))
