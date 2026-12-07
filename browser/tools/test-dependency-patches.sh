#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Exercises the patches to dependency repositories with real git repositories
# standing in for a Chromium checkout: src, with its dependencies as gitlinks
# as Chromium's are, and stand-ins for gclient, gn and autoninja. It needs no
# Chromium checkout or depot_tools.
#
#   browser/tools/test-dependency-patches.sh
set -uo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$browser_dir" "$work/browser"
copy=$work/browser
tools=$copy/tools
# The tests start from series without patches, whatever the repository has.
find "$copy/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
rm -f "$copy"/patches/*.patch
printf '%s\n' "# The patches of Xrio Browser, applied in this order by tools/import.sh." \
  "# Written by tools/export.sh from the commits of the xrio branch: change" \
  "# the commits, not this file." >"$copy/patches/series"
version=$(pinned_version)

# The checkout: src, at a release tag whose tree pins two dependencies, dep,
# which the tests patch, and other; a dependency that is not checked out,
# absent; and a directory of src's own, plain.
src=$work/chromium/src
mkdir -p "$src/chrome" "$src/third_party/plain" "$src/third_party/absent"
: >"$work/chromium/.gclient"
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' "$major" "$minor" "$build" "$patch" >"$src/chrome/VERSION"
echo "A file of src's own." >"$src/third_party/plain/README.md"
# The SDK a release builds with on macOS, as Chromium's file declares it.
mkdir -p "$src/build/config/mac"
printf '  mac_sdk_official_version = "26.5"\n' >"$src/build/config/mac/mac_sdk.gni"
# The release variant is optimized with profiles, which stand-ins for
# Chromium's scripts fetch (fixtures/profiles.py), committed with the release.
python3 "$browser_dir/tools/fixtures/profiles.py" "$src" "$copy"
git -C "$src" init -q
for repo in "$src" "$src/third_party/dep" "$src/third_party/other"; do
  git init -q "$repo"
  git -C "$repo" config user.name "Dependency test"
  git -C "$repo" config user.email test@example.invalid
  git -C "$repo" config commit.gpgsign false
done
# dep's file ends its lines with CRLF, as some files of Chromium's
# dependencies do, so that every case below patches carriage returns.
printf 'The first line of dep.\r\nIts second line.\r\n' >"$src/third_party/dep/README.md"
printf 'The first line of other.\nIts second line.\n' >"$src/third_party/other/README.md"
# dep has a revision before the release's, with the same README.md, so that a
# branch can start from it and still take the series' patches.
git -C "$src/third_party/dep" add README.md
git -C "$src/third_party/dep" commit -q -m "An earlier revision of dep"
echo "A file of the release's own." >"$src/third_party/dep/RELEASE.md"
git -C "$src/third_party/dep" add RELEASE.md
for name in dep other; do
  git -C "$src/third_party/$name" add README.md
  git -C "$src/third_party/$name" commit -q -m "The release's $name"
  # Detached, as gclient leaves a dependency.
  git -C "$src/third_party/$name" switch -q --detach
done
# Chromium's checkouts ignore what a dependency's own work tree holds; only a
# dependency's HEAD shows in src's status.
git -C "$src" config diff.ignoreSubmodules dirty
git -C "$src" add .gitignore chrome build tools v8 third_party/plain third_party/dep third_party/other 2>/dev/null
git -C "$src" update-index --add --cacheinfo "160000,$(git -C "$src/third_party/dep" rev-parse HEAD),third_party/absent"
git -C "$src" commit -q -m "Release fixture"
git -C "$src" tag "$version"
git -C "$src" switch -q -c xrio
# sync.sh fetches the tag from origin.
git -C "$src" remote add origin "$src"
dependency=$src/third_party/dep
other=$src/third_party/other
dependency_pinned=$(git -C "$dependency" rev-parse HEAD)
other_pinned=$(git -C "$other" rev-parse HEAD)

# Stand-ins for depot_tools. gclient checks what sync.sh promises it: src and
# every dependency detached, so that no branch is rebased, and Chromium's
# win_toolchain hook turned off, so that a checkout that targets Windows
# never mounts Microsoft's toolchain inside src.
mkdir "$work/bin"
cat >"$work/bin/gclient" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
for repo in "$XRIO_TEST_SRC" "$XRIO_TEST_SRC"/third_party/dep "$XRIO_TEST_SRC"/third_party/other; do
  [[ -z $(git -C "$repo" branch --show-current) ]] || { echo "gclient found $repo on a branch" >&2; exit 1; }
done
[[ ${DEPOT_TOOLS_WIN_TOOLCHAIN-} == 0 ]] || { echo "gclient would run Chromium's win_toolchain hook" >&2; exit 1; }
# Then, as gclient does, src goes to the release and each dependency to the
# revision the release records for it.
git -C "$XRIO_TEST_SRC" switch -q --detach "$XRIO_TEST_VERSION"
for name in dep other; do
  git -C "$XRIO_TEST_SRC/third_party/$name" switch -q --detach "$(git -C "$XRIO_TEST_SRC" rev-parse "$XRIO_TEST_VERSION:third_party/$name")"
done
SH
printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\nexit 0\n' >"$work/bin/autoninja"
# A stand-in gn, whose gen writes what the generated build reads of the
# profiles (fixtures/profiles.py).
python3 "$browser_dir/tools/fixtures/profiles.py" gn "$work/bin"
# On macOS, build.sh checks the selected Xcode's SDK against the release's.
printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\n%s\necho 26.5\n' \
  '[[ $* == "--sdk macosx --show-sdk-version" ]] || exit 1' >"$work/bin/xcrun"
chmod +x "$work/bin"/*
export PATH="$work/bin:$PATH" XRIO_TEST_SRC=$src XRIO_TEST_VERSION=$version
# So that sync.sh's own setting is what gclient sees, whatever the caller's
# shell set for a toolchain of its own.
unset DEPOT_TOOLS_WIN_TOOLCHAIN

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
# Runs a command that must fail with a message holding $1.
refuses() {
  local message=$1
  shift
  if "$@" >"$work/refusal.log" 2>&1; then
    echo "it succeeded"
    return 1
  fi
  grep -qF "$message" "$work/refusal.log" || { cat "$work/refusal.log"; return 1; }
}
on_branch() { [[ $(git -C "$1" branch --show-current) == "$2" ]]; }
detached_at() { [[ -z $(git -C "$1" branch --show-current) && $(git -C "$1" rev-parse HEAD) == "$2" ]]; }
marker_absent() { [[ ! -e $(import_marker "$src") ]]; }
backups() { git -C "$1" branch --list 'xrio-backup-*' --format='%(refname:short)' | wc -l | tr -d ' '; }
trailers=$'License: AGPL-3.0-only\nVerified-By: browser/tools/test-dependency-patches.sh'
# Commits a line added to a repository's README.md with the given subject.
commit_change() {
  echo "$3" >>"$1/README.md"
  git -C "$1" add README.md
  git -C "$1" commit -q -m "$2" -m "A change made by browser/tools/test-dependency-patches.sh." -m "$trailers"
}
build_gen() { "$tools/build.sh" --gen-only "$src" release; }

echo "== Exports and imports"
check "export.sh writes no directory for dependencies without commits" bash -c "
  '$tools/export.sh' '$src' && [[ -z \$(find '$copy/patches' -mindepth 1 -type d) ]]"
commit_change "$src" "A change to src" "A line of src's patch."
git -C "$dependency" switch -q -c xrio
commit_change "$dependency" "A change to the dependency" "A line of the dependency's first patch."
commit_change "$dependency" "Another change to it" "A line of its second patch."
src_tree=$(git -C "$src" rev-parse "xrio^{tree}")
dependency_tree=$(git -C "$dependency" rev-parse "xrio^{tree}")
check "export.sh writes the dependency's commits into its own directory" bash -c "
  '$tools/export.sh' '$src' &&
  [[ \$(grep -cv '^#' '$copy/patches/series') == 1 ]] &&
  [[ \$(grep -v '^#' '$copy/patches/third_party/dep/series') == \$'A-change-to-the-dependency.patch\nAnother-change-to-it.patch' ]] &&
  test -f '$copy/patches/third_party/dep/A-change-to-the-dependency.patch'"
check "its series says which repository it patches" grep -qF "to third_party/dep, applied in this order" \
  "$copy/patches/third_party/dep/series"
check "a dependency without commits gets no directory" test ! -e "$copy/patches/third_party/other"
cp -R "$copy/patches" "$work/first-export"
check "import.sh applies src's and the dependency's patches" "$tools/import.sh" "$src"
check "src holds the same files as before" test "$(git -C "$src" rev-parse "xrio^{tree}")" = "$src_tree"
check "the dependency holds the same files as before" test "$(git -C "$dependency" rev-parse "xrio^{tree}")" = "$dependency_tree"
check "the dependency is on its xrio branch, based on its pinned revision" bash -c "
  [[ \$(git -C '$dependency' branch --show-current) == xrio ]] && git -C '$dependency' merge-base --is-ancestor $dependency_pinned xrio"
check "each repository kept its previous commits on a backup branch" bash -c "
  [[ \$(git -C '$src' branch --list 'xrio-backup-*' | wc -l) -eq 1 && \$(git -C '$dependency' branch --list 'xrio-backup-*' | wc -l) -eq 1 ]]"
check "the import finished" marker_absent
check "the dependency left alone is at its pinned revision" detached_at "$other" "$other_pinned"
check "export.sh again" "$tools/export.sh" "$src"
check "the second export is byte-identical" diff -r "$work/first-export" "$copy/patches"
check "build.sh accepts the patched checkout" build_gen

echo "== Refusals"
git -C "$dependency" switch -q --detach
check "build.sh refuses a patched dependency off its xrio branch" refuses "is not on its xrio branch" build_gen
check "export.sh refuses it too" refuses "third_party/dep is not at the revision" "$tools/export.sh" "$src"
git -C "$dependency" switch -q xrio
git -C "$other" commit -q --allow-empty -m "A commit on no branch" -m "$trailers"
check "export.sh refuses a dependency moved off its revision, not onto an xrio branch" \
  refuses "not on an xrio branch" "$tools/export.sh" "$src"
check "import.sh refuses it too" refuses "not on an xrio branch" "$tools/import.sh" "$src"
check "sync.sh refuses it too" refuses "not on an xrio branch" "$tools/sync.sh" "$src"
git -C "$other" switch -q --detach "$other_pinned"
mkdir -p "$copy/patches/third_party/plain"
printf 'A.patch\n' >"$copy/patches/third_party/plain/series"
touch "$copy/patches/third_party/plain/A.patch"
check "import.sh refuses patches to a directory that is no dependency" refuses "no dependency of" "$tools/import.sh" "$src"
check "export.sh refuses them too" refuses "no dependency of" "$tools/export.sh" "$src"
rm -r "$copy/patches/third_party/plain"
mkdir -p "$copy/patches/third_party/absent"
cp "$copy/patches/third_party/dep/series" "$copy/patches/third_party/absent/series"
check "import.sh refuses patches to a dependency that is not checked out" \
  refuses "third_party/absent is not a repository" "$tools/import.sh" "$src"
rm -r "$copy/patches/third_party/absent"
ln -s dep "$copy/patches/third_party/linked"
check "import.sh refuses a symbolic link in browser/patches" refuses "symbolic link" "$tools/import.sh" "$src"
rm "$copy/patches/third_party/linked"
git -C "$dependency" commit -q --allow-empty -m "A commit without trailers"
check "export.sh refuses a dependency's commit without trailers" refuses "has no License: trailer" "$tools/export.sh" "$src"
check "the refusal wrote nothing" diff -r "$work/first-export" "$copy/patches"
git -C "$dependency" reset -q --hard HEAD~1
echo "uncommitted" >>"$dependency/README.md"
check "import.sh refuses a dependency with uncommitted changes" refuses "uncommitted changes" "$tools/import.sh" "$src"
check "the refusal left src's branch as it was" test "$(git -C "$src" rev-parse "xrio^{tree}")" = "$src_tree"
git -C "$dependency" checkout -q README.md
echo "uncommitted" >>"$other/README.md"
unpatched_changes="the dependency third_party/other of $src, or one nested in it, has uncommitted changes"
check "export.sh refuses a dependency it does not patch with uncommitted changes" \
  refuses "$unpatched_changes" "$tools/export.sh" "$src"
check "import.sh refuses it too" refuses "$unpatched_changes" "$tools/import.sh" "$src"
check "sync.sh refuses it too, as gclient would throw the changes away" refuses "$unpatched_changes" "$tools/sync.sh" "$src"
check "the refusals kept the changes" grep -qx "uncommitted" "$other/README.md"
git -C "$other" checkout -q README.md
# Only the configuration counts, as on a machine whose name gives git no
# email: src has an identity of its own, the dependency none.
git -C "$dependency" config --unset user.name
git -C "$dependency" config --unset user.email
src_xrio=$(git -C "$src" rev-parse xrio)
check "import.sh refuses a dependency without a committer identity" refuses "no committer identity in $dependency" \
  env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_COUNT=1 \
  GIT_CONFIG_KEY_0=user.useConfigOnly GIT_CONFIG_VALUE_0=true "$tools/import.sh" "$src"
check "the refusal reset no branch" bash -c "
  [[ \$(git -C '$src' rev-parse xrio) == $src_xrio && \$(git -C '$src' branch --list 'xrio-backup-*' | wc -l) -eq 1 ]]"
git -C "$dependency" config user.name "Dependency test"
git -C "$dependency" config user.email test@example.invalid
check "the repositories are as they were" bash -c "
  [[ \$(git -C '$dependency' rev-parse 'xrio^{tree}') == $dependency_tree ]] && [[ -z \$(git -C '$src' status --porcelain=v2 --untracked-files=no | grep -v ' third_party/dep\$') ]]"

echo "== A dependency's first patches, and dropping them"
git -C "$other" switch -q -c xrio
commit_change "$other" "A change to the other dependency" "A line of its patch."
check "export.sh writes a dependency's first patches" bash -c "
  '$tools/export.sh' '$src' && test -f '$copy/patches/third_party/other/A-change-to-the-other-dependency.patch'"
check "build.sh accepts it" build_gen
cp -R "$copy/patches" "$work/with-other"
rm -r "$copy/patches/third_party/other"
check "build.sh refuses a dependency on an xrio branch the series does not patch" \
  refuses "browser/patches has no patches for it" build_gen
check "export.sh writes it back" bash -c "'$tools/export.sh' '$src' && diff -r '$work/with-other' '$copy/patches'"
rm -r "$copy/patches/third_party/other"
check "import.sh puts it back at its pinned revision" "$tools/import.sh" "$src"
check "it is detached there, without its xrio branch" bash -c "
  [[ -z \$(git -C '$other' branch --show-current) && \$(git -C '$other' rev-parse HEAD) == $other_pinned ]] &&
  ! git -C '$other' show-ref --verify --quiet refs/heads/xrio"
check "its commits are on a backup branch" test "$(backups "$other")" = 1
check "src reports only the patched dependency" bash -c "[[ \$(git -C '$src' status --porcelain=v2 --untracked-files=no | grep -c .) == 1 ]]"
check "export.sh writes no directory for it" bash -c "'$tools/export.sh' '$src' && test ! -e '$copy/patches/third_party/other'"
check "the other patches are as before" diff -r "$work/first-export" "$copy/patches"

echo "== A dependency's commit recorded in src"
git -C "$other" switch -q -c xrio
commit_change "$other" "A change to the other dependency" "A line of its patch."
git -C "$src" add third_party/other
git -C "$src" commit -q -m "Record the other dependency's commit" -m "$trailers"
check "export.sh refuses a commit of src that records a dependency's commit" \
  refuses "records other revisions of third_party/other" "$tools/export.sh" "$src"
check "build.sh refuses it too" refuses "records other revisions of third_party/other" build_gen
git -C "$src" reset -q --hard HEAD~1
git -C "$other" switch -q --detach "$other_pinned"
git -C "$other" branch -q -D xrio
check "src is back to its own patches" bash -c "'$tools/export.sh' '$src' && diff -r '$work/first-export' '$copy/patches'"

echo "== An import stopped at a conflict"
# A patch with no blob ids, so that git cannot merge it in three ways, to a
# line src's README.md does not have.
printf '%s\n' "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001" \
  "From: Test <test@example.invalid>" "Subject: A patch that cannot apply" "" "$trailers" "---" \
  "diff --git a/README.md b/README.md" "--- a/README.md" "+++ b/README.md" "@@ -1 +1 @@" \
  "-A line that does not exist" "+Its replacement" >"$copy/patches/Cannot-apply.patch"
echo "Cannot-apply.patch" >>"$copy/patches/series"
check "import.sh stops at the conflict in src" refuses "import.sh --continue" "$tools/import.sh" "$src"
check "the dependency's patches wait" bash -c "[[ \$(git -C '$dependency' rev-parse xrio) == $dependency_pinned ]]"
check "export.sh refuses the unfinished import" refuses "is unfinished" "$tools/export.sh" "$src"
check "build.sh refuses it" refuses "is unfinished" build_gen
check "sync.sh refuses it" refuses "is unfinished" "$tools/sync.sh" "$src"
check "import.sh --continue refuses while git am is stopped" refuses "git am --continue there" \
  "$tools/import.sh" --continue "$src"
echo "Its replacement" >"$src/README.md"
git -C "$src" add README.md
check "git am --continue finishes src's patches" git -C "$src" am --continue
check "import.sh --continue applies the dependency's patches" "$tools/import.sh" --continue "$src"
check "the import finished" marker_absent
check "the dependency holds its patches" test "$(git -C "$dependency" rev-parse "xrio^{tree}")" = "$dependency_tree"
check "import.sh --continue refuses with no import to continue" refuses "no import" "$tools/import.sh" --continue "$src"
check "import.sh stops at the conflict again" refuses "import.sh --continue" "$tools/import.sh" "$src"
git -C "$src" am --abort
check "import.sh --continue refuses an import whose git am was cancelled" refuses "start the import again" \
  "$tools/import.sh" --continue "$src"
cp "$copy/patches/Cannot-apply.patch" "$work/cannot-apply.patch"
sed -i.bak '/^Cannot-apply.patch$/d' "$copy/patches/series" && rm "$copy/patches/series.bak" "$copy/patches/Cannot-apply.patch"
check "import.sh starts the import again" "$tools/import.sh" "$src"
check "the import finished" marker_absent
check "src holds its patch" test "$(git -C "$src" rev-parse "xrio^{tree}")" = "$src_tree"
check "the dependency holds its patches" test "$(git -C "$dependency" rev-parse "xrio^{tree}")" = "$dependency_tree"

echo "== An import stopped while it reset the branches"
# A lock git left behind stops the dependency's reset, after src's.
lock=$(git -C "$dependency" rev-parse --absolute-git-dir)/index.lock
: >"$lock"
check "import.sh stops when it cannot reset a branch" bash -c "! '$tools/import.sh' '$src'"
check "export.sh refuses the checkout it left" refuses "stopped while it reset the branches" "$tools/export.sh" "$src"
check "build.sh refuses it" refuses "stopped while it reset the branches" build_gen
check "import.sh --continue asks for the import again" refuses "start it again with import.sh" \
  "$tools/import.sh" --continue "$src"
rm "$lock"
check "import.sh starts the import again" "$tools/import.sh" "$src"
check "the import finished" marker_absent
check "the dependency holds its patches" test "$(git -C "$dependency" rev-parse "xrio^{tree}")" = "$dependency_tree"
# src's own reset fails, its branch still holding as many commits as its series
# has patches, from the import before: they are not this import's to continue.
src_lock=$(git -C "$src" rev-parse --absolute-git-dir)/index.lock
dependency_xrio=$(git -C "$dependency" rev-parse xrio)
: >"$src_lock"
check "import.sh stops when it cannot reset src" bash -c "! '$tools/import.sh' '$src'"
check "export.sh says to start it again" refuses "stopped while it reset the branches" "$tools/export.sh" "$src"
rm "$src_lock"
check "import.sh --continue refuses src's old commits" refuses "start it again with import.sh" \
  "$tools/import.sh" --continue "$src"
check "the dependency's branch is as it was" test "$(git -C "$dependency" rev-parse xrio)" = "$dependency_xrio"
check "import.sh starts it again" "$tools/import.sh" "$src"
check "the import finished" marker_absent

echo "== A git am of one's own"
git -C "$src" am --3way "$work/cannot-apply.patch" >/dev/null 2>&1
check "export.sh refuses it, naming no import to continue" bash -c "
  ! output=\$('$tools/export.sh' '$src' 2>&1) &&
  [[ \$output == *'git am --continue there,'* && \$output != *'import.sh --continue'* ]]"
git -C "$src" am --abort

echo "== The series check"
# series_says STATUS LINE: check-series.sh exits with STATUS, printing LINE
# alone; what it says of the difference is left in series.err.
series_says() {
  local status=0 output
  output=$("$tools/check-series.sh" "$src" 2>"$work/series.err") || status=$?
  [[ $status == "$1" && $output == "$2" ]] || { echo "status $status, output '$output'"; cat "$work/series.err"; return 1; }
}
cp -R "$copy/patches" "$work/series-patches"
src_xrio=$(git -C "$src" rev-parse xrio)
dependency_xrio=$(git -C "$dependency" rev-parse xrio)
check "check-series.sh reads the imported checkout as its series" series_says 0 same
commit_change "$src" "An unexported change" "A line no patch holds."
check "it names src for a commit its series does not hold" series_says 3 "patches src"
check "and says which branch and series differ" grep -qF \
  "the xrio branch of $src does not hold exactly the patches of $copy/patches" "$work/series.err"

# run-asan.sh holds the checkout to the series before it reads the build's
# records. Everything else it checks is in place, records of an ASan build of
# the checkout's commits among them, so that without that check it would
# start its container: a stand-in docker writes down that it was called.
asan_built() {
  local out=$src/out/xrio-asan binary
  rm -rf "$out"
  mkdir -p "$out"
  python3 "$tools/fixtures/licenses.py" "$out" both || return
  echo "An ASan browser." >"$out/chrome"
  echo "An ASan Persona fixture." >"$out/xrio_persona_validator_fixture"
  while read -r binary _ || [[ -n ${binary:-} ]]; do
    [[ -z $binary || $binary == \#* ]] || echo "A native test binary." >"$out/$binary"
  done <"$copy/unit_tests.txt"
  chmod +x "$out"/*
  bash -c 'set -e; source "$1/tools/common.sh"
    chrome_build_record "$2" "$3" asan >"$3/XRIO_CHROME_BUILD.txt"
    persona_validator_build_record "$2" "$3" asan >"$3/XRIO_PERSONA_VALIDATOR_BUILD.txt"
    browser_native_tests_record "$2" "$3" asan >"$3/XRIO_NATIVE_TESTS_BUILD.txt"' bash "$copy" "$src" "$out"
}
run_asan() {
  rm -f "$work/docker-calls"
  XRIO_LOCATION_DATABASE=$work/location.mmdb "$tools/run-asan.sh" "$src" "$work/asan-results"
}
docker_not_called() { [[ ! -s $work/docker-calls ]]; }
# The control: run-asan.sh reaches the stand-in, which fails it.
asan_reaches_docker() {
  if run_asan >"$work/asan.log" 2>&1; then return 1; fi
  [[ -s $work/docker-calls ]] || { cat "$work/asan.log"; return 1; }
}
if [[ $(uname -s) == Linux ]]; then
  # run-asan.sh takes the runners' limits from the repository's infra/.
  mkdir -p "$work/infra/ci-runner"
  cp "$browser_dir/../infra/ci-runner/limits.sh" "$work/infra/ci-runner/"
  echo "A location database." >"$work/location.mmdb"
  printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\necho "$*" >>%q\nexit 1\n' \
    "$work/docker-calls" >"$work/bin/docker"
  chmod +x "$work/bin/docker"
  asan_built || exit 1
  check "run-asan.sh refuses a build of commits the series does not hold" \
    refuses "the checkout does not hold exactly the patches of $copy/patches" run_asan
  check "before it starts anything" docker_not_called
fi

git -C "$src" reset -q --hard "$src_xrio"
check "check-series.sh reads it as its series again" series_says 0 same
if [[ $(uname -s) == Linux ]]; then
  asan_built || exit 1
  check "run-asan.sh goes on to its container for a build of the series" asan_reaches_docker
fi

git -C "$dependency" reset -q --hard xrio~1
check "it names a dependency whose branch lacks one of its series' patches" series_says 3 "patches third_party/dep"
git -C "$dependency" reset -q --hard "$dependency_xrio"
commit_change "$src" "An unexported change" "A line no patch holds."
git -C "$dependency" commit -q --allow-empty -m "A commit that changes no file" -m "$trailers"
commit_change "$dependency" "Another unexported change" "A line no patch of the dependency holds."
check "it names each repository that differs, src first" series_says 3 "patches src third_party/dep"
git -C "$src" reset -q --hard "$src_xrio"
git -C "$dependency" reset -q --hard "$dependency_xrio"
dependency_series=$copy/patches/third_party/dep/series
{ grep '^#' "$dependency_series"; grep -v '^#' "$dependency_series" | tail -n 1; grep -v '^#' "$dependency_series" | head -n 1; } \
  >"$work/reordered-series"
cp "$work/reordered-series" "$dependency_series"
check "it names a dependency whose series holds the patches in another order" series_says 3 "patches third_party/dep"
cp "$work/series-patches/third_party/dep/series" "$dependency_series"
git -C "$dependency" commit -q --allow-empty -m "A commit that changes no file" -m "$trailers"
check "a commit that changes no file has no patch to hold" series_says 0 same
git -C "$dependency" reset -q --hard "$dependency_xrio"

git -C "$other" commit -q --allow-empty -m "A commit on no branch" -m "$trailers"
check "it names a dependency off its pinned revision that no series patches" series_says 3 "patches third_party/other"
check "and says so" grep -qF "the dependency third_party/other is not at the revision $version pins" "$work/series.err"
git -C "$src" config diff.ignoreSubmodules all
check "it names a moved dependency even with diff.ignoreSubmodules=all" series_says 3 "patches third_party/other"
git -C "$src" config diff.ignoreSubmodules dirty
git -C "$other" switch -q --detach "$other_pinned"
mkdir -p "$copy/patches/third_party/other"
cp "$copy/patches/third_party/dep/A-change-to-the-dependency.patch" "$copy/patches/third_party/other/"
printf 'A-change-to-the-dependency.patch\n' >"$copy/patches/third_party/other/series"
check "it names a dependency the series patches that has no xrio branch" series_says 3 "patches third_party/other"
check "and says so" grep -qF "$other has no xrio branch" "$work/series.err"
rm -r "$copy/patches/third_party/other"

sed -i.bak 's/^MAJOR=.*/MAJOR=1/' "$src/chrome/VERSION" && rm "$src/chrome/VERSION.bak"
check "it names another Chromium version than the pinned one" series_says 3 "version 1.$minor.$build.$patch $version"
git -C "$src" checkout -q chrome/VERSION
echo "Missing.patch" >>"$dependency_series"
check "it fails, neither 0 nor 3, where a series names a patch that is not there" bash -c "
  '$tools/check-series.sh' '$src' >/dev/null 2>&1; status=\$?; (( status != 0 && status != 3 ))"
