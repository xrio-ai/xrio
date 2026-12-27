#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises real Git, hashing, packing and cached staging with external ELF
# fixtures, a stand-in for Chromium's Linux installer module and one for gn,
# which names the files the build made. This tests provenance rejection and
# what is staged, that a stage is its build's archive unpacked, not browser
# operation. A stand-in test binary binds the wildcard address, which the
# native tests' listener watch stops, so it runs only in a Docker container,
# as CI's runners are: never on a machine's own network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
# shellcheck source=infra/ci-runner/isolated-container.sh
source "$here/isolated-container.sh"
require_isolated_container "The staging tests"
work=$(mktemp -d)
# The checks below leave folders read-only, as a stage's may be.
trap 'find "$work" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf "$work"' EXIT
# Where staging keeps the listener watch's records.
export TMPDIR=$work/tmp
mkdir "$TMPDIR"
mkdir -p "$work/repo" "$work/chromium/src/chrome"
cp -R "$repo/browser" "$work/repo/browser"
# What packing reads beside browser/: the inputs' hash and the Persona library.
mkdir -p "$work/repo/infra/ci-runner" "$work/repo/packages/engine"
cp "$repo/infra/ci-runner/browser-inputs.sh" "$work/repo/infra/ci-runner/"
cp -R "$repo/packages/engine/personas" "$work/repo/packages/engine/personas"
# The fixture checkout pins one dependency of its own, below, and none of
# those the repository patches.
find "$work/repo/browser/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
# A native test list without entries, until the native test checks below.
printf '# Fixture list: no entries\n' >"$work/repo/browser/unit_tests.txt"
# Nor does it hold the upstream files the repository's list names, until the
# check of that list below.
printf '# Fixture list: no entries\n' >"$work/repo/browser/followed_upstream.txt"
# One font, in place of the real list's, which the fixture build installs,
# on a last line without its newline, which still counts.
printf 'External font fixture\n' >"$work/Fixture.ttf"
# A Linux font set's file, at its path below the set's directory.
printf 'Font set fixture\n' >"$work/Nested.ttf"
printf 'set-1/usr/share/fonts/Nested.ttf %s https://example.invalid/Nested.ttf\nFixture.ttf %s https://example.invalid/Fixture.ttf' \
  "$(sha256sum <"$work/Nested.ttf" | cut -d' ' -f1)" "$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1)" \
  >"$work/repo/browser/fonts/sources.txt"
