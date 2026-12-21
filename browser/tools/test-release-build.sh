#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks release-build.sh on Linux, with the real build.sh, pack.py and
# fetch-location-database.sh, and stand-ins for Chromium's gn and autoninja,
# for the scripts that fetch the optimization profiles and for DB-IP's
# server, so that nothing is compiled or downloaded: that a run builds the
# release into an output directory it makes, packs that build in the same
# run and writes the record that infra/release/release-files.sh takes the
# archive by, which it then takes; that a run the build wrapper starts
# again in the same scope goes on in the folder it made; that a run that
# fails once it has built, as for space, leaves hidden files alone in the
# release's folder, and the same command then passes; and what it refuses
# before it builds. A macOS build's packing is test-pack.py's.
#
# Its stand-ins for strip and ln interrupt packing and source staging with
# SIGKILL after checking that the parent is this test's own tool.
# Since it sends a signal, the test runs only in a container of its own, as
# CI's browser tools' part runs it, and never on a machine shared with other work,
# a single case or a probe of it included. A case makes a folder read-only,
# so it runs as a user other than root, as the CI runner's image does.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)

die() {
  echo "test-release-build.sh: $*" >&2
  exit 1
}
case $(uname -s)-$(uname -m) in
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64) platform=linux-arm64 ;;
  *) die "runs on Linux alone, on x86_64 or aarch64" ;;
esac
(($(id -u) != 0)) || die "runs as a user other than root, who could write into a read-only folder"