rm -r "$copy/patches"
cp -R "$work/series-patches" "$copy/patches"
check "the checkout and the series are as they were" series_says 0 same

# series_fails TEXT: check-series.sh exits with neither 0 nor 3, saying TEXT.
series_fails() {
  local status=0
  "$tools/check-series.sh" "$src" >/dev/null 2>"$work/series.err" || status=$?
  if (( status == 0 || status == 3 )) || ! grep -qF "$1" "$work/series.err"; then
    echo "status $status"
    cat "$work/series.err"
    return 1
  fi
}
# The check can read and apply this series. Fail Git only when it would write
# the applied patch to its scratch store.
mkdir "$work/unwritable-store"
cat >"$work/unwritable-store/git" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
if [[ -n ${GIT_OBJECT_DIRECTORY:-} && ${3:-} == apply ]]; then
  case " $* " in
    *" --check "*|*" --numstat "*) ;;
    *) echo 'error: unable to write a new object file' >&2; exit 128 ;;
  esac
fi
exec "$XRIO_TEST_REAL_GIT" "$@"
SH
chmod +x "$work/unwritable-store/git"
real_git=$(command -v git)
PATH="$work/unwritable-store:$PATH" XRIO_TEST_REAL_GIT="$real_git" \
  check "a write failure while replaying a valid patch is an error" series_fails "unable to write a new object file"