fixture_src=$work/chromium/src
fixture_out=$fixture_src/out/xrio-release
touch "$work/chromium/.gclient"
version=$(cat "$repo/browser/chromium_version.txt")
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' "$major" "$minor" "$build" "$patch" >"$fixture_src/chrome/VERSION"
installer=chrome/installer/linux/common/installer.py
mkdir -p "$fixture_src/${installer%/*}"
cp "$repo/browser/tools/fixtures/installer.py" "$fixture_src/$installer"
# The release variant is optimized with profiles, which stand-ins for
# Chromium's scripts fetch (browser/tools/fixtures/profiles.py).
python3 "$repo/browser/tools/fixtures/profiles.py" "$fixture_src" "$work/repo/browser"
git -C "$fixture_src" init -q --initial-branch=xrio
git -C "$fixture_src" add chrome/VERSION "$installer" .gitignore chrome/build tools v8
# commit [REPOSITORY] MESSAGE commits in src, or in the repository given.
commit() {
  local repo=$fixture_src
  if (( $# == 2 )); then repo=$1; shift; fi
  GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=${XRIO_FIXTURE_COMMIT_DATE:-2026-01-01T00:00:00Z} \
    git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m "$1"
}
# A dependency the release pins, as Chromium's are: a repository of its own,
# detached at the revision src's tree records for it. Two dependencies of its
# own are nested in it: one it records, as ANGLE and Dawn record theirs, with
# an untracked file, which is no change; and one its .gitignore leaves out,
# which no gitlink leads to. gclient sets diff.ignoreSubmodules to dirty in
# each repository.
fixture_dependency=$fixture_src/third_party/fixture
fixture_nested=$fixture_dependency/third_party/nested
fixture_ignored=$fixture_dependency/third_party/ignored
for nested in "$fixture_nested" "$fixture_ignored"; do
  git init -q "$nested"
  printf 'Nested dependency fixture\n' >"$nested/README.md"
  git -C "$nested" add README.md
  commit "$nested" "Nested dependency fixture base"
  git -C "$nested" switch -q --detach
done
printf 'Untracked fixture\n' >"$fixture_nested/untracked.txt"
git init -q "$fixture_dependency"
git -C "$fixture_dependency" config diff.ignoreSubmodules dirty
printf 'Dependency fixture\n' >"$fixture_dependency/README.md"
printf '/third_party/ignored/\n' >"$fixture_dependency/.gitignore"
git -C "$fixture_dependency" add README.md .gitignore third_party/nested 2>/dev/null
commit "$fixture_dependency" "Dependency fixture base"
git -C "$fixture_dependency" switch -q --detach
git -C "$fixture_src" config diff.ignoreSubmodules dirty
git -C "$fixture_src" add third_party/fixture 2>/dev/null
commit "Fixture base"
git -C "$fixture_src" tag "$version"
printf 'External staging fixture\n' >"$fixture_src/fixture.txt"
git -C "$fixture_src" add fixture.txt
commit "Fixture patch"
git -C "$fixture_src" format-patch --stdout -1 >"$work/repo/browser/patches/fixture.patch"
printf 'fixture.patch\n' >"$work/repo/browser/patches/series"
cp -R "$work/repo/browser/xrio" "$fixture_src/xrio"
mkdir -p "$fixture_out/locales"
for file in chrome_crashpad_handler xrio_persona_validator_fixture; do
  cp /bin/true "$fixture_out/$file"
done
# chrome and libffmpeg.so with a symbol table, which packing strips.
for file in chrome libffmpeg.so; do
  objcopy --add-symbol xrio_fixture=.text:0 "$(readlink -f /bin/true)" "$fixture_out/$file"
done
# What gn names as chrome's runtime dependencies: the files the build made,
# and the source tree's, which are none of them.
printf '%s\n' ./chrome ./chrome_crashpad_handler ./libffmpeg.so resources.pak icudtl.dat locales/en-US.pak \
  ../../chrome/VERSION >"$work/runtime_deps.txt"
mkdir "$work/gn"
cat >"$work/gn/gn" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
[[ $* == "desc out/xrio-release //chrome:chrome runtime_deps" ]] || { echo "unexpected: gn $*" >&2; exit 1; }
cat "$XRIO_FIXTURE_RUNTIME_DEPS"
SH
chmod +x "$work/gn/gn"
export PATH="$work/gn:$PATH" XRIO_FIXTURE_RUNTIME_DEPS=$work/runtime_deps.txt
for file in resources.pak icudtl.dat chrome_100_percent.pak chrome_200_percent.pak snapshot_blob.bin locales/en-US.pak; do
  printf 'External asset fixture\n' >"$fixture_out/$file"
done
install_fixture_fonts() {
  mkdir -p "$fixture_out/xrio_fonts/set-1/usr/share/fonts"
  cp "$work/Fixture.ttf" "$fixture_out/xrio_fonts/Fixture.ttf"
  cp "$work/Nested.ttf" "$fixture_out/xrio_fonts/set-1/usr/share/fonts/Nested.ttf"
}
install_fixture_fonts
stage() { bash "$here/stage-browser.sh" "$work/repo" "$fixture_out" "$work/ci"; }
# Another staging's unfinished copy of the font, under the name every staging
# once wrote, a directory so that nothing can write over it: each staging
# must write a copy of its own.
mkdir -p "$work/ci/fonts/$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1).part"
chrome_record() (
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  chrome_build_record "$fixture_src" "$fixture_out" "${1:-release}"
)
persona_record() (
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  persona_validator_build_record "$fixture_src" "$fixture_out" "$1"
)
reject() {
  if stage >"$work/rejection.log" 2>&1; then
    echo "Unexpected staging success: $1" >&2
    exit 1
  fi
  grep -qF "$2" "$work/rejection.log" || { cat "$work/rejection.log" >&2; exit 1; }
}
# What build.sh leaves once it has built chrome: the settings gn read, then
# chrome's record.
fixture_built() {
  printf 'is_debug = false\n' >"$fixture_out/args.gn"
  printf 'rule gn\n' >"$fixture_out/build.ninja"
  touch -d 2026-01-01T00:00:00Z "$fixture_out/args.gn" "$fixture_out/build.ninja"
  chrome_record >"$fixture_out/XRIO_CHROME_BUILD.txt"
}
python3 "$repo/browser/tools/fixtures/licenses.py" "$fixture_out" both
python3 "$repo/browser/tools/fixtures/licenses.py" "$work/repo/browser/required-credits.json" checksums
fixture_built
# An uncommitted change to the checkout's installer module, which listing
# runs: the checkout is refused before anything of it runs.
cp "$fixture_src/$installer" "$work/installer.py"
cat >>"$fixture_src/$installer" <<'PY'
import os
import pathlib
pathlib.Path(os.environ["XRIO_FIXTURE_INSTALLER_RAN"]).write_text("ran")
PY
XRIO_FIXTURE_INSTALLER_RAN=$work/installer-ran reject "a checkout whose installer module was changed" "has uncommitted changes"
[[ ! -e $work/installer-ran ]] || { echo "Staging ran the installer module of a checkout it refuses" >&2; exit 1; }
# The same change committed on the xrio branch, as one not yet exported to
# the patch series: refused, before anything of the checkout runs, too.
git -C "$fixture_src" add "$installer"
commit "An installer change no patch holds"
XRIO_FIXTURE_INSTALLER_RAN=$work/installer-ran reject "a committed installer change no patch holds" \
  "does not hold exactly the patches of"
[[ ! -e $work/installer-ran ]] || { echo "Staging ran the installer module of a branch it refuses" >&2; exit 1; }
git -C "$fixture_src" reset -q --hard HEAD~1
cmp -s "$work/installer.py" "$fixture_src/$installer" || { echo "The fixture's installer module was not restored" >&2; exit 1; }
# Patches to the dependency: staged only from its xrio branch holding exactly
# them, built after its last commit; and no other dependency off its revision.
dependency_base=$(git -C "$fixture_dependency" rev-parse HEAD)
dependency_patches=$work/repo/browser/patches/third_party/fixture
# fixture_dependency_patch [MESSAGE] puts the dependency's xrio branch at its
# base with one commit, of the series' patch or, given a message, another.
fixture_dependency_patch() {
  git -C "$fixture_dependency" reset -q --hard "$dependency_base"
  printf '%s\n' "${1:-Dependency patch fixture}" >>"$fixture_dependency/README.md"
  git -C "$fixture_dependency" add README.md
  commit "$fixture_dependency" "${1:-Dependency patch fixture}"
}
git -C "$fixture_dependency" switch -q -c xrio
fixture_dependency_patch
mkdir -p "$dependency_patches"
git -C "$fixture_dependency" format-patch --stdout -1 >"$dependency_patches/fixture.patch"
printf 'fixture.patch\n' >"$dependency_patches/series"
git -C "$fixture_dependency" switch -q --detach "$dependency_base"
reject "a patched dependency off its xrio branch" "third_party/fixture is not on its xrio branch"
git -C "$fixture_dependency" switch -q xrio
fixture_dependency_patch "Another dependency patch"
reject "a dependency branch without the series' patches" "does not hold exactly the patches of $dependency_patches"
fixture_dependency_patch
reject "a patched dependency chrome's build record does not name" "XRIO_CHROME_BUILD.txt is missing or names other"
chrome_record >"$fixture_out/XRIO_CHROME_BUILD.txt"
# The patch committed again, after chrome was built, as a dependency that
# builds into a library chrome loads leaves it: only the record shows that the
# build is stale, and a build that writes it again passes the dependency
# checks.
XRIO_FIXTURE_COMMIT_DATE=2099-01-01T00:00:00Z fixture_dependency_patch
reject "a dependency commit after chrome's build record" "XRIO_CHROME_BUILD.txt is missing or names other"
chrome_record >"$fixture_out/XRIO_CHROME_BUILD.txt"
# Past the dependency's checks, though its last commit is newer than chrome,
# staging stops at the first record.
reject "a patched dependency's checks passed" "native Persona build record is missing or stale"
rm -r "$work/repo/browser/patches/third_party"
reject "a dependency on an xrio branch the series does not patch" "the dependency third_party/fixture of $fixture_src is not at the revision"
git -C "$fixture_dependency" switch -q --detach "$dependency_base"
git -C "$fixture_dependency" branch -q -D xrio
# An edit left uncommitted in a dependency no series patches, or in one
# nested in it, would be built though no patch holds it.
echo "An uncommitted line" >>"$fixture_dependency/README.md"
reject "an unpatched dependency with uncommitted changes" \
  "the dependency third_party/fixture of $fixture_src, or one nested in it, has uncommitted changes"
git -C "$fixture_dependency" checkout -q README.md
echo "An uncommitted line" >>"$fixture_nested/README.md"
reject "a nested dependency with uncommitted changes" \
  "the dependency third_party/fixture of $fixture_src, or one nested in it, has uncommitted changes"
git -C "$fixture_nested" checkout -q README.md
echo "An uncommitted line" >>"$fixture_ignored/README.md"
reject "an ignored repository no gitlink leads to with uncommitted changes" "$fixture_ignored has uncommitted changes"
git -C "$fixture_ignored" checkout -q README.md
# A followed upstream file whose blob the release does not hold: as a new
# Chromium version leaves one until someone reads what follows it. Such a
# version can change the installer module too, held here by a patch the
# series names: refused for the upstream file, before the module runs.
printf '. chrome/VERSION %040d xrio/fixture.cc\n' 0 >"$work/repo/browser/followed_upstream.txt"
cat >>"$fixture_src/$installer" <<'PY'
import os
import pathlib
pathlib.Path(os.environ["XRIO_FIXTURE_INSTALLER_RAN"]).write_text("ran")
PY
git -C "$fixture_src" add "$installer"
commit "An installer change of a new version"
git -C "$fixture_src" format-patch --stdout -1 >"$work/repo/browser/patches/installer.patch"
printf 'fixture.patch\ninstaller.patch\n' >"$work/repo/browser/patches/series"
XRIO_FIXTURE_INSTALLER_RAN=$work/installer-ran reject "a followed upstream file that changed" \
  "browser/followed_upstream.txt differs from"
[[ ! -e $work/installer-ran ]] || { echo "Staging ran the installer module before the check of followed upstream files" >&2; exit 1; }
git -C "$fixture_src" reset -q --hard HEAD~1
rm "$work/repo/browser/patches/installer.patch"
printf 'fixture.patch\n' >"$work/repo/browser/patches/series"
cmp -s "$work/installer.py" "$fixture_src/$installer" || { echo "The fixture's installer module was not restored" >&2; exit 1; }
printf '. chrome/VERSION %s xrio/fixture.cc\n' "$(git -C "$fixture_src" rev-parse "$(cat "$repo/browser/chromium_version.txt"):chrome/VERSION")" >"$work/repo/browser/followed_upstream.txt"
reject "a followed upstream file's check passed" "native Persona build record is missing or stale"
printf '# Fixture list: no entries\n' >"$work/repo/browser/followed_upstream.txt"
# Fonts that differ from the list, are missing or are not listed.
printf 'Changed\n' >>"$fixture_out/xrio_fonts/Fixture.ttf"
reject "a changed font" "xrio_fonts/Fixture.ttf is missing or differs"
cp "$work/Fixture.ttf" "$fixture_out/xrio_fonts/Fixture.ttf"
touch "$fixture_out/xrio_fonts/Unlisted.ttf"
reject "an unlisted font" "holds files browser/fonts/sources.txt does not list"
rm "$fixture_out/xrio_fonts/Unlisted.ttf"
mkdir "$fixture_out/xrio_fonts/set-2"
reject "an empty font directory" "holds files browser/fonts/sources.txt does not list"
rm -r "$fixture_out/xrio_fonts"
reject "missing fonts" "has no xrio_fonts"
install_fixture_fonts
reject "missing native Persona provenance" "native Persona build record is missing or stale"
# A completed external build supplies this boundary record. Actual GN builds
# separately verify build.sh writes it only after the target completes.
persona_record release >"$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
cp "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$work/persona-release-record.txt"
inputs=$(bash "$here/browser-inputs.sh" "$work/repo")
mkdir -p "$work/ci/builds/$inputs"
# A stage of these inputs made before staging unpacked the build's archive,
# its files copied and stripped by staging itself: refused, to be removed and
# staged again; one unpacked from the archive counts.
printf 'External cached-build fixture\n' >"$work/ci/builds/$inputs/STAGED.txt"
reject "a cached stage not unpacked from its archive" "was not unpacked from its archive: when no job uses it, remove it with $here/remove-stage.sh $work/ci/builds/$inputs"
printf 'External cached-build fixture\nunpacked from its archive, build 0123456789abcdef\n' >"$work/ci/builds/$inputs/STAGED.txt"
stage >"$work/cached.log"
grep -qF "staged already" "$work/cached.log"
rm "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
reject "missing native provenance before cached return" "native Persona build record is missing or stale"
cp "$work/persona-release-record.txt" "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
cp /bin/false "$fixture_out/xrio_persona_validator_fixture"
reject "changed native Persona binary before cached return" "native Persona build record is missing or stale"
cp /bin/true "$fixture_out/xrio_persona_validator_fixture"
cp "$work/repo/browser/xrio/common/persona.cc" "$work/original-persona.cc"
printf '\n// Changed native Persona input.\n' >>"$work/repo/browser/xrio/common/persona.cc"
cp "$work/repo/browser/xrio/common/persona.cc" "$fixture_src/xrio/common/persona.cc"
reject "changed native Persona source" "native Persona build record is missing or stale"
cp "$work/original-persona.cc" "$work/repo/browser/xrio/common/persona.cc"
cp "$work/original-persona.cc" "$fixture_src/xrio/common/persona.cc"
persona_record dcheck >"$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
reject "DCHECK native record for release" "native Persona build record is missing or stale"
cp "$work/persona-release-record.txt" "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
rm "$fixture_out/xrio_persona_validator_fixture"
reject "missing native binary before cached return" "no executable xrio_persona_validator_fixture"
cp /bin/true "$fixture_out/xrio_persona_validator_fixture"
# External copy/compiler fixtures deterministically change repository source
# after copying. They exercise build-record timing, not GN or C++ correctness.
mkdir "$work/tools"
cat >"$work/tools/rsync" <<'PY'
#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
import os
from pathlib import Path
import shutil
import sys
shutil.copytree(sys.argv[-2], sys.argv[-1], dirs_exist_ok=True)
with Path(os.environ['XRIO_FIXTURE_SOURCE']).open('a') as source:
    source.write('\n// Concurrent source-only fixture change.\n')
PY
printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\nexit 0\n' >"$work/tools/autoninja"
# A stand-in gn, whose gen writes what the generated build reads of the
# profiles (fixtures/profiles.py).
python3 "$repo/browser/tools/fixtures/profiles.py" gn "$work/tools"
chmod +x "$work/tools/rsync" "$work/tools/gn" "$work/tools/autoninja"
(
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  directory_checksums "$fixture_src/xrio" >"$(xrio_copy_record "$fixture_src")"
)
rm "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
if XRIO_FIXTURE_SOURCE="$work/repo/browser/xrio/common/persona.cc" PATH="$work/tools:$PATH" \
  bash "$work/repo/browser/tools/build.sh" "$fixture_src" release \
    xrio/common:xrio_persona_validator_fixture >"$work/native-build-race.log" 2>&1; then
  echo "A concurrent source-only change acquired a completed native Persona record" >&2
  exit 1
fi
grep -qF "browser inputs changed during the build" "$work/native-build-race.log"
[[ ! -e $fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt ]]
# That build wrote the settings again and removed chrome's record.
fixture_built

# A DCHECK build, staged whole, with native tests from a stand-in launcher.
# It writes summary statuses with empty snippets and an independent full log.
# XRIO_FIXTURE_TESTS selects pass, fail, skip, all-skipped, missing-result,
# none or listen. missing-result omits one successful test's result from the
# log; listen holds a socket on the wildcard address, from a child that has
# left its parent. With XRIO_FIXTURE_LOOPBACK, it holds one on loopback for
# 2 s first.
cp "$work/original-persona.cc" "$work/repo/browser/xrio/common/persona.cc"
cp "$work/original-persona.cc" "$fixture_src/xrio/common/persona.cc"
cp /bin/true "$fixture_out/xrio_persona_validator_fixture"
cat >"$fixture_out/content_unittests" <<'SH'
#!/usr/bin/env bash
for argument in "$@"; do
  case $argument in
    --test-launcher-summary-output=*) summary=${argument#*=} ;;
    --gtest_filter=*) filter=${argument#*=} ;;
  esac
done
# The whole filter in one shard, whatever sharding the environment asks for.
[[ " $* " == *" --test-launcher-total-shards=1 "* && " $* " == *" --test-launcher-shard-index=0 "* ]] || exit 4
[[ " $* " == *" --test-launcher-jobs=1 "* && " $* " != *" --test-launcher-bot-mode "* ]] || exit 4
[[ -z ${CHROMIUM_TEST_LAUNCHER_BOT_MODE+x} ]] || exit 4
[[ -z ${GTEST_TOTAL_SHARDS:-} && -z ${GTEST_SHARD_INDEX:-} ]] || exit 4
# A build that finishes while the tests run, rewriting the file it names.
[[ -z ${XRIO_FIXTURE_REBUILD:-} ]] || printf '# Rebuilt\n' >>"$XRIO_FIXTURE_REBUILD"
# A binary that passes without writing its summary, for the filter Silent.*.
[[ $filter != Silent.* ]] || exit 0
[[ $filter == Fixture.* ]] || exit 3
if [[ -n ${XRIO_FIXTURE_LOOPBACK:-} ]]; then
  python3 -c 'import socket, time; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("127.0.0.1", 0)); time.sleep(2)'
fi
# The same summary accompanies passing, skipped and missing log results.
runs='{"Fixture.One": [{"status": "SUCCESS", "output_snippet": ""}], "Fixture.Two": [{"status": "SUCCESS", "output_snippet": ""}]}'
case ${XRIO_FIXTURE_TESTS:-pass} in
  pass)
    output=$'[       OK ] Fixture.One (0 ms)\n[       OK ] Fixture.Two (0 ms)\n'
    ;;
  skip)
    output=$'[       OK ] Fixture.One (0 ms)\n[ RUN      ] Fixture.Two\nfixture.cc:10: Skipped\n[  SKIPPED ] Fixture.Two (0 ms)\n'
    ;;
  fail)
    runs='{"Fixture.One": [{"status": "SUCCESS", "output_snippet": ""}], "Fixture.Two": [{"status": "FAILURE", "output_snippet": ""}]}'
    output=$'[       OK ] Fixture.One (0 ms)\n[  FAILED  ] Fixture.Two (0 ms)\n'
    ;;
  all-skipped)
    runs='{"Fixture.Two": [{"status": "SUCCESS", "output_snippet": ""}]}'
    output=$'[  SKIPPED ] Fixture.Two (0 ms)\n'
    ;;
  missing-result)
    output=$'[       OK ] Fixture.One (0 ms)\n'
    ;;
  none)
    runs='{}'
    output=''
    ;;
  listen)
    (python3 -c 'import socket, time; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("0.0.0.0", 0)); time.sleep(60)' &)
    sleep 60
    ;;