work=$(mktemp -d)
# The Windows build's stand-in toolchain, apart from the checkout and the
# repository, as a Windows build requires.
windows_work=$(mktemp -d)
trap 'chmod -R u+w "$work"; rm -rf "$work" "$windows_work"' EXIT
# A copy of the repository with what a build and its packing read, its
# browser/ without patches to dependencies, which the fixture checkout does
# not pin, and with a series of no patch, since the checkout's branch is the
# release alone and a build records only a branch that is its series, as
# test-build-targets.sh has it.
cp -R "$repo/browser" "$work/browser"
find "$work/browser/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
rm -f "$work/browser/patches"/*.patch
grep '^#' "$repo/browser/patches/series" >"$work/browser/patches/series"
mkdir -p "$work/infra/ci-runner" "$work/packages/engine/tools" "$work/apps/xrio" "$work/bin"
cp "$repo/infra/ci-runner/browser-inputs.sh" "$work/infra/ci-runner/"
cp -R "$repo/packages/engine/personas" "$work/packages/engine/personas"
cp "$repo/packages/engine/tools/fetch-location-database.sh" "$work/packages/engine/tools/"
cp "$repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/apps/xrio/"
tools=$work/browser/tools
while IFS= read -r name; do
  if [[ -f $work/$name ]]; then printf '%s\n' "$name"; fi
done <"$repo/browser/source-archive-files.txt" >"$work/browser/source-archive-files.txt"
# A new input discovered by the compiled graph belongs under browser/xrio
# in the source archive, independently of the checked-in tool inventory.
printf 'int new_source() { return 1; }\n' >"$work/browser/xrio/common/new_source.cc"
version=$(<"$repo/browser/chromium_version.txt")
name=xrio-browser-$version-$platform

# A checkout of the pinned version made with gclient, with Chromium's Linux
# installer module and its Windows installer list as stand-ins, committed,
# since pack.py reads them from the revision the build compiled, and the
# profiles' fetchers.
src=$work/chromium/src
mkdir -p "$src/chrome/installer/linux/common" "$src/chrome/installer/mini_installer"
cat >"$src/chrome/installer/mini_installer/chrome.release" <<'EOF'
[GENERAL]
chrome.exe: %(ChromeDir)s\
chrome.dll: %(VersionDir)s\
chrome_elf.dll: %(VersionDir)s\
icudtl.dat: %(VersionDir)s\
resources.pak: %(VersionDir)s\
locales\*.pak: %(VersionDir)s\Locales
EOF
: >"$work/chromium/.gclient"
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' "$major" "$minor" "$build" "$patch" >"$src/chrome/VERSION"
cp "$here/fixtures/installer.py" "$src/chrome/installer/linux/common/installer.py"
git -C "$src" init -q
mkdir -p "$src/tools/licenses"
cp "$here/fixtures/licenses.py" "$src/tools/licenses/licenses.py"
python3 "$here/fixtures/licenses.py" "$work/browser/required-credits.json" checksums
git -C "$src" config user.name "Release build test"
git -C "$src" config user.email "test@example.invalid"
git -C "$src" add chrome
git -C "$src" commit -q -m "Release fixture"
git -C "$src" tag "$version"
git -C "$src" switch -q -c xrio
python3 "$here/fixtures/profiles.py" "$src" "$work/browser"
python3 "$here/fixtures/profiles.py" gn "$work/profiles-gn"
mkdir -p "$src/third_party/siso/cipd"
cat >"$src/third_party/siso/cipd/siso" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  'version -online=false') echo 'siso v1.6.3' ;;
  'query inputs') printf '%s\n' chrome ../../chrome/VERSION ../../xrio/common/new_source.cc ;;
  'query targets') printf '%s: target\n' chrome chrome_crashpad_handler libffmpeg.so resources.pak icudtl.dat locales/en-US.pak \
    chrome.exe chrome.dll chrome_elf.dll ;;
  'query graph')
    printf '%s\n' '{"output":"chrome","rule":"link","inputs":["../../chrome/VERSION","../../xrio/common/new_source.cc"]}'
    for output in chrome_crashpad_handler libffmpeg.so resources.pak icudtl.dat locales/en-US.pak chrome.exe chrome.dll chrome_elf.dll; do
      printf '{"output":"%s","rule":"copy"}\n' "$output"
    done
    ;;
  'query deps' | 'query commands') ;;
  'fs export') echo '{"entries":[]}' ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$src/third_party/siso/cipd/siso"

# gn: the profiles' stand-in, but for desc, which names chrome's runtime
# dependencies, as pack.py asks, and records the folder it was asked of.
cat >"$work/bin/gn" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == desc ]]; then
  [[ $# == 4 && $3 == //chrome:chrome && $4 == runtime_deps ]] || { echo "unexpected: gn $*" >&2; exit 1; }
  echo "$2" >>"$XRIO_TEST_DESCRIBED"
  printf '%s\n' ./chrome ./chrome_crashpad_handler ./libffmpeg.so resources.pak icudtl.dat locales/en-US.pak
  exit 0
fi
if [[ $1 == gen && -n ${XRIO_TEST_REFRESH_GN_INPUT:-} ]]; then
  "$XRIO_TEST_PROFILES_GN" "$@"
  printf 'changed_during_generation = true\n' >build/config/gclient_args.gni
  exit 0
fi
exec "$XRIO_TEST_PROFILES_GN" "$@"
EOF
# autoninja: writes what Chromium's installer installs, binaries as ELF files
# with a symbol table, the files of bash, which build.sh runs as chrome; and
# records the folder and the targets. With XRIO_TEST_FAIL_BUILD, it writes
# them and fails, as a build the memory limit ended. For a Windows build, it
# writes what the stand-in installer list names, binaries told by their first
# bytes alone, which no one runs here, and what gn gen writes that pack.py
# reads for one: the installer's archive step in toolchain.ninja and chrome's
# runtime dependencies.
cat >"$work/bin/autoninja" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -C ]]
out=$2
shift 2
echo "$out $*" >>"$XRIO_TEST_BUILDS"
[[ -s xrio/common/new_source.cc ]] || { echo "the build lacks its new source file" >&2; exit 1; }
if grep -qxF 'target_os = "win"' "$out/args.gn"; then
  mkdir -p "$out/locales" "$out/gen"
  for binary in chrome.exe chrome.dll chrome_elf.dll; do printf 'MZ %s\n' "$binary" >"$out/$binary"; done
  printf resources >"$out/resources.pak"
  printf icu >"$out/icudtl.dat"
  printf en >"$out/locales/en-US.pak"
  python3 "$XRIO_TEST_LICENSE_FIXTURE" "$out"
  printf '%s\n' 'rule __chrome_installer_mini_installer_mini_installer_archive__rule' \
    '  command = ../../third_party/cpython3/host/bin/python3 ../../chrome/tools/build/win/create_installer_archive.py --build_dir . --input_file ../../chrome/installer/mini_installer/chrome.release --target_arch=x64 --output_dir . --chrome_runtime_deps gen/chrome_component.runtime_deps --distribution=_chromium --depfile gen/chrome/installer/mini_installer/archive.d' \
    >"$out/toolchain.ninja"
  printf '%s\n' ./chrome.exe ./chrome.dll ./chrome_elf.dll resources.pak icudtl.dat locales/en-US.pak ../../chrome/VERSION \
    >"$out/gen/chrome_component.runtime_deps"
  # The static C runtime's libraries, which the linker reads from the
  # toolchain into a release build's binaries, as gn names its inputs.
  printf 'build.ninja.stamp: ../../chrome/VERSION %s\n' "$XRIO_TEST_WINDOWS_RUNTIME" >"$out/build.ninja.d"
  printf '{"filegroups":{}}\n' >"$out/.siso_filegroups"
  exit 0
fi
mkdir -p "$out/locales"
for binary in chrome chrome_crashpad_handler chrome_management_service chrome_sandbox libffmpeg.so; do
  objcopy --add-symbol xrio_test=.text:0 "$(readlink -f "$(command -v bash)")" "$out/$binary"
  chmod 755 "$out/$binary"
done
printf resources >"$out/resources.pak"
printf icu >"$out/icudtl.dat"
printf en >"$out/locales/en-US.pak"
python3 "$XRIO_TEST_LICENSE_FIXTURE" "$out"
printf 'build.ninja.stamp: ../../chrome/VERSION\n' >"$out/build.ninja.d"
if [[ -f build/config/gclient_args.gni ]]; then
  printf 'build.ninja.stamp: ../../chrome/VERSION ../../build/config/gclient_args.gni\n' >"$out/build.ninja.d"
fi
printf '{"filegroups":{}}\n' >"$out/.siso_filegroups"
if [[ -n ${XRIO_TEST_CHANGE_BUILD_TOOL_MODE:-} ]]; then
  chmod a-x "$XRIO_TEST_CHANGE_BUILD_TOOL_MODE"
fi
[[ -z ${XRIO_TEST_FAIL_BUILD:-} ]]
EOF
# curl: serves a small database, as DB-IP does, a copy of which it leaves in
# XRIO_TEST_SERVED; with XRIO_TEST_NO_NETWORK, fails as with no network.
cat >"$work/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${XRIO_TEST_NO_NETWORK:-} ]]; then
  echo "curl: (6) Could not resolve host" >&2
  exit 6
fi
while (($# > 1)); do
  if [[ $1 == --output ]]; then output=$2; fi
  shift
done
printf 'database' | gzip >"$output"
cp "$output" "$XRIO_TEST_SERVED"
printf 200
EOF
# strip: the system's, which pack.py runs; with XRIO_TEST_KILL_PACK, it ends
# pack.py with SIGKILL instead, as the memory limit would, so that pack.py
# leaves its scratch folder where it packed. It reads its parent's command
# line right before, and signals it only when it is python3 -B running this
# test's own pack.py, as release-build.sh starts it; any other parent, one
# that took pack.py's place once pack.py ended among them, it leaves alone,
# and fails.
cat >"$work/bin/strip" <<EOF
#!/usr/bin/env bash
if [[ -n \${XRIO_TEST_KILL_PACK:-} ]]; then
  parent=()
  mapfile -d '' -t parent 2>/dev/null </proc/\$PPID/cmdline
  if [[ \${parent[0]:-} == python3 && \${parent[1]:-} == -B && \${parent[2]:-} == $(printf %q "$tools/pack.py") ]]; then
    kill -KILL "\$PPID"
  else
    echo "strip: \$PPID is not this test's pack.py; signalled nothing" >&2
  fi
  exit 1
fi
exec $(printf %q "$(command -v strip)") "\$@"
EOF
chmod +x "$work/bin/gn" "$work/bin/autoninja" "$work/bin/curl" "$work/bin/strip"
export XRIO_TEST_LICENSE_FIXTURE="$src/tools/licenses/licenses.py"
export PATH="$work/bin:$PATH" XRIO_TEST_PROFILES_GN=$work/profiles-gn/gn
export XRIO_TEST_DESCRIBED=$work/described.txt XRIO_TEST_BUILDS=$work/builds.txt XRIO_TEST_SERVED=$work/served
# One font, already in the font cache, in place of the real list, which
# would be downloaded, as test-build-targets.sh has it.
printf 'Font fixture\n' >"$work/Fixture.ttf"
font_sha256=$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1)
printf 'Fixture.ttf %s https://example.invalid/Fixture.ttf\n' "$font_sha256" >"$work/browser/fonts/sources.txt"
mkdir -p "$work/font-cache/downloads"
cp "$work/Fixture.ttf" "$work/font-cache/downloads/$(printf %s https://example.invalid/Fixture.ttf | sha256sum | cut -c1-32)"
export XRIO_FONT_CACHE=$work/font-cache
unset XRIO_BUILD_JOBS XRIO_BUILD_UNIT XRIO_WIN_TOOLCHAIN

# The stand-in strip, asked to end pack.py, signals no other parent: started
# from a shell of the test's own, it fails, and that shell lives on.
alive=$(XRIO_TEST_KILL_PACK=1 bash -c '"$1"; echo "alive $?"' bash "$work/bin/strip" 2>"$work/strip.log") || true
[[ $alive == "alive 1" ]] || die "the stand-in strip ended a parent other than pack.py, or did not fail: '$alive'"
grep -qF "is not this test's pack.py; signalled nothing" "$work/strip.log" ||
  die "the stand-in strip did not say it signalled nothing: $(<"$work/strip.log")"

# Runs release-build.sh from the test's folder, where a relative FOLDER lies.
release_build() { # [<argument>...]
  rm -f "$XRIO_TEST_BUILDS"
  (cd "$work" && "$tools/release-build.sh" "$@") >"$work/log" 2>&1
}
outputs() { if [[ -d $src/out ]]; then find "$src/out" -mindepth 1 -maxdepth 1 -name 'release-*' | LC_ALL=C sort; fi; }
built() { # <why>
  release_build "${@:2}" || {
    cat "$work/log" >&2
    die "$1 was refused"
  }
}
# Checks that a run is refused, with its reason, having built nothing and
# made no output directory.
refused() { # <what the refusal says> <the case> [<argument>...]
  local before
  before=$(outputs)
  if release_build "${@:3}"; then die "not refused: $2"; fi
  grep -qF -- "$1" "$work/log" || {
    cat "$work/log" >&2
    die "refused without saying \"$1\": $2"
  }
  [[ ! -e $XRIO_TEST_BUILDS ]] || die "built before refusing: $2"
  [[ $(outputs) == "$before" ]] || die "made an output directory before refusing: $2"
}
field() { # <record> <field>
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]])' "$1" "$2"
}
# Checks the record of the archive in <folder>: its archive's name and
# SHA-256, the run, build.sh's record of the build, as the run's output
# directory holds it, and the database it names, the one in <folder> or
# none.
check_record() { # <folder> <run>
  local record=$1/$name.record.json output=out/release-$2 database=
  [[ $(field "$record" archive) == "$name.tar.xz" ]] || die "the record names another archive"
  [[ $(field "$record" sha256) == "$(sha256sum <"$1/$name.tar.xz" | cut -d' ' -f1)" ]] ||
    die "the record gives another SHA-256 than the archive's"
  [[ $(field "$record" run) == "$2" ]] || die "the record names another run than $2"
  if [[ -e $1/dbip-city-lite.mmdb.gz ]]; then database=$(sha256sum <"$1/dbip-city-lite.mmdb.gz" | cut -d' ' -f1); fi
  [[ $(field "$record" locationDatabase) == "$database" ]] || die "the record names another database than $1's"
  [[ $(field "$record" chromeBuild) == "$(<"$src/$output/XRIO_CHROME_BUILD.txt")" ]] ||
    die "the record does not hold build.sh's record of the build"
  [[ $(field "$src/$output/xrio-source-manifest.json" chromeBuild) == "$(sha256sum <"$src/$output/XRIO_CHROME_BUILD.txt" | cut -d' ' -f1)" ]] ||
    die "the source manifest does not identify this release's browser build"
  [[ $(<"$XRIO_TEST_DESCRIBED") == "$output" ]] || die "pack.py read another folder than $output: $(<"$XRIO_TEST_DESCRIBED")"
}

# A run where nothing names it, as on a Mac, with the database, whose
# download fails: it downloads before it builds, so nothing is built and
# nothing is put in the release's folder, which it has not made yet.
folder=$work/releases/browser-$version
before=$(outputs)
XRIO_TEST_NO_NETWORK=1 release_build --location-database "$src" "releases/browser-$version/" &&
  die "a run whose download failed passed"
[[ ! -e $XRIO_TEST_BUILDS && ! -e $folder ]] || die "a run whose download failed built, or made the release's folder"
[[ $(outputs) != "$before" ]] || die "a run whose download failed made no output directory of its own"
# The command again, with the folder written as ./releases/browser-<version>,
# a path the download's script would refuse for its own, since it holds a .
# folder: it builds chrome alone, of the release variant, in a
# folder it makes and names after the run, packs it into the release's
# folder, which it makes, and records it there; and keeps DB-IP's file in
# that folder and the database beside it.
built "a run of its own" --location-database "$src" "./releases/browser-$version/"
output=$(sed -n 's/^\(out\/release-local-[0-9]\{8\}T[0-9]\{6\}Z-[0-9]*\) chrome$/\1/p' "$XRIO_TEST_BUILDS")
[[ -n $output && $(wc -l <"$XRIO_TEST_BUILDS") == 1 ]] ||
  die "it did not build chrome alone in a folder named after its run: $(<"$XRIO_TEST_BUILDS")"
grep -qxF "variant release" "$src/$output/XRIO_CHROME_BUILD.txt" || die "it did not build the release variant"
run=${output#out/release-}
grep -qxF "run $run" "$src/$output/XRIO_RELEASE_BUILD.txt" || die "the folder it made does not name its run"
grep -qxF "folder $work/./releases/browser-$version" "$src/$output/XRIO_RELEASE_BUILD.txt" ||
  die "the folder it made does not name the release's folder"
check_record "$folder" "$run"

# Reviewing an inventory changes release policy, independently of the
# compile inputs that source staging compares for this existing build.
inventory=$work/browser/license-inventory/linux-x64.json
python3 - "$inventory" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
reviewed = json.loads(path.read_text())
reviewed["findings"].append({"component": "Retired fixture", "license": "CDDL-1.0",
                             "evidence": "0" * 64, "proposal": "remove"})
path.write_text(json.dumps(reviewed))
PY
python3 -B "$tools/pack.py" --require-inventory "$src" "$work" "$src/$output" "$work/reviewed.tar.xz"
cmp "$folder/$name.tar.xz" "$work/reviewed.tar.xz"

# Interrupt the stage after it splits the source and publishes a part, while
# the archive and the split copy still occupy scratch and the checksum is absent.
stage_source=$repo/infra/release/stage-source.sh
source_prefix=$folder/xrio-browser-$version.source
mkdir "$work/interrupt-stage"
cat >"$work/interrupt-stage/ln" <<EOF
#!/usr/bin/env bash
if [[ \${4:-} == $(printf %q "$source_prefix.sha256") ]]; then
  parent=()
  mapfile -d '' -t parent 2>/dev/null </proc/\$PPID/cmdline
  if [[ \${parent[0]:-} == bash && \${parent[1]:-} == $(printf %q "$stage_source") ]]; then
    printf '%s\n' "\${3%/*}" >$(printf %q "$work/interrupted-scratch")
    kill -KILL "\$PPID"
  fi
  exit 1
fi
exec $(printf %q "$(command -v ln)") "\$@"
EOF
chmod +x "$work/interrupt-stage/ln"
if PATH="$work/interrupt-stage:$PATH" bash "$stage_source" "$folder" "$work" "$src" "$src/$output"; then
  die "the interrupted source stage succeeded"
else
  [[ $? == 137 ]] || die "the source stage did not reach the checksum publication"
fi
scratch=$(<"$work/interrupted-scratch")
[[ ${scratch%/*} == "${folder%/*}" ]] || die "source staging scratch is not beside the release folder"
[[ -s $scratch/source.tar.xz && -s $scratch/partaaaaaa && $scratch/partaaaaaa -ef $source_prefix.tar.xz.part1 &&
   ! -e $source_prefix.sha256 ]] || die "the interruption did not leave a split archive and a published part"
cp "$scratch/sha256" "$work/original-source.sha256"
# Model the first attempt's disk budget with the archive and its split copy.
# At split time, any surviving release parts still count toward that budget.
budget=$(du --bytes --total -- "$scratch/source.tar.xz" "$scratch"/part* | tail -n 1 | cut -f1)
mkdir "$work/retry-stage"
cat >"$work/retry-stage/split" <<EOF
#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
archive=\${@: -2:1}
used=\$(du --bytes --total -- "\$archive" $(printf %q "$source_prefix.tar.xz.part")* | tail -n 1 | cut -f1)
split_size=\$(wc -c <"\$archive")
((used + split_size <= $budget)) || { echo "split: source staging exceeds the first attempt's disk budget" >&2; exit 1; }
exec $(printf %q "$(command -v split)") "\$@"
EOF
chmod +x "$work/retry-stage/split"
PATH="$work/retry-stage:$PATH" bash "$stage_source" "$folder" "$work" "$src" "$src/$output"
[[ ! -e $scratch ]] || die "staging did not reclaim populated scratch after interruption"
cmp "$work/original-source.sha256" "$source_prefix.sha256"

# Use the extracted build wrapper and packer as the rebuilding guide does.
# The fixture checkout supplies the Git history, and the same external tool
# stand-ins do the compilation. Its no-profile rebuild still writes both
# the SPDX document and the build record that the packer requires.
cp "$source_prefix.tar.xz.part1" "$work/source.tar.xz"
mkdir "$work/extracted"
tar -xJf "$work/source.tar.xz" -C "$work/extracted"
cmp "$inventory" "$work/extracted/browser/license-inventory/linux-x64.json"
cmp "$work/browser/xrio/common/new_source.cc" "$work/extracted/browser/xrio/common/new_source.cc" ||
  die "the archive omitted a compiled input from the wrapper's source tree"
sed -i 's/^chrome_pgo_phase = 2$/chrome_pgo_phase = 0/' "$work/extracted/browser/args/release.gn"
bash "$work/extracted/browser/tools/build.sh" --out rebuilt "$src" release chrome >"$work/rebuilt.log" 2>&1 ||
  { cat "$work/rebuilt.log" >&2; die "the extracted tools could not rebuild the browser"; }
python3 -B "$work/extracted/browser/tools/pack.py" "$src" "$work/extracted" "$src/out/rebuilt" \
  "$work/rebuilt.tar.xz" >"$work/repacked.log" 2>&1 ||
  { cat "$work/repacked.log" >&2; die "the extracted tools could not pack the rebuilt browser"; }
tar -tJf "$work/rebuilt.tar.xz" | grep -x 'xrio-browser\.spdx\.json' >/dev/null ||
  die "the packed rebuild lacks the SPDX document"

# The input was present before GN and changed while GN generated the build.
# The captured source must still match the earlier snapshot.
mkdir -p "$src/build/config"
printf 'changed_during_generation = false\n' >"$src/build/config/gclient_args.gni"
XRIO_TEST_REFRESH_GN_INPUT=1 release_build "$src" "$work/wrong-gn-source" &&
  die "the release accepted a GN input that changed during generation"
grep -qF 'source input changed since the build started: build/config/gclient_args.gni' "$work/log" ||
  { cat "$work/log" >&2; die "the release refused the changed GN input for the wrong reason"; }
rm "$src/build/config/gclient_args.gni"
font_tool=$tools/fetch-fonts.sh
if XRIO_TEST_CHANGE_BUILD_TOOL_MODE=$font_tool release_build "$src" "$work/wrong-tool-mode"; then
  die "the release accepted a build tool that lost its executable mode"
fi
grep -qF 'build tool mode changed since before generation: browser/tools/fetch-fonts.sh' "$work/log" ||
  { cat "$work/log" >&2; die "the release refused the changed tool mode for the wrong reason"; }
chmod +x "$font_tool"
tar -xJOf "$folder/$name.tar.xz" xrio-browser.spdx.json | (
  cd "$repo/apps/xrio"
  # Use the CLI package's pinned Ajv and the SPDX project's draft 7 schema.
  node --input-type=module -e '
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    import { Ajv } from "ajv/dist/ajv.js"

    const schema = JSON.parse(readFileSync(process.argv[1], "utf8"))
    const spdx = JSON.parse(readFileSync(0, "utf8"))
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(schema)
    assert.ok(validate(spdx), JSON.stringify(validate.errors))
    const fileChecksumsAreValid = (document) => validate(document) &&
      document.files.every(({ checksums }) => checksums.some(({ algorithm }) => algorithm === "SHA1"))
    assert.ok(fileChecksumsAreValid(spdx))
    for (const algorithm of [undefined, "SHA-1"]) {
      const invalid = structuredClone(spdx)
      const checksums = invalid.files[0].checksums
      if (algorithm === undefined) checksums.shift()
      else checksums[0].algorithm = algorithm
      assert.equal(fileChecksumsAreValid(invalid), false)
    }
  ' "$repo/tests/fixtures/spdx-2.2.schema.json"
)
# The actual SPDX generator's output carries the font as packed, and gives
# the document and packages the required SPDX fields missing from the fixture's
# upstream license scan.
python3 -B - "$folder/$name.tar.xz" <<'PYTHON'
import hashlib
import json
import tarfile
import sys

with tarfile.open(sys.argv[1]) as tar:
    spdx = json.load(tar.extractfile("xrio-browser.spdx.json"))
    font = tar.extractfile("xrio_fonts/Fixture.ttf").read()
assert spdx["dataLicense"] == "CC0-1.0" and spdx["creationInfo"]["created"].endswith("Z")
assert spdx["creationInfo"]["creators"]
required = {"SPDXID", "name", "downloadLocation", "filesAnalyzed", "licenseDeclared", "licenseConcluded", "copyrightText"}
assert all(required <= package.keys() for package in spdx["packages"])
entry, = (entry for entry in spdx["files"] if entry["fileName"] == "./xrio_fonts/Fixture.ttf")
assert {"algorithm": "SHA1", "checksumValue": hashlib.sha1(font).hexdigest()} in entry["checksums"]
assert {"algorithm": "SHA256", "checksumValue": hashlib.sha256(font).hexdigest()} in entry["checksums"]
package, = (package for package in spdx["packages"] if package["name"] == "Xrio Browser bundled fonts")
assert package["filesAnalyzed"] and package["packageVerificationCode"]["packageVerificationCodeValue"]
assert {"spdxElementId": package["SPDXID"], "relatedSpdxElement": entry["SPDXID"], "relationshipType": "CONTAINS"} in spdx["relationships"]
PYTHON
cmp -s "$work/served" "$folder/dbip-city-lite.mmdb.gz" || die "DB-IP's file was not kept in the release's folder"
[[ $(<"$folder.mmdb") == database ]] || die "the database was not written beside the release's folder"
# The record's archive is the one release-files.sh takes into a release, and
# the record is not among the release's files.
echo no >"$folder/security"
bash "$repo/infra/release/release-files.sh" "$work" "$version" "$folder" "$work/gathered" "$work/notes.md" \
  >"$work/gathered.txt" 2>&1 || {
  cat "$work/gathered.txt" >&2
  die "release-files.sh refused what release-build.sh made"
}
cmp -s "$folder/$name.tar.xz" "$work/gathered/$name.tar.xz" || die "release-files.sh did not take the archive"
[[ ! -e $work/gathered/$name.record.json ]] || die "the record is among the release's files"
cmp "$folder/xrio-browser-$version.source.tar.xz.part1" "$work/gathered/xrio-browser-$version.source.tar.xz.part1"
[[ ! -e $work/gathered/xrio-browser-$version.source.sha256 ]] || die "the source build's checksum record is among the release's files"

# What it refuses before building: an archive or a record of this build in
# the folder already; with --location-database, a database there already;
# an output directory of the run's name that the run did not make, or that
# names another run; a run that names no folder; and a system it builds
# for no release on.
for file in "$name.tar.xz" "$name.record.json"; do
  mkdir -p "$work/other"
  touch "$work/other/$file"
  refused "$work/other/$file exists already" "a folder that holds $file" "$src" "$work/other"
  rm -r "$work/other"
done
mkdir -p "$work/other"
touch "$work/other/dbip-city-lite-2026-11.mmdb.gz"
refused "holds a location database already" "a folder with a database" --location-database "$src" "$work/other"
rm -r "$work/other"
# With --location-database, a FOLDER.mmdb that is a folder, or a link,
# which mv would put the database inside.
mkdir "$work/other.mmdb"
refused "$work/other.mmdb exists and is not a regular file" "a folder at FOLDER.mmdb" \
  --location-database "$src" "$work/other"
rmdir "$work/other.mmdb"
ln -s "$work/served" "$work/other.mmdb"
refused "$work/other.mmdb exists and is not a regular file" "a link at FOLDER.mmdb" \
  --location-database "$src" "$work/other"
rm "$work/other.mmdb"
mkdir -p "$src/out/release-unmade"
XRIO_BUILD_UNIT=unmade refused "this run did not make it" "an output directory the run did not make" \
  "$src" "$work/other"
printf 'run another\nfolder %s\nmade 2026-12-07T06:00:00Z\n' "$work/other" >"$src/out/release-unmade/XRIO_RELEASE_BUILD.txt"
XRIO_BUILD_UNIT=unmade refused "this run did not make it" "an output directory another run made" \
  "$src" "$work/other"
printf 'run unmade\nfolder %s\nmade 2026-12-07T06:00:00Z\n' "$work/elsewhere" >"$src/out/release-unmade/XRIO_RELEASE_BUILD.txt"
XRIO_BUILD_UNIT=unmade refused "this run did not make it for $work/other" \
  "an output directory the run made for another folder" "$src" "$work/other"
XRIO_BUILD_UNIT=../escape refused "is not a folder's name" "a run that names no folder" "$src" "$work/other"
refused "FOLDER is empty" "an empty folder" "$src" ""
for named in . "$work/other/.." "$work/other/./"; do
  refused "$named does not end in a folder's own name" "a folder named $named" "$src" "$named"
done
refused "usage: release-build.sh" "no folder" "$src"
mkdir -p "$work/uname"
# shellcheck disable=SC2016 # The stand-in's own text.
printf '#!/usr/bin/env bash\n[[ $1 == -s ]] && echo FreeBSD || echo amd64\n' >"$work/uname/uname"
chmod +x "$work/uname/uname"
PATH="$work/uname:$PATH" refused "no release is built on FreeBSD amd64" "another system" "$src" "$work/other"
# A Windows release is cross-compiled on Linux x64 alone, as build.sh
# --target-os win is, and --target-os names no other system.
# shellcheck disable=SC2016 # The stand-in's own text.
printf '#!/usr/bin/env bash\n[[ $1 == -s ]] && echo Darwin || echo arm64\n' >"$work/uname/uname"
PATH="$work/uname:$PATH" refused "no Windows release is built on Darwin arm64" "a Windows release on a Mac" \
  --target-os win "$src" "$work/other"
refused "--target-os takes win alone" "another target system" --target-os mac "$src" "$work/other"
refused "usage: release-build.sh" "--target-os without its system" --target-os
[[ ! -e $work/other ]] || die "a refused run made its folder"

# A Windows release, on Linux x64: its archive and record are named for
# win32-x64, the platform Node names Windows x64 as, and are refused as any
# platform's are when FOLDER holds them already, with the two options in
# either order. Then a run in the checkout given Chromium's Windows tools and
# a toolchain, both stood in for (fixtures/windows-toolchain.sh): it builds
# chrome for Windows with build.sh --target-os win in the output directory it
# makes, packs that build and records it, with the build's source captured
# for Windows. How build.sh sets up the toolchain, and what pack.py takes from
# a Windows build, are test-build-targets.sh's and test-pack.py's.
if [[ $platform == linux-x64 ]]; then
  windows_name=xrio-browser-$version-win32-x64
  for options in "--location-database --target-os win" "--target-os win --location-database"; do
    for file in "$windows_name.tar.xz" "$windows_name.record.json"; do
      mkdir -p "$work/other"
      touch "$work/other/$file"
      # shellcheck disable=SC2086 # The options, a word each.
      refused "$work/other/$file exists already" "a folder that holds the Windows $file, given $options" \
        $options "$src" "$work/other"
      rm -r "$work/other"
    done
  done
  for target in mac linux Win win64 ""; do
    refused "--target-os takes win alone" "the target system '$target'" --target-os "$target" "$src" "$work/other"
  done
  # And generated ones: any other word is refused, whatever its letters.
  letters=(a b c d e f g h i j k l m n o p q r s t u v w x y z A W N 0 1 6 4 . _ -)
  for ((case = 0; case < 40; case++)); do
    target=
    for ((length = 1 + RANDOM % 8; length > 0; length--)); do target+=${letters[RANDOM % ${#letters[@]}]}; done
    [[ $target != win ]] || continue
    refused "--target-os takes win alone" "the generated target system '$target'" --target-os "$target" "$src" "$work/other"
  done
  mkdir -p "$windows_work/home"
  # shellcheck source=fixtures/windows-toolchain.sh
  source "$here/fixtures/windows-toolchain.sh"
  windows_toolchain_stand_ins "$src" "$work/bin" "$windows_work"
  # A release build is no component build, so its binaries link Microsoft's
  # C runtime statically, and the packer needs the evidence of the three
  # libraries the build read from the toolchain, as a finding reviewed in
  # the platform's inventory. The test's inventory reviews the stand-ins'.
  root=$toolchain/vs_files/0123456789
  runtime=("VC/Tools/MSVC/14.50.35717/lib/x64/libcmt.lib" "VC/Tools/MSVC/14.50.35717/lib/x64/libvcruntime.lib"
    "Windows Kits/10/Lib/10.0.26100.0/ucrt/x64/libucrt.lib")
  runtime_paths=()
  for library in "${runtime[@]}"; do
    mkdir -p "$root/${library%/*}"
    printf 'stand-in %s\n' "${library##*/}" >"$root/$library"
    runtime_paths+=("$(printf %q "$root/$library")")
  done
  export XRIO_TEST_WINDOWS_RUNTIME="${runtime_paths[*]}"
  python3 - "$root" "$work/browser/license-inventory/win-x64.json" "${runtime[@]}" <<'PYTHON'