# A syntactically valid patch can apply without changing the tree. An entry
# like this could not have come from exporting a commit.
cat >"$copy/patches/An-unchanged-line.patch" <<'PATCH'
diff --git a/chrome/VERSION b/chrome/VERSION
--- a/chrome/VERSION
+++ b/chrome/VERSION
@@ -1,4 +1,4 @@
PATCH
line=$(head -n 1 "$src/chrome/VERSION")
printf '%s\n' "-$line" "+$line" >>"$copy/patches/An-unchanged-line.patch"
tail -n +2 "$src/chrome/VERSION" | sed 's/^/ /' >>"$copy/patches/An-unchanged-line.patch"
check "Git accepts the hunk that leaves the tree unchanged" \
  git -C "$src" apply --check "$copy/patches/An-unchanged-line.patch"
echo An-unchanged-line.patch >>"$copy/patches/series"
check "it refuses a valid hunk that leaves the tree unchanged" series_fails "An-unchanged-line.patch changes nothing"
cp "$work/series-patches/series" "$copy/patches/series"
rm "$copy/patches/An-unchanged-line.patch"
# A commit amended inside a line's spaces alone, as a string's "two words" to
# "twowords", builds another browser, though git patch-id --stable reads the
# two as one patch.
git -C "$dependency" reset -q --hard xrio~1
commit_change "$dependency" "Another change to it" "A line of its  second patch."
check "it names a dependency whose commit differs from its patch in spaces alone" \
  series_says 3 "patches third_party/dep"