esac
printf '{"per_iteration_data": [%s]}\n' "$runs" >"$summary"
# The real launcher leaves summary snippets empty in this mode; outcomes and
# setup/teardown output are in its unredirected log, independent of the summary.
printf 'fixture setup output\n%sfixture teardown output\n' "$output"
[[ ${XRIO_FIXTURE_TESTS:-pass} != fail ]]
SH
chmod +x "$fixture_out/content_unittests"
fixture_list=$'# Fixture list\ncontent_unittests Fixture.*\n'
# The native test binaries' record, as build.sh writes it for the variant $1
# once it has built them.
native_record() (
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  echo "inputs $(bash "$here/browser-inputs.sh" "$work/repo" "$1")"
  echo "variant $1"
  source_revisions "$fixture_src"
  echo "content_unittests $(sha256sum <"$fixture_out/content_unittests" | cut -d' ' -f1)"
)
# Writes the native test list, and the records build.sh would write for the
# variant record_variant with that list, which may be among the browser
# inputs: chrome's last, once the build has ended, as packing holds it.
record_variant=release
use_list() {
  printf '%s' "$1" >"$work/repo/browser/unit_tests.txt"
  persona_record "$record_variant" >"$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
  native_record "$record_variant" >"$fixture_out/XRIO_NATIVE_TESTS_BUILD.txt"
  chrome_record "$record_variant" >"$fixture_out/XRIO_CHROME_BUILD.txt"
}
use_list "$fixture_list"
# Stand-ins for commands staging runs, which the checks below put first on
# PATH.
mkdir -p "$work/stand-ins"
stage_dcheck() {
  PATH="$work/stand-ins:$PATH" bash "$here/stage-browser.sh" --variant dcheck "$work/repo" "$fixture_out" "$work/ci"
}
reject_dcheck() {
  if stage_dcheck >"$work/rejection.log" 2>&1; then
    echo "Unexpected DCHECK staging success: $1" >&2
    exit 1
  fi
  grep -qF "$2" "$work/rejection.log" || { cat "$work/rejection.log" >&2; exit 1; }
}
dcheck_inputs=$(bash "$here/browser-inputs.sh" "$work/repo" dcheck)
[[ $dcheck_inputs != "$inputs" ]] || { echo "DCHECK and release builds share inputs" >&2; exit 1; }
if bash "$here/stage-browser.sh" --variant asan "$work/repo" "$fixture_out" "$work/ci" >"$work/rejection.log" 2>&1; then
  echo "Unexpected ASan staging success" >&2
  exit 1