import hashlib, json, pathlib, sys

root, inventory, *libraries = sys.argv[1:]
digests = {name: hashlib.sha256((pathlib.Path(root) / name).read_bytes()).hexdigest() for name in libraries}
evidence = hashlib.sha256(json.dumps(digests, sort_keys=True).encode()).hexdigest()
finding = {"component": "Microsoft C runtime", "license": "Microsoft redistribution terms", "evidence": evidence,
           "proposal": "permission", "status": "pending-counsel", "counselEntry": "windows-static-microsoft-runtime"}
pathlib.Path(inventory).write_text(json.dumps({"platform": "win-x64", "findings": [finding], "declarations": []}))
PYTHON
  HOME=$windows_work/home XRIO_WIN_TOOLCHAIN=$toolchain XRIO_BUILD_UNIT=windows-release \
    built "a Windows release" --target-os win "$src" "$work/windows"
  output=out/release-windows-release
  [[ $(<"$XRIO_TEST_BUILDS") == "$output chrome" ]] ||
    die "a Windows run did not build chrome alone in the folder named after its run: $(<"$XRIO_TEST_BUILDS")"
  grep -qxF 'target_os = "win"' "$src/$output/args.gn" || die "a Windows run did not build for Windows"
  grep -qxF "target_os win" "$src/$output/XRIO_CHROME_BUILD.txt" || die "a Windows run's build record is not a Windows build's"
  [[ ! -s $mounts ]] || die "a Windows run left the toolchain mounted"
  [[ $(LC_ALL=C ls -A "$work/windows") == "$windows_name.record.json"$'\n'"$windows_name.tar.xz" ]] ||
    die "a Windows run left the release's folder holding $(LC_ALL=C ls -A "$work/windows")"
  record=$work/windows/$windows_name.record.json
  [[ $(field "$record" archive) == "$windows_name.tar.xz" ]] || die "the Windows record names another archive"
  [[ $(field "$record" sha256) == "$(sha256sum <"$work/windows/$windows_name.tar.xz" | cut -d' ' -f1)" ]] ||
    die "the Windows record gives another SHA-256 than the archive's"
  [[ $(field "$record" run) == windows-release ]] || die "the Windows record names another run"
  [[ -z $(field "$record" locationDatabase) ]] || die "the Windows record names a database the run did not download"
  [[ $(field "$record" chromeBuild) == "$(<"$src/$output/XRIO_CHROME_BUILD.txt")" ]] ||
    die "the Windows record does not hold build.sh's record of the build"
  [[ $(field "$src/$output/xrio-source-manifest.json" target) == win ]] ||
    die "the Windows build's source was not captured for Windows"
  [[ $(field "$src/$output/xrio-source-manifest.json" chromeBuild) == "$(sha256sum <"$src/$output/XRIO_CHROME_BUILD.txt" | cut -d' ' -f1)" ]] ||
    die "the source manifest does not identify the Windows build"
  tar -tJf "$work/windows/$windows_name.tar.xz" >"$work/windows-listing.txt"
  [[ $(grep -cxE '(\./)?chrome\.(exe|dll)' "$work/windows-listing.txt") == 2 ]] ||
    die "the Windows archive does not hold chrome.exe and chrome.dll: $(<"$work/windows-listing.txt")"
  [[ $(tar -xJOf "$work/windows/$windows_name.tar.xz" xrio-build.json | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).inputs)') == \
    "$(bash "$work/infra/ci-runner/browser-inputs.sh" "$work" release win)" ]] ||
    die "the Windows archive does not give a Windows build's inputs"
  # With --location-database given before or after --target-os win, a
  # Windows run downloads the database as a Linux run does: DB-IP's file in
  # FOLDER, named by the record, and the database unpacked beside FOLDER.
  number=0
  for options in "--location-database --target-os win" "--target-os win --location-database"; do
    number=$((number + 1))
    rm -f "$XRIO_TEST_SERVED"
    # shellcheck disable=SC2086 # The options, a word each.
    HOME=$windows_work/home XRIO_WIN_TOOLCHAIN=$toolchain XRIO_BUILD_UNIT=windows-database-$number \
      built "a Windows release given $options" $options "$src" "$work/windows-database-$number"
    folder_given=$work/windows-database-$number
    cmp -s "$XRIO_TEST_SERVED" "$folder_given/dbip-city-lite.mmdb.gz" ||
      die "a Windows run given $options did not keep DB-IP's file in the release's folder"
    [[ $(field "$folder_given/$windows_name.record.json" locationDatabase) == "$(sha256sum <"$folder_given/dbip-city-lite.mmdb.gz" | cut -d' ' -f1)" ]] ||
      die "the record of a Windows run given $options does not name the database it downloaded"
    [[ $(<"$folder_given.mmdb") == database ]] || die "a Windows run given $options wrote no database beside the release's folder"
  done
fi

# A run the build wrapper starts again in the same scope, as when the memory
# limit ended its build or its pack: the build fails and leaves its folder;
# the run goes on there and its pack is ended, which leaves pack.py's scratch
# folder in the run's folder and nothing in the release's; to that the test
# adds the whole archive of another build, which an ended run can leave
# there too; the run goes on again, made at the time it gave, packs anew,
# and leaves nothing but the archive and its record in the release's folder;
# and its record says so.
unit=xrio-build-20261207T060000Z-1.scope
XRIO_BUILD_UNIT=$unit XRIO_TEST_FAIL_BUILD=1 release_build "$src" "$work/retried" && die "a failed build was not a failed run"
made=$(sed -n 's/^made //p' "$src/out/release-$unit/XRIO_RELEASE_BUILD.txt")
[[ -n $made && ! -e $work/retried/$name.tar.xz ]] || die "a failed build left no folder of its run, or an archive"
XRIO_BUILD_UNIT=$unit XRIO_TEST_KILL_PACK=1 release_build "$src" "$work/retried" && die "an ended pack was not a failed run"
[[ -n $(compgen -G "$src/out/release-$unit/.packing-*") ]] || die "the ended pack left no scratch folder in the run's folder"
[[ -z $(ls -A "$work/retried") ]] || die "an ended pack left something in the release's folder: $(ls -A "$work/retried")"
printf 'an archive of another build\n' >"$src/out/release-$unit/$name.tar.xz"
rm "$XRIO_TEST_DESCRIBED"
XRIO_BUILD_UNIT=$unit built "a run started again" "$src" "$work/retried"
grep -qF "the run $unit goes on in $src/out/release-$unit, which it made at $made" "$work/log" ||
  die "it did not say it goes on in the folder it made"
[[ $(ls -A "$work/retried") == "$name.record.json"$'\n'"$name.tar.xz" ]] ||
  die "the release's folder holds more than the archive and its record: $(ls -A "$work/retried")"
check_record "$work/retried" "$unit"
[[ $(field "$work/retried/$name.record.json" outputMade) == "$made" ]] ||
  die "the record does not give the time the run made its folder"

# A run with the database that fails once it has built, as for space: it
# leaves nothing in <folder> but hidden files, and no database beside it.
failed_after_build() { # <folder> <the case> [<variable>=<value>...]
  (
    # Each a name and its value, as env takes them.
    for setting in "${@:3}"; do export "${setting?}"; done
    release_build --location-database "$src" "$1"
  ) && die "$2 passed"
  [[ -e $XRIO_TEST_BUILDS ]] || die "$2 failed before it built"
  [[ -z $(find "$1" -mindepth 1 -maxdepth 1 ! -name '.*') && ! -e $1.mmdb ]] ||
    die "$2 left more than hidden files: $(LC_ALL=C ls -A "$1" "${1%/*}")"
}
# The same command once it can succeed: <folder> holds the archive, its
# record and DB-IP's file alone, the database lies beside it, nothing
# hidden is left in either place, and the record is the run's.
passed_again() { # <folder> <the case>
  local run
  rm -f "$XRIO_TEST_DESCRIBED"
  built "$2, run again" --location-database "$src" "$1"
  [[ $(LC_ALL=C ls -A "$1") == "dbip-city-lite.mmdb.gz"$'\n'"$name.record.json"$'\n'"$name.tar.xz" ]] ||
    die "$2, run again, left the release's folder holding $(LC_ALL=C ls -A "$1")"
  [[ -z $(find "${1%/*}" -mindepth 1 -maxdepth 1 -name '.*') ]] ||
    die "$2, run again, left hidden files beside the release's folder: $(LC_ALL=C ls -A "${1%/*}")"
  run=$(sed -n 's/^out\/release-\(local-[0-9]\{8\}T[0-9]\{6\}Z-[0-9]*\) chrome$/\1/p' "$XRIO_TEST_BUILDS")
  check_record "$1" "$run"
  [[ $(<"$1.mmdb") == database ]] || die "$2, run again, wrote no database beside the release's folder"
}

# A run whose database it cannot write beside FOLDER, whose parent the
# builder cannot write into.
mkdir -p "$work/locked/release"
chmod a-w "$work/locked"
failed_after_build "$work/locked/release" "a run that could not write its database beside the folder"
chmod u+w "$work/locked"
passed_again "$work/locked/release" "a run that could not write its database beside the folder"

# A run whose archive cannot be copied into FOLDER, as when the copy to
# another filesystem runs out of space: a stand-in mv fails the move of the
# packed archive out of the run's output directory, having written part of
# it, and passes every other move to the system's.
mkdir -p "$work/fail-copy" "$work/full-copy/release"
cat >"$work/fail-copy/mv" <<EOF
#!/usr/bin/env bash
if [[ \${@: -2:1} == */out/release-*/$(printf %q "$name.tar.xz") ]]; then
  head -c 100 "\${@: -2:1}" >"\${@: -1}"
  echo "mv: error writing '\${@: -1}': No space left on device" >&2
  exit 1
fi
exec $(printf %q "$(command -v mv)") "\$@"
EOF
chmod +x "$work/fail-copy/mv"
failed_after_build "$work/full-copy/release" "a run whose archive could not be copied" PATH="$work/fail-copy:$PATH"
passed_again "$work/full-copy/release" "a run whose archive could not be copied"

# A run whose record cannot be written, as when FOLDER runs out of space: a
# stand-in python3 fails the record's writing, having written part of it,
# and passes every other run to the system's.
mkdir -p "$work/fail-record" "$work/full-record/release"
cat >"$work/fail-record/python3" <<EOF
#!/usr/bin/env bash
if [[ \${1:-} == -B && \${2:-} == - ]]; then
  for argument in "\$@"; do
    if [[ \$argument == *.record.json || \$argument == *.record.json.partial ]]; then
      printf '{"archive": ' >"\$argument"
    fi
  done
  echo "OSError: [Errno 28] No space left on device" >&2
  exit 1
fi
exec -a python3 $(printf %q "$(command -v python3)") "\$@"
EOF
chmod +x "$work/fail-record/python3"
failed_after_build "$work/full-record/release" "a run whose record could not be written" PATH="$work/fail-record:$PATH"
passed_again "$work/full-record/release" "a run whose record could not be written"

echo "release-build.sh: every case passed"