git -C "$dependency" reset -q --hard "$dependency_xrio"
# A series entry cut short to its message changes nothing, as git patch-id
# reads it: no patch, rather than one the comparison leaves out.
dependency_patch=$copy/patches/third_party/dep/A-change-to-the-dependency.patch
sed '/^---$/,$d' "$work/series-patches/third_party/dep/A-change-to-the-dependency.patch" >"$dependency_patch"
check "it fails where a series entry changes nothing" series_fails "changes nothing"
# The same entry as a plain format-patch writes it, with a signature and
# short blob ids, still holds the same change.
git -C "$dependency" format-patch --stdout -1 "$dependency_xrio~1" >"$dependency_patch"
check "a series entry with format-patch's signature reads as the same patch" series_says 0 same
cp "$work/series-patches/third_party/dep/A-change-to-the-dependency.patch" "$dependency_patch"
# A merge that takes back a patch's change, from a side branch of the
# release with a commit that changes nothing: no patch holds what it builds.
git -C "$src" switch -q -c side "refs/tags/$version"
git -C "$src" commit -q --allow-empty -m "A side commit" -m "$trailers"
git -C "$src" switch -q xrio
git -C "$src" merge -q --no-ff --no-commit side
git -C "$src" checkout -q side -- .
git -C "$src" rm -q --cached README.md
rm "$src/README.md"
git -C "$src" commit -q -m "A merge that takes back src's patch" -m "$trailers"
check "it names src for a branch with a merge that takes a patch back" series_says 3 "patches src"
check "and says so" grep -qF "the xrio branch of $src does not hold exactly the patches of $copy/patches" "$work/series.err"
git -C "$src" reset -q --hard "$src_xrio"
git -C "$src" branch -q -D side
# The dependency's patches on a revision before the one the release pins,
# which holds other files under the same patches.
git -C "$dependency" switch -q -c xrio-earlier "$dependency_pinned~1"
git -C "$dependency" cherry-pick "$dependency_pinned..$dependency_xrio" >/dev/null
git -C "$dependency" branch -q -f xrio xrio-earlier
check "it names a dependency whose branch starts from another revision" series_says 3 "patches third_party/dep"
git -C "$dependency" reset -q --hard "$dependency_pinned"
git -C "$dependency" commit -q --amend -m "The release's files on a different commit"
git -C "$dependency" cherry-pick "$dependency_pinned..$dependency_xrio" >/dev/null
git -C "$dependency" branch -q -f xrio xrio-earlier
check "the branch on a different base has the expected tree" \
  test "$(git -C "$dependency" rev-parse 'xrio^{tree}')" = "$(git -C "$dependency" rev-parse "$dependency_xrio^{tree}")"