fi
grep -qF "CI stages release and dcheck builds, not 'asan'" "$work/rejection.log" || { cat "$work/rejection.log" >&2; exit 1; }
reject_dcheck "release native record for DCHECK" "native Persona build record is missing or stale"
record_variant=dcheck
use_list "$fixture_list"
rm "$fixture_out/XRIO_NATIVE_TESTS_BUILD.txt"
reject_dcheck "a missing native test build record" "native test build record is missing or stale"
use_list "$fixture_list"
cp "$fixture_out/content_unittests" "$work/content_unittests.built"
printf '# Changed since its record\n' >>"$fixture_out/content_unittests"
reject_dcheck "a native test binary changed since its record" "native test build record is missing or stale"
cp "$work/content_unittests.built" "$fixture_out/content_unittests"
XRIO_FIXTURE_TESTS=fail reject_dcheck "a failing native test" "did not pass"
XRIO_FIXTURE_TESTS=all-skipped reject_dcheck "an entirely skipped filter" "ran no passing test"
XRIO_FIXTURE_TESTS=missing-result reject_dcheck "a summary success without its log result" \
  "native log has no unambiguous result for Fixture.Two"
XRIO_FIXTURE_TESTS=skip XRIO_FIXTURE_LOOPBACK=1 PATH="$work/stand-ins:$PATH" bash "$here/stage-browser.sh" --variant dcheck \
  "$work/repo" "$fixture_out" "$work/skipped-ci" >"$work/skipped.log"
grep -qx "native tests content_unittests Fixture.\*: 1 passed, 1 skipped in [0-9]* seconds" \
  "$work/skipped-ci/builds/$dcheck_inputs/STAGED.txt"
# Its tests held a socket on loopback, which the watch saw and let be; its
# last line counts other processes' sockets and names the watch's records,
# each of which ran whole.
watched_line=$(tail -n 1 "$work/skipped.log")
[[ $watched_line =~ ^"listener watch: no socket of the native tests off loopback; "[0-9]+" of other processes, printed above; its records: "($TMPDIR/stage-browser-watch\.[^ ]+)$ ]] ||
  { echo "The staging's last line is not the listener watch's: $watched_line" >&2; exit 1; }
grep -q '^watched: .* 0 of the command'"'"'s sockets off loopback' "${BASH_REMATCH[1]}/1-content_unittests.txt" ||
  { echo "The listener watch's record of a staged build did not end whole" >&2; exit 1; }
grep -q '^udp .* 127\.0\.0\.1:[0-9]* .*python3' "${BASH_REMATCH[1]}/1-content_unittests.txt" ||
  { echo "The watch's record of a staged build holds no listing of its tests' socket on loopback" >&2; exit 1; }
# A TMPDIR relative to the folder staging starts in, which the tests leave
# for the output folder: their watch keeps its records where TMPDIR named.
(cd "$work" && TMPDIR=tmp PATH="$work/stand-ins:$PATH" bash "$here/stage-browser.sh" --variant dcheck \
  "$work/repo" "$fixture_out" "$work/relative-ci") >"$work/relative.log" 2>&1 ||
  { cat "$work/relative.log" >&2; echo "A relative TMPDIR refused a build" >&2; exit 1; }
[[ $(tail -n 1 "$work/relative.log") == *"its records: $TMPDIR/stage-browser-watch."* ]] ||
  { cat "$work/relative.log" >&2; echo "A relative TMPDIR's records are not named by their whole path" >&2; exit 1; }
XRIO_FIXTURE_TESTS=none reject_dcheck "a native filter that runs nothing" "ran no test"
# The native tests run under the listener watch: one of theirs that binds off
# loopback, even from a child that has left its parent, is stopped and refuses
# the build, the socket's line shown; a watch that cannot list refuses it too.
XRIO_FIXTURE_TESTS=listen reject_dcheck "native tests holding a socket off loopback" \
  "opened a socket off loopback, which stopped them: the build is not staged"
grep -q "^the command's socket off loopback, during .*0\.0\.0\.0:.*python3" "$work/rejection.log" ||
  { cat "$work/rejection.log" >&2; exit 1; }
mkdir "$work/no-ss"
printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\nexit 1\n' >"$work/no-ss/ss"
chmod +x "$work/no-ss/ss"
PATH="$work/no-ss:$PATH" reject_dcheck "native tests whose watch cannot list" \
  "the listener watch of content_unittests's native tests did not run whole: the build is not staged"
[[ ! -e $work/ci/builds/$dcheck_inputs ]] || { echo "A build whose native tests' watch stopped them was staged" >&2; exit 1; }
use_list 'content_unittests Fixture.*'
XRIO_FIXTURE_TESTS=fail reject_dcheck "a failing native test on a last line without its newline" "did not pass"
use_list $'content_unittests Fixture.* extra\n'
reject_dcheck "a malformed native test line" "is not a binary and one filter"
use_list $'content_unittests Fixture.*\ncontent_unittests Silent.*\n'
reject_dcheck "a second entry that writes no summary after one that does" "did not pass every test of Silent.*"
use_list $'content_unittests Fixture.*:Missing.*\n'
reject_dcheck "a filter's suite that the build lacks behind one that passes" \
  "patterns of the filter that matched no test: Missing.*"
use_list "$fixture_list"
# A file of the build rebuilt while the tests run: packing refuses one the
# archive takes, as newer than chrome's record, and the fingerprint, taken
# again once the build is staged, one it does not, such as the Persona
# fixture's record. Each is put back with its time, which packing holds to
# be no later than chrome's record.
for rebuilt in chrome libffmpeg.so XRIO_PERSONA_VALIDATOR_BUILD.txt; do
  refusal="is newer than the build's record"
  if [[ $rebuilt == XRIO_PERSONA_VALIDATOR_BUILD.txt ]]; then refusal="changed while it was staged"; fi
  cp -p "$fixture_out/$rebuilt" "$work/$rebuilt.built"
  XRIO_FIXTURE_REBUILD=$rebuilt reject_dcheck "$rebuilt rebuilt while the tests run" "$refusal"
  cp -p "$work/$rebuilt.built" "$fixture_out/$rebuilt"
done
mv "$fixture_out/content_unittests" "$work/content_unittests"
reject_dcheck "a missing native test binary" "has no executable content_unittests"
mv "$work/content_unittests" "$fixture_out/content_unittests"
[[ ! -e $work/ci/builds/$dcheck_inputs ]] || { echo "A refused DCHECK build was staged" >&2; exit 1; }
# Main's release build, as record-main-inputs.sh records it from a copy of
# the repository whose browser inputs differ from the fixture's.
cp -R "$work/repo" "$work/main"
printf '\n# Main\n' >>"$work/main/browser/args/common.gn"
main_release=$(bash "$here/browser-inputs.sh" "$work/main" release)
bash "$here/record-main-inputs.sh" "$work/main" "$work/unstaged-ci" >"$work/record.log"
[[ $(<"$work/unstaged-ci/main-inputs.txt") == "$main_release" ]] ||
  { echo "main-inputs.txt does not name main's release build" >&2; exit 1; }
grep -qx "main's release build $main_release is not staged: CI fails on main until it is" "$work/record.log"
# A copy whose inputs cannot be hashed, such as its browser/ given for the
# copy, fails and leaves the record as it was.
if bash "$here/record-main-inputs.sh" "$work/main/browser" "$work/unstaged-ci" >"$work/record.log" 2>&1; then
  echo "Recording main's inputs from a copy without them succeeded" >&2
  exit 1
fi
[[ $(<"$work/unstaged-ci/main-inputs.txt") == "$main_release" ]] ||
  { echo "A failed record replaced main's release build" >&2; exit 1; }
# A missing input must fail before staging or replacing main's build record.
for input in chromium_version.txt args/common.gn args/release.gn args/dcheck.gn unit_tests.txt patches/series patches/fixture.patch xrio; do
  input_variant=release
  if [[ $input == args/dcheck.gn ]]; then input_variant=dcheck; fi
  input_error=$input
  if [[ $input == xrio ]]; then input_error='browser/xrio is missing'; fi
  mv "$work/repo/browser/$input" "$work/missing-input"
  if bash "$here/browser-inputs.sh" "$work/repo" "$input_variant" >"$work/hash.log" 2>"$work/rejection.log"; then
    echo "Hashing succeeded without $input" >&2
    exit 1
  fi
  [[ ! -s $work/hash.log ]] || { echo "Hashing printed a hash without $input" >&2; exit 1; }
  grep -qF "$input_error" "$work/rejection.log" || { cat "$work/rejection.log" >&2; exit 1; }
  # build.sh hashes in a substitution, where Bash disables errexit.
  if bash -c 'source "$1"; inputs=$(browser_input_hash "$2") || exit; printf "%s\n" "$inputs"' \
    _ "$work/repo/browser/tools/common.sh" "$input_variant" >"$work/hash.log" 2>"$work/rejection.log"; then
    echo "Hashing in a command substitution succeeded without $input" >&2
    exit 1
  fi
  [[ ! -s $work/hash.log ]] || { echo "Command substitution printed a hash without $input" >&2; exit 1; }
  if [[ $input_variant == dcheck ]]; then
    reject_dcheck "missing $input" "$input_error"
  else
    reject "missing $input" "$input_error"
  fi
  if grep -qF "build record is missing or stale" "$work/rejection.log"; then
    echo "Staging reached build-record checks without $input" >&2
    cat "$work/rejection.log" >&2
    exit 1
  fi
  if [[ $input_variant == release ]]; then
    if bash "$here/record-main-inputs.sh" "$work/repo" "$work/unstaged-ci" >"$work/record.log" 2>&1; then
      echo "Recording main's inputs succeeded without $input" >&2
      exit 1
    fi
    [[ $(<"$work/unstaged-ci/main-inputs.txt") == "$main_release" ]] ||
      { echo "A missing $input replaced main's release build" >&2; exit 1; }
    [[ ! -e $work/unstaged-ci/main-inputs.txt.new ]] ||
      { echo "A missing $input left a partial main record" >&2; exit 1; }
  fi
  mv "$work/missing-input" "$work/repo/browser/$input"
done
echo "Missing browser inputs refused: hashing prints no hash, staging fails, and main's release record stays unchanged"

# A failed enumeration can return some paths before failing. Neither hashing,
# staging nor main's record writer may use that incomplete inventory.
mkdir "$work/inventory-tools"
real_find=$(command -v find)
cat >"$work/inventory-tools/find" <<'SH'
#!/usr/bin/env bash
if [[ $1 == xrio ]]; then
  count=0
  [[ ! -f $XRIO_INVENTORY_COUNT ]] || count=$(<"$XRIO_INVENTORY_COUNT")
  count=$((count + 1))
  echo "$count" >"$XRIO_INVENTORY_COUNT"
  if (( count >= XRIO_INVENTORY_FAIL_AT )); then
    printf 'xrio/common/persona.cc\0'
    echo 'fixture: native inventory is unreadable' >&2
    exit 1
  fi
fi
exec "$XRIO_REAL_FIND" "$@"
SH
chmod +x "$work/inventory-tools/find"
inventory_command() {
  PATH="$work/inventory-tools:$PATH" XRIO_REAL_FIND="$real_find" \
    XRIO_INVENTORY_COUNT="$work/inventory-count" XRIO_INVENTORY_FAIL_AT="$failure_at" "$@"
}
failure_at=1
inventory_command reject "incomplete native discovery" "native inventory is unreadable"
if grep -qF "build record is missing or stale" "$work/rejection.log"; then
  echo 'Staging reached build-record checks after incomplete native discovery' >&2
  exit 1
fi
if inventory_command bash "$here/record-main-inputs.sh" "$work/repo" "$work/unstaged-ci" >"$work/record.log" 2>&1; then
  echo 'Main recording succeeded after incomplete native discovery' >&2
  exit 1
fi
[[ $(<"$work/unstaged-ci/main-inputs.txt") == "$main_release" && ! -e $work/unstaged-ci/main-inputs.txt.new ]] ||
  { echo 'Incomplete native discovery replaced or left a partial main record' >&2; exit 1; }
# The initial hash succeeds, then fingerprint's own hash fails. It must
# return that failure before emitting the rest of a fingerprint.
rm "$work/inventory-count"
failure_at=2
inventory_command reject "incomplete native discovery during fingerprinting" "native inventory is unreadable"
if grep -qF 'the browser inputs changed as staging started' "$work/rejection.log"; then
  echo 'Fingerprint hid a hashing failure in an incomplete record' >&2
  exit 1
fi
echo "Incomplete native discovery refused by hashing, fingerprinting, staging and main recording"
# Older stages, of both variants, which retention keeps apart: a hundred and
# one of each, the oldest release stage main's.
# old_stage VARIANT INDEX names an older stage with a stage's name, sixteen
# hexadecimal digits, the variant's eight first, which no hash of real inputs
# here is likely to start with.
old_stage() {
  local prefix=a0a0a0a0
  [[ $1 == release ]] || prefix=d0d0d0d0
  printf '%s/ci/builds/%s%08x' "$work" "$prefix" "$2"
}
for index in $(seq 1 101); do
  for staged_variant in release dcheck; do
    old=$(old_stage "$staged_variant" "$index")
    if [[ $index == 1 && $staged_variant == release ]]; then old=$work/ci/builds/$main_release; fi
    mkdir -p "$old"
    printf 'variant %s\n' "$staged_variant" >"$old/STAGED.txt"
    touch -d "@$((1767225600 + index * 60))" "$old"
  done