check "it refuses the identical tree on a branch missing the pin" series_says 3 "patches third_party/dep"
git -C "$dependency" branch -q -f xrio "$dependency_xrio"
git -C "$dependency" switch -q xrio
git -C "$dependency" branch -q -D xrio-earlier
check "the branches hold the series again" series_says 0 same
# The same change at another of two places that read alike, each with the
# same three lines around it, so that the two patches differ only in where
# their hunk is: a patch's place is part of what it changes.
block='One line around.\nTwo lines around.\nThree lines around.\nThe line to change.\nFour lines around.\nFive lines around.\nSix lines around.\n'
printf "The first block.\n$block%s\n%s\n%s\n%s\n$block" "Between one." "Between two." "Between three." "Between four." \
  >"$src/twice.txt"
git -C "$src" add twice.txt
git -C "$src" commit -q -m "A file with a repeated block" -m "$trailers"
sed -i.bak '16s/The line to change/The line changed/' "$src/twice.txt" && rm "$src/twice.txt.bak"
git -C "$src" add twice.txt
git -C "$src" commit -q -m "A change to the second block" -m "$trailers"
check "export.sh writes the change to the second block" "$tools/export.sh" "$src"
check "the series holds it" series_says 0 same
second_xrio=$(git -C "$src" rev-parse xrio)
git -C "$src" reset -q --hard HEAD~1
sed -i.bak '5s/The line to change/The line changed/' "$src/twice.txt" && rm "$src/twice.txt.bak"
git -C "$src" add twice.txt
git -C "$src" commit -q -m "A change to the second block" -m "$trailers"
check "it names src for the same change in the first block" series_says 3 "patches src"
# A series entry whose hunk counts no longer fit its lines is damaged, and
# gives no tree: git apply refuses it.
git -C "$src" reset -q --hard "$second_xrio"
second=$(grep -l 'The line changed' "$copy"/patches/*.patch)
sed -i.bak 's/^@@ -13,7 +13,7 @@/@@ -13,7 +13,8 @@/' "$second" && rm "$second.bak"
check "the damaged count is in the entry" grep -q '^@@ -13,7 +13,8 @@' "$second"
check "it names src where a series entry's hunk counts are damaged" series_says 3 "patches src"
check "and says it does not apply" grep -qF "does not apply" "$work/series.err"
git -C "$src" reset -q --hard "$src_xrio"
rm -r "$copy/patches"
cp -R "$work/series-patches" "$copy/patches"
check "the branches hold the series again" series_says 0 same
# Without the release tag, the base cannot be read: that is no difference.
release=$(git -C "$src" rev-parse "refs/tags/$version")
git -C "$src" tag -d "$version" >/dev/null
check "it fails, neither 0 nor 3, without the release tag" series_fails "the xrio branch of src cannot be compared"
git -C "$src" tag "$version" "$release"
# A binary file, which export.sh writes with its whole blob ids and import.sh
# applies: the series still holds the branch it was exported from.
printf 'A binary file\000\001\002\n' >"$src/fixture.bin"
git -C "$src" add fixture.bin
git -C "$src" commit -q -m "A binary file" -m "A change made by browser/tools/test-dependency-patches.sh." -m "$trailers"
check "export.sh writes the binary change" "$tools/export.sh" "$src"
check "check-series.sh reads the branch as its series" series_says 0 same
check "import.sh applies it again" "$tools/import.sh" "$src"
check "check-series.sh reads the imported branch as its series" series_says 0 same
git -C "$src" reset -q --hard "$src_xrio"
rm -r "$copy/patches"
cp -R "$work/series-patches" "$copy/patches"
check "the checkout and the series are as they were again" series_says 0 same
# The second patch was made before the first edit to the file. That edit
# changes the second patch's context, so both edits need a three-way merge.
printf '%s\n' One Two Three Four Five Six Seven >"$src/separate-edits.txt"
git -C "$src" add separate-edits.txt
git -C "$src" commit -q -m "The file to edit" -m "$trailers"
git -C "$src" switch -q -c second-edit
sed -i.bak '4s/Four/Four edited/' "$src/separate-edits.txt" && rm "$src/separate-edits.txt.bak"
git -C "$src" add separate-edits.txt
git -C "$src" commit -q -m "The second edit" -m "$trailers"
git -C "$src" format-patch --stdout -1 >"$work/The-second-edit.patch"
git -C "$src" switch -q xrio
sed -i.bak '2s/Two/Two edited/' "$src/separate-edits.txt" && rm "$src/separate-edits.txt.bak"
git -C "$src" add separate-edits.txt
git -C "$src" commit -q -m "The first edit" -m "$trailers"
check "export.sh writes the first edit" "$tools/export.sh" "$src"
check "the second edit does not apply directly" refuses "patch does not apply" \
  git -C "$src" apply --check "$work/The-second-edit.patch"
cp "$work/The-second-edit.patch" "$copy/patches/"
echo The-second-edit.patch >>"$copy/patches/series"
check "import.sh can apply both edits" "$tools/import.sh" "$src"
check "the first edit is in the imported tree" grep -Fxq 'Two edited' "$src/separate-edits.txt"
check "the second edit is in the imported tree" grep -Fxq 'Four edited' "$src/separate-edits.txt"
check "it matches the series that imports by three-way merge" series_says 0 same
git -C "$src" reset -q --hard "$src_xrio"
rm -r "$copy/patches"
cp -R "$work/series-patches" "$copy/patches"
# Personal git settings change how a diff is shown, never what a commit
# holds: with them, the branches still read as their series.
printf '[diff]\n\tnoprefix = true\n\tmnemonicPrefix = true\n\talgorithm = histogram\n' >"$work/personal.gitconfig"
check "personal git settings leave the comparison as it was" \
  env GIT_CONFIG_GLOBAL="$work/personal.gitconfig" "$tools/check-series.sh" "$src"

echo "== sync.sh"
dependency_xrio=$(git -C "$dependency" rev-parse xrio)
check "sync.sh detaches src and the patched dependency, and turns off the Windows toolchain hook, before gclient" "$tools/sync.sh" "$src"
check "the dependency's xrio branch is as it was" test "$(git -C "$dependency" rev-parse xrio)" = "$dependency_xrio"
check "build.sh then refuses the unpatched checkout" refuses "is not on the xrio branch" build_gen
check "the dependency is at its pinned revision" detached_at "$dependency" "$dependency_pinned"
check "import.sh puts both branches back" bash -c "'$tools/import.sh' '$src' && [[ \$(git -C '$dependency' branch --show-current) == xrio ]]"

echo
echo "$passed passed, $failed failed"
(( failed == 0 ))