done
bash "$here/record-main-inputs.sh" "$work/main" "$work/ci" >"$work/record.log"
grep -qx "main's release build $main_release is staged" "$work/record.log"
# A shared copy under the font's checksum that is not the font, damaged or
# left by another staging, is refused rather than linked.
shared_font=$work/ci/fonts/$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1)
rm -f "$shared_font"
printf 'Damaged\n' >"$shared_font"
if (cd "$work" && PATH="$work/stand-ins:$PATH" \
  bash "$here/stage-browser.sh" --variant dcheck "$work/repo" "$fixture_out" ci) >"$work/damaged.log" 2>&1; then
  echo "A damaged shared font copy was staged" >&2
  exit 1
fi
grep -q "is not the font it is named after" "$work/damaged.log" ||
  { cat "$work/damaged.log" >&2; exit 1; }
rm -f "$shared_font"
# Font copies used only by a removed stage become unlinked during retention.
# Other copies must survive, including one an unfinished staging has linked.
for font in orphan released retained staging; do
  printf '%s font fixture\n' "$font" >"$work/ci/fonts/$font"
done
oldest_dcheck=$(old_stage dcheck 1) newest_dcheck=$(old_stage dcheck 101)
mkdir -p "$oldest_dcheck/xrio_fonts" "$newest_dcheck/xrio_fonts" "$work/ci/builds/.staging.Fx1234/xrio_fonts"
ln "$work/ci/fonts/released" "$oldest_dcheck/xrio_fonts/Released.ttf"
ln "$work/ci/fonts/retained" "$newest_dcheck/xrio_fonts/Retained.ttf"
ln "$work/ci/fonts/staging" "$work/ci/builds/.staging.Fx1234/xrio_fonts/Staging.ttf"
# A folder of a stage that retention removes may be read-only, which removing
# its entries must get past without making a file writable.
chmod 555 "$oldest_dcheck/xrio_fonts"
# Adding the font directories must not change which stages are oldest.
touch -d "@$((1767225600 + 1 * 60))" "$oldest_dcheck"
touch -d "@$((1767225600 + 101 * 60))" "$newest_dcheck"
# Pause after the shared copy exists but before this stage links it. Another
# staging must not be able to acquire the pruning lock in that interval.
cat >"$work/stand-ins/ln" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
if [[ ${XRIO_FIXTURE_FONT_BARRIER:-} && $2 == */xrio_fonts/Fixture.ttf ]]; then
  printf 'ready\n' >"$XRIO_FIXTURE_FONT_BARRIER/ready"
  read -r _ <"$XRIO_FIXTURE_FONT_BARRIER/continue"
fi
exec /bin/ln "$@"
SH
chmod +x "$work/stand-ins/ln"
# Probe the other half of the lock at the real pruning call, at retention's
# listing of the stages, and at each removal's walk of a stage, so that a
# stage listed for removal cannot go before it is removed. No other find
# invocation operates on the shared fonts directory or the builds folder, and
# the one that walks a staging's own fonts is linking's, under the lock too.
cat >"$work/stand-ins/find" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
cache=${XRIO_FIXTURE_FONT_CACHE:-}
what=
if [[ -n $cache ]]; then
  case $1 in
    "$cache") what=pruning ;;
    "${cache%/fonts}/builds") what=retention ;;
    "${cache%/fonts}/builds"/.*) ;;
    "${cache%/fonts}/builds"/*) what=removal ;;
  esac
fi
if [[ -n $what ]]; then
  if flock -n "$cache.lock" true; then
    echo "Font $what ran without the shared font lock" >&2
    exit 1
  fi
  printf 'locked\n' >"$XRIO_FIXTURE_FONT_BARRIER/$what-locked"
fi
exec /usr/bin/find "$@"
SH
chmod +x "$work/stand-ins/find"
mkdir "$work/font-barrier"
mkfifo "$work/font-barrier/ready" "$work/font-barrier/continue"
# Staged with a CI directory relative to where staging starts, and an
# environment that asks for sharding. Bound the paused child if a check fails.
(cd "$work" && GTEST_TOTAL_SHARDS=4 GTEST_SHARD_INDEX=1 CHROMIUM_TEST_LAUNCHER_BOT_MODE=1 PATH="$work/stand-ins:$PATH" \
  XRIO_FIXTURE_FONT_BARRIER="$work/font-barrier" \
  XRIO_FIXTURE_FONT_CACHE="$work/ci/fonts" \
  timeout 1m bash "$here/stage-browser.sh" --variant dcheck "$work/repo" "$fixture_out" ci) >"$work/dcheck.log" &
staging_pid=$!
timeout 30s cat "$work/font-barrier/ready" >"$work/font-ready.log"
font_locked=true
if flock -n "$work/ci/fonts.lock" true; then font_locked=false; fi
# shellcheck disable=SC2016 # The child shell expands its positional argument.
timeout 30s bash -c 'printf "continue\n" >"$1"' _ "$work/font-barrier/continue"
wait "$staging_pid"
$font_locked || { echo "Pruning could lock the shared font before the stage linked it" >&2; exit 1; }
for what in pruning retention removal; do
  [[ -s $work/font-barrier/$what-locked ]] || { echo "The font lock was not checked at $what" >&2; exit 1; }
done
for font in orphan released; do
  [[ ! -e $work/ci/fonts/$font ]] || { echo "Pruning kept the $font font copy, which no stage links" >&2; exit 1; }
done
for font in retained staging; do
  [[ -f $work/ci/fonts/$font && $(stat -c %h "$work/ci/fonts/$font") -eq 2 ]] ||
    { echo "Retention removed the linked $font font copy" >&2; exit 1; }
done
echo "Font retention passed: unlinked copies removed after stage retention, retained and unfinished stages' links kept, retention's listing, removals and pruning under the font lock"
grep -qx "variant dcheck" "$work/ci/builds/$dcheck_inputs/STAGED.txt"
# The staged font is the one shared copy, kept under its checksum.
[[ $work/ci/builds/$dcheck_inputs/xrio_fonts/Fixture.ttf -ef \
  $work/ci/fonts/$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1) ]] ||
  { echo "The staged font is not linked to the shared copy" >&2; exit 1; }
[[ $(stat -c %a "$work/ci/builds/$dcheck_inputs/xrio_fonts/Fixture.ttf") == 444 ]] ||
  { echo "The shared font copy is writable" >&2; exit 1; }
# A font set's file keeps its path, linked to its shared copy too.
[[ $work/ci/builds/$dcheck_inputs/xrio_fonts/set-1/usr/share/fonts/Nested.ttf -ef \
  $work/ci/fonts/$(sha256sum <"$work/Nested.ttf" | cut -d' ' -f1) ]] ||
  { echo "The staged font set's file is not linked to its shared copy at its path" >&2; exit 1; }
[[ -z $(compgen -G "$work/ci/fonts/*.??????") ]] ||
  { echo "Staging left a copy of its own beside the shared ones" >&2; exit 1; }
grep -qx "native tests content_unittests Fixture.\*: 2 passed, 0 skipped in [0-9]* seconds" "$work/ci/builds/$dcheck_inputs/STAGED.txt"
[[ $(compgen -G "$work/ci/builds/a0a0a0a0*" | wc -l) -eq 100 && -e $work/ci/builds/$main_release ]] ||
  { echo "A DCHECK staging removed release stages" >&2; exit 1; }
# The newest hundred DCHECK stages, this one included.
[[ $(compgen -G "$work/ci/builds/d0d0d0d0*" | wc -l) -eq 99 && ! -e $oldest_dcheck && ! -e $(old_stage dcheck 2) ]] ||
  { echo "Retention did not keep the newest hundred DCHECK stages" >&2; exit 1; }
# A newly written stage must satisfy its own cached-stage checks.
stage_dcheck >"$work/dcheck-cached.log"
grep -qF 'staged already' "$work/dcheck-cached.log"
# A release stage of these inputs counts only with a passing result for
# every entry of the current list.
record_variant=release
use_list "$fixture_list"
release_inputs=$(bash "$here/browser-inputs.sh" "$work/repo")
mkdir -p "$work/ci/builds/$release_inputs"
unpacked_line='unpacked from its archive, build 0123456789abcdef'
printf 'External cached-build fixture\n%s\nnative tests: runtime skips counted\n' "$unpacked_line" \
  >"$work/ci/builds/$release_inputs/STAGED.txt"
reject "a cached stage without the list's native results" "no passing result for content_unittests Fixture.*"
printf 'External cached-build fixture\n%s\nnative tests content_unittests Fixture.*: 2 passed in 1 seconds\n' "$unpacked_line" \
  >"$work/ci/builds/$release_inputs/STAGED.txt"
reject "a cached stage whose counts predate runtime-skip checks" "has no runtime-skip check"
printf 'External cached-build fixture\n%s\nnative tests content_unittests Fixture.*: 2 passed, 0 skipped in 1 seconds\n' "$unpacked_line" \
  >"$work/ci/builds/$release_inputs/STAGED.txt"
reject "new count formatting without the validation marker" "has no runtime-skip check"
printf 'native tests: runtime skips counted\n' >>"$work/ci/builds/$release_inputs/STAGED.txt"
reject "a cached stage made before each pattern of a filter was checked" \
  "has no check that each pattern of its native filters matched"
printf 'native tests: every pattern matched\n' >>"$work/ci/builds/$release_inputs/STAGED.txt"
stage >"$work/cached.log"
grep -qF "staged already" "$work/cached.log"
# A release build staged for real: the newest hundred release stages stay,
# this one, the first cached-build fixture and older release stages 4 to 101, and so
# does main's, the oldest of all.
rm -rf "${work:?}/ci/builds/$release_inputs"
# A shared copy found writable, as copies from before the copies were made
# read-only are, is read-only once this staging links it.
chmod 664 "$shared_font"
PATH="$work/stand-ins:$PATH" stage >"$work/release.log"
[[ $(stat -c %a "$shared_font") == 444 ]] || { echo "Staging linked a shared font copy it found writable, and left it so" >&2; exit 1; }
grep -qx "variant release" "$work/ci/builds/$release_inputs/STAGED.txt"
[[ ! -e $(old_stage release 2) && ! -e $(old_stage release 3) && -e $(old_stage release 4) ]] ||
  { echo "Retention did not keep the newest hundred release stages" >&2; exit 1; }
[[ -e $work/ci/builds/$main_release ]] || { echo "Retention removed main's release stage" >&2; exit 1; }
[[ $work/ci/builds/$release_inputs/xrio_fonts/Fixture.ttf -ef $work/ci/builds/$dcheck_inputs/xrio_fonts/Fixture.ttf ]] ||
  { echo "Two stages hold their own copies of one font" >&2; exit 1; }
# The stage is the build's archive unpacked, every file of it byte for byte,
# binaries as packing strips them; beside it only the Persona fixture and its
# record, as built, and STAGED.txt, which names the archive's build.
staged=$work/ci/builds/$release_inputs
python3 -B "$work/repo/browser/tools/pack.py" "$fixture_src" "$work/repo" "$fixture_out" "$work/release.tar.xz" >/dev/null
mkdir "$work/release-archive"
tar -xf "$work/release.tar.xz" -C "$work/release-archive"
files_in() { (cd "$1" && find . -type f | LC_ALL=C sort); }
[[ $(files_in "$work/release-archive") == "$(files_in "$staged" |
  grep -v -x -e ./STAGED.txt -e ./xrio_persona_validator_fixture -e ./XRIO_PERSONA_VALIDATOR_BUILD.txt)" ]] ||
  { echo "The stage holds other files than its build's archive" >&2; exit 1; }
while read -r file; do
  cmp -s "$work/release-archive/$file" "$staged/$file" || { echo "The stage's $file is not its archive's" >&2; exit 1; }
done < <(files_in "$work/release-archive")
cmp -s "$fixture_out/chrome" "$staged/chrome" && { echo "The stage's chrome was not stripped" >&2; exit 1; }
for file in xrio_persona_validator_fixture XRIO_PERSONA_VALIDATOR_BUILD.txt; do
  cmp -s "$fixture_out/$file" "$staged/$file" || { echo "The stage's $file is not the one built" >&2; exit 1; }
done
archived_build=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["build"])' \
  "$work/release-archive/xrio-build.json")
grep -qx "unpacked from its archive, build $archived_build" "$staged/STAGED.txt" ||
  { echo "STAGED.txt does not name the archive's build" >&2; exit 1; }
# Files an earlier build left in the output directory, which gn does not
# name: the installer's management service, which the archive leaves out
# whatever gn names, a folder only an earlier Chromium made, which no list
# names, and a pseudo-locale's pack, which the installer lists by what the
# folder holds and the packer leaves out by name. The build stages as one
# without them.
leftovers=(chrome_management_service PrivacySandboxAttestationsPreloaded/manifest.json
  PrivacySandboxAttestationsPreloaded/privacy-sandbox-attestations.dat locales/en-XA.pak)
mkdir -p "$fixture_out/PrivacySandboxAttestationsPreloaded"
for leftover in "${leftovers[@]}"; do cp /bin/true "$fixture_out/$leftover"; done
PATH="$work/stand-ins:$PATH" bash "$here/stage-browser.sh" "$work/repo" "$fixture_out" "$work/leftover-ci" >"$work/leftover.log"
staged_files() { (cd "$1" && find . -type f ! -name STAGED.txt | LC_ALL=C sort); }
[[ $(staged_files "$work/leftover-ci/builds/$release_inputs") == "$(staged_files "$work/ci/builds/$release_inputs")" ]] ||
  { echo "Files an earlier build left were staged" >&2; exit 1; }
[[ ! -e $work/leftover-ci/builds/$release_inputs/locales/en-XA.pak ]] || { echo "A pseudo-locale's pack was staged" >&2; exit 1; }
for leftover in "${leftovers[@]}"; do rm "$fixture_out/$leftover"; done
# An artifact the installer lists, which the build would ship had it made
# it, left by an earlier build: refused by its name.
cp /bin/true "$fixture_out/libqt6_shim.so"
reject "a listed file chrome's runtime dependencies do not name" "so this build did not make them: ['libqt6_shim.so']"
rm "$fixture_out/libqt6_shim.so"
# A pseudo-locale's pack this build made, and settings written after it.
cp /bin/true "$fixture_out/locales/en-XA_FEMININE.pak"
cp "$work/runtime_deps.txt" "$work/runtime_deps.built"
printf 'locales/en-XA_FEMININE.pak\n' >>"$work/runtime_deps.txt"
reject "a pseudo-locale's pack the build made" "locales/en-XA_FEMININE.pak is a pseudo-locale's pack"
mv "$work/runtime_deps.built" "$work/runtime_deps.txt"
rm "$fixture_out/locales/en-XA_FEMININE.pak"
touch -d 2099-01-01T00:00:00Z "$fixture_out/args.gn"
reject "settings written again after chrome's build" "args.gn is newer than the build's record"
touch -d 2026-01-01T00:00:00Z "$fixture_out/args.gn"
# A build with a patched dependency, staged for real after one refusal: its
# STAGED.txt names the dependency's branch.
git -C "$fixture_dependency" switch -q -c xrio
fixture_dependency_patch
mkdir -p "$dependency_patches"
git -C "$fixture_dependency" format-patch --stdout -1 >"$dependency_patches/fixture.patch"
printf 'fixture.patch\n' >"$dependency_patches/series"
use_list "$fixture_list"
chrome_record >"$fixture_out/XRIO_CHROME_BUILD.txt"
dependency_inputs=$(bash "$here/browser-inputs.sh" "$work/repo")
[[ $dependency_inputs != "$release_inputs" ]] || { echo "A dependency's patch left the inputs as they were" >&2; exit 1; }
echo "An uncommitted line" >>"$fixture_dependency/README.md"
reject "a patched dependency with uncommitted changes" "$fixture_dependency has uncommitted changes"
git -C "$fixture_dependency" checkout -q README.md
# src's own walk leaves the patched dependency to its own checks, which walk it.
echo "An uncommitted line" >>"$fixture_ignored/README.md"
reject "an ignored repository in a patched dependency with uncommitted changes" "$fixture_ignored has uncommitted changes"
git -C "$fixture_ignored" checkout -q README.md
PATH="$work/stand-ins:$PATH" stage >"$work/dependency.log"
grep -qx "xrio branch of third_party/fixture at $(git -C "$fixture_dependency" rev-parse xrio)" \
  "$work/ci/builds/$dependency_inputs/STAGED.txt" || { echo "STAGED.txt does not name the dependency's branch" >&2; exit 1; }
# A stage is removed with remove-stage.sh, which makes its folders writable,
# never its files: the fonts the stage linked keep the shared copies' mode
# and bytes for the stages that still link them.
removed=$work/ci/builds/$dcheck_inputs
nested_font=$work/ci/fonts/$(sha256sum <"$work/Nested.ttf" | cut -d' ' -f1)
chmod 555 "$removed/xrio_fonts/set-1/usr/share/fonts" "$removed/xrio_fonts"
links=$(stat -c %h "$shared_font")
# A folder named builds outside a CI directory, and a stage of another one,
# each with a stage's name.
elsewhere_stage=$work/elsewhere/builds/$dcheck_inputs
mkdir -p "$elsewhere_stage"
other_stage=$work/leftover-ci/builds/$release_inputs
# remove_refused LABEL MESSAGE STAGE... runs the command from $from, or the
# working directory, and holds that it fails with MESSAGE, its own refusal,
# and removes nothing.
remove_refused() {
  local before
  before=$(ls -A "$work/ci/builds")
  if (cd "${from:-$PWD}" && bash "$here/remove-stage.sh" "${@:3}") >"$work/remove.log" 2>&1; then
    echo "remove-stage.sh removed $1" >&2
    exit 1
  fi
  grep -qF -- "$2" "$work/remove.log" || { echo "remove-stage.sh refused $1 for another reason:" >&2; cat "$work/remove.log" >&2; exit 1; }
  [[ $(ls -A "$work/ci/builds") == "$before" && -d $removed && -d $work/ci/fonts && -d $elsewhere_stage &&
    -d $other_stage ]] || { echo "remove-stage.sh removed something for $1" >&2; exit 1; }
}
readonly not_a_name="does not end in a name staging gives"
# A link with a stage's name, to a stage.
link=$work/ci/builds/0123456789abcdef
ln -s "$removed" "$link"
remove_refused "a link to a stage" "${link##*/} is a link" "$link"
remove_refused "a folder of a builds folder outside a CI directory" \
  "elsewhere/builds/$dcheck_inputs is not in a CI directory's builds folder" "$elsewhere_stage"
remove_refused "a stage beside a folder that is not one" "ci/fonts' $not_a_name" "$removed" "$work/ci/fonts"
remove_refused "stages of two CI directories" "is of another CI directory than" "$removed" "$other_stage"
# A stage's path with a newline after it, which names no folder, and not the
# stage of the name without it.
remove_refused "a stage's path with a newline after it" "$not_a_name" "$removed"$'\n'
# One stage given twice, before another, removes none of them: once with a
# slash after it, and once by another path to the same folder.
remove_refused "a stage given twice, the second with a slash after it" "$dcheck_inputs/' $not_a_name" \
  "$removed" "$removed/" "$work/ci/builds/$release_inputs"
from=$work/ci remove_refused "a stage given twice, by two paths" "/builds/$dcheck_inputs again" \
  "$removed" "builds/../builds/$dcheck_inputs" "$work/ci/builds/$release_inputs"
# Every last component that is not, whole, a name staging gives is refused,
# at the end of a path into the builds folder and given from it.
odd_names=("" . .. / "$dcheck_inputs/" "$dcheck_inputs//" "$dcheck_inputs/." "$dcheck_inputs/.."
  "$dcheck_inputs"$'\n' $'\n'"$dcheck_inputs" "$dcheck_inputs " "${dcheck_inputs:0:15}" "${dcheck_inputs}0"
  0123456789ABCDEF "${link##*/}/" "${link##*/}/." .staging. .staging.Ab1Cd .staging.Ab1Cd23 .staging.Ab1Cd2/
  "*" - fonts)
for odd in "${odd_names[@]}"; do
  remove_refused "the name '$odd'" "$not_a_name" "$work/ci/builds/$odd"
  from=$work/ci/builds remove_refused "the name '$odd', given from the builds folder" "$not_a_name" "$odd"
done
rm "$link"
# Removed under the font lock, which the stand-in find checks as it walks the
# stage, with the folder a staging stopped before its end left.
rm -f "$work/font-barrier/removal-locked"
staging_left=$work/ci/builds/.staging.Ab1Cd2
mkdir "$staging_left"
PATH="$work/stand-ins:$PATH" XRIO_FIXTURE_FONT_CACHE="$work/ci/fonts" XRIO_FIXTURE_FONT_BARRIER="$work/font-barrier" \
  bash "$here/remove-stage.sh" "$removed" "$staging_left"
[[ -s $work/font-barrier/removal-locked ]] || { echo "remove-stage.sh walked no stage under the font lock" >&2; exit 1; }
[[ ! -e $removed && ! -e $staging_left ]] || { echo "remove-stage.sh left the stage or the staging's folder" >&2; exit 1; }
for font in "$shared_font" "$nested_font"; do
  [[ $(stat -c %a "$font") == 444 ]] || { echo "Removing a stage changed the mode of $font" >&2; exit 1; }
done
if [[ $(stat -c %h "$shared_font") != $((links - 1)) ]] || ! cmp -s "$shared_font" "$work/Fixture.ttf"; then
  echo "Removing a stage did more to a shared font copy than drop the stage's link" >&2
  exit 1
fi
# A path through a link with .. after it names the stage the system finds
# there, in the other CI directory, and not the one of the same name in the
# folder that holds the link.
ln -s ../leftover-ci/builds "$work/ci/current"
bash "$here/remove-stage.sh" "$work/ci/current/../builds/$release_inputs"
[[ ! -e $other_stage && -d $work/ci/builds/$release_inputs ]] ||
  { echo "remove-stage.sh removed another stage than the one its path leads to" >&2; exit 1; }
rm "$work/ci/current"
echo "Removal controls passed: a stage with read-only folders removed with its shared fonts' modes, bytes and other links as they were, beside a stopped staging's folder; under the font lock; the stage a path through a link and .. leads to removed, not its namesake beside the link; a link to a stage, a builds folder outside a CI directory, a list with one non-stage, stages of two CI directories, a stage's path with a newline after it, a stage given twice, with a slash after it or by another path, and ${#odd_names[@]} names that are not a stage's, each in a path and alone, refused, each by its own refusal, removing nothing"
echo "Dependency controls passed: a patched dependency off its branch, without its patches, not named by chrome's build record or committed after it, uncommitted, or on a branch no series patches refused; an unpatched or nested dependency, or an ignored repository no gitlink leads to, in an unpatched or a patched dependency, with uncommitted changes refused; one committed after chrome but before its record passed; a build with one staged, its branch recorded, and an untracked file in a nested dependency ignored"
echo "Archive controls passed: a stage is its build's archive unpacked, byte for byte, binaries stripped by packing alone, with the Persona fixture as built; a cached stage not unpacked from its archive refused"
echo "Provenance controls passed: cached staging, four font rejections, six stale/missing rejections and one concurrent source rejection; files an earlier build left not staged, a listed file an earlier build left, a pseudo-locale's pack the build made and settings written after the build refused"
echo "Variant and native test controls passed: DCHECK staged with its tests under the listener watch, a socket of theirs on loopback let be, its records named on the staging's last line by their whole path from a relative TMPDIR, native tests holding a socket off loopback and a watch that cannot list refused, ASan, release provenance, failing, entirely skipped, empty, malformed and missing tests refused; a summary success without its log result refused; partial skips counted apart, test binaries held to their build record, a build whose browser or library changed during its tests refused, one shard whatever the environment, a stale summary never reused, cached stages held to the current list, the runtime-skip marker and the every-pattern marker, retention by variant, main's release stage kept by retention, as record-main-inputs.sh records it, a stage with a read-only folder removed by retention, and fonts shared between stages, a copy found writable made read-only"
