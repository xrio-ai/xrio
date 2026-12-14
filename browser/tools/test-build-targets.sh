#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks target selection, build priority, input identity and the Windows
# toolchain's setup without compiling Chromium.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

work=$(mktemp -d)
# The Windows toolchain's fixture, apart from the checkout and the repository,
# as a build requires.
toolchain_work=$(mktemp -d)
# A case below takes away its fixture's ~/xrio's read access, which rm needs.
# Only the Windows part, which runs on Linux, makes that folder.
trap '[[ ! -d $toolchain_work/home/xrio ]] || chmod u+rwx "$toolchain_work/home/xrio" || true; rm -rf "$work" "$toolchain_work"' EXIT
cp -R "$browser_dir" "$work/browser"
# The fixture checkout pins no dependency, so none of the repository's
# patches to dependencies can apply to it. Its xrio branch is the release
# alone, so its series holds no patch: a build records only a branch that is
# its series.
find "$work/browser/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
rm -f "$work/browser/patches"/*.patch
grep '^#' "$browser_dir/patches/series" >"$work/browser/patches/series"
src=$work/src
mkdir -p "$src/chrome" "$work/bin"
: >"$work/.gclient"
version=$(pinned_version)
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' \
  "$major" "$minor" "$build" "$patch" >"$src/chrome/VERSION"
# The SDK a release builds with on macOS, as Chromium's file declares it.
mkdir -p "$src/build/config/mac"
printf '  mac_sdk_official_version = "26.5"\n' >"$src/build/config/mac/mac_sdk.gni"
git -C "$src" init -q
mkdir -p "$src/tools/licenses"
cp "$browser_dir/tools/fixtures/licenses.py" "$src/tools/licenses/licenses.py"
git -C "$src" config user.name "Build test"
git -C "$src" config user.email "test@example.invalid"
git -C "$src" add chrome/VERSION build/config/mac/mac_sdk.gni
git -C "$src" commit -q -m "Release fixture"
git -C "$src" tag "$version"
git -C "$src" switch -q -c xrio
# The release variant is optimized with profiles, which stand-ins for
# Chromium's scripts fetch, each run naming what it fetched.
python3 "$browser_dir/tools/fixtures/profiles.py" "$src" "$work/browser"
export XRIO_TEST_PROFILE_FETCHES=$work/profile-fetches.txt

# A stand-in gn, whose gen writes what the generated build reads of the
# profiles (fixtures/profiles.py).
python3 "$browser_dir/tools/fixtures/profiles.py" gn "$work/bin"
# The selected Xcode's SDK, XRIO_TEST_SDK or the release's.
cat >"$work/bin/xcrun" <<'EOF'
#!/usr/bin/env bash
[[ $* == "--sdk macosx --show-sdk-version" ]] || exit 1
echo "${XRIO_TEST_SDK:-26.5}"
EOF
chmod +x "$work/bin/xcrun"
# A process's CPU and disk priority: its niceness, and its I/O class where
# Linux has one.
priority() {
  ps -o nice= -p "$1" | tr -d ' '
  if command -v ionice >/dev/null; then ionice -p "$1"; fi
}
export -f priority
cat >"$work/bin/autoninja" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -C ]]
out=$2
shift 2
exe=
if grep -qxF 'target_os = "win"' "$out/args.gn"; then exe=.exe; fi
printf '%s\n' "$@" >"$XRIO_TEST_TARGETS"
priority $$ >"$XRIO_TEST_PRIORITY"
for target in "$@"; do
  case $target in
    chrome)
      python3 "$XRIO_TEST_LICENSE_FIXTURE" "$out"
      # For Windows, chrome.exe, which Chromium's build leaves without mode
      # bits, and chrome.dll, which it loads. On macOS, an app bundle whose
      # executable loads the framework beside it, through the link a
      # framework keeps to its current version, here one of two that hold the
      # same files; and a resource with a link to it.
      if [[ -n $exe ]]; then
        executable=$out/chrome.exe
        printf '%s\n' "${XRIO_TEST_CHROME_DLL:-browser}" >"$out/chrome.dll"
      elif [[ $(uname -s) == Darwin ]]; then
        app=$out/Chromium.app/Contents
        framework="$app/Frameworks/Chromium Framework.framework/Versions"
        mkdir -p "$app/MacOS" "$app/Resources" "$framework/1" "$framework/2"
        for number in 1 2; do
          printf '%s\n' "${XRIO_TEST_FRAMEWORK:-framework}" >"$framework/$number/Chromium Framework"
        done
        ln -sfn "${XRIO_TEST_CURRENT:-1}" "$framework/Current"
        printf 'Resource\n' >"$app/Resources/fixture.pak"
        ln -sfn fixture.pak "$app/Resources/current.pak"
        executable=$app/MacOS/Chromium
      else
        executable=$out/chrome
      fi
      printf '#!/usr/bin/env bash\nprintf "Chromium %%s\\n" "%s"\n' "$XRIO_TEST_VERSION" >"$executable"
      if [[ -z $exe ]]; then chmod +x "$executable"; fi
      ;;
    xrio/common:xrio_persona_validator_fixture)
      : >"$out/xrio_persona_validator_fixture$exe"
      ;;
    chrome/installer/mac:copies)
      # Chromium's packaging folder: a signing script and an entitlements
      # file. Like ninja, it leaves whatever else is in the folder.
      [[ ${XRIO_TEST_PACKAGING:-} != missing ]] || continue
      packaging="$out/Chromium Packaging"
      mkdir -p "$packaging/signing"
      printf '%s\n' "${XRIO_TEST_PACKAGING:-signing}" >"$packaging/signing/pipeline.py"
      printf 'Entitlements\n' >"$packaging/app-entitlements.plist"
      ;;
    *_unittests)
      [[ ${XRIO_TEST_NATIVE_MODE:-} != missing ]] || continue
      printf '#!/usr/bin/env bash\nexit 0\n' >"$out/$target$exe"
      if [[ ${XRIO_TEST_NATIVE_MODE:-} != not-executable && -z $exe ]]; then chmod +x "$out/$target$exe"; fi
      ;;
  esac
done
if [[ -n ${XRIO_TEST_CHANGE_INPUTS:-} ]]; then
  echo '# Changed during compilation' >>"$XRIO_TEST_CHANGE_INPUTS"
fi
[[ ${XRIO_TEST_FAIL_BUILD:-false} == false ]]
EOF
chmod +x "$work/bin/gn" "$work/bin/autoninja"
export XRIO_TEST_LICENSE_FIXTURE="$src/tools/licenses/licenses.py"
export PATH="$work/bin:$PATH"
# One font, already downloaded into the font cache, in place of the real
# list, which would be downloaded. Beside it, another run's unfinished file
# under the name every run once wrote, a directory so that nothing can write
# over it: this run must write a file of its own.
printf 'Font fixture\n' >"$work/Fixture.ttf"
font_sha256=$(sha256sum <"$work/Fixture.ttf" | cut -d' ' -f1)
printf 'Fixture.ttf %s https://example.invalid/Fixture.ttf\n' "$font_sha256" >"$work/browser/fonts/sources.txt"
mkdir -p "$work/font-cache/files/$font_sha256.part" "$work/font-cache/downloads"
cp "$work/Fixture.ttf" "$work/font-cache/downloads/$(printf %s https://example.invalid/Fixture.ttf | sha256sum | cut -c1-32)"
export XRIO_FONT_CACHE=$work/font-cache
export XRIO_TEST_TARGETS="$work/targets.txt" XRIO_TEST_VERSION="$version"
export XRIO_TEST_PRIORITY="$work/priority.txt"
unset XRIO_BUILD_JOBS

# The input identity of a variant, for the host's system or the one given.
hash_variant() {
  # shellcheck disable=SC2016 # Expanded by the inner shell.
  bash -c 'source "$1"; browser_input_hash "$2" "$3"' bash "$work/browser/tools/common.sh" "$1" "${2:-}"
}

# A directory's checksum, as build.sh's record takes it.
hash_directory() {
  # shellcheck disable=SC2016 # Expanded by the inner shell.
  bash -c 'source "$1"; directory_sha256 "$2"' bash "$work/browser/tools/common.sh" "$1"
}

check_chrome_record() {
  local variant=$1 identity
  if building_for_mac; then
    identity="chrome_app $(hash_directory "$src/out/xrio-$variant/Chromium.app")"
    if [[ $variant == release ]]; then
      identity+=$'\n'"chrome_packaging $(hash_directory "$src/out/xrio-$variant/Chromium Packaging")"
    fi
  else
    identity="chrome $(sha256sum <"$src/out/xrio-$variant/chrome" | cut -d' ' -f1)"
  fi
  {
    echo "inputs $(hash_variant "$variant")"
    echo "variant $variant"
    echo "source $(git -C "$src" rev-parse HEAD)"
    echo "notices $(sha256sum <"$src/out/xrio-$variant/gen/components/resources/about_credits.html" | cut -d' ' -f1)"
    echo "spdx $(sha256sum <"$src/out/xrio-$variant/xrio-browser.spdx.json" | cut -d' ' -f1)"
    echo "$identity"
  } >"$work/chrome-expected.txt"
  diff -u "$work/chrome-expected.txt" "$src/out/xrio-$variant/XRIO_CHROME_BUILD.txt"
}

check_native_record() {
  local variant=$1 binary
  shift
  {
    echo "inputs $(hash_variant "$variant")"
    echo "variant $variant"
    echo "source $(git -C "$src" rev-parse HEAD)"
    for binary in "$@"; do
      echo "$binary $(sha256sum <"$src/out/xrio-$variant/$binary" | cut -d' ' -f1)"
    done
  } >"$work/native-expected.txt"
  diff -u "$work/native-expected.txt" "$src/out/xrio-$variant/XRIO_NATIVE_TESTS_BUILD.txt"
}

# The build must run at this test's own priority. At niceness 19, or in the
# idle I/O class, a build that lowered its own would look the same.
(( $(ps -o nice= -p $$) < 19 )) || die "run this test below niceness 19, where a lowered build priority would show"
if command -v ionice >/dev/null && [[ $(ionice -p $$) == idle ]]; then
  die "run this test above the idle I/O class, where a lowered build priority would show"
fi
priority $$ >"$work/priority-expected.txt"
for variant in release dcheck; do
  rm -f "$XRIO_TEST_PROFILE_FETCHES"
  "$work/browser/tools/build.sh" "$src" "$variant" >"$work/build.log" 2>&1 || {
    cat "$work/build.log" >&2
    exit 1
  }
  # Only the release build is optimized with profiles: this system's and V8's.
  if [[ $variant == release ]]; then
    if building_for_mac; then system_profile=mac-arm; else system_profile=linux; fi
    printf '%s\nv8\n' "$system_profile" | diff -u - "$XRIO_TEST_PROFILE_FETCHES" ||
      die "the release build did not fetch its profiles"
  else
    [[ ! -e $XRIO_TEST_PROFILE_FETCHES ]] || die "the $variant build fetched profiles"
  fi
  printf '%s\n' chrome xrio/common:xrio_persona_validator_fixture content_unittests >"$work/expected.txt"
  # On macOS, a release build of chrome also builds its packaging folder.
  if building_for_mac && [[ $variant == release ]]; then echo chrome/installer/mac:copies >>"$work/expected.txt"; fi
  diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS"
  test -f "$src/out/xrio-$variant/XRIO_PERSONA_VALIDATOR_BUILD.txt"
  check_chrome_record "$variant"
  check_native_record "$variant" content_unittests
  cmp -s "$work/Fixture.ttf" "$src/out/xrio-$variant/xrio_fonts/Fixture.ttf" || die "the build did not install its fonts"
  cmp -s "$work/Fixture.ttf" "$work/font-cache/files/$font_sha256" || die "the build did not cache its fonts"
  [[ -d $work/font-cache/files/$font_sha256.part && -z $(compgen -G "$work/font-cache/files/$font_sha256.??????") ]] ||
    die "the build wrote over another run's file or left its own"
  diff -u "$work/priority-expected.txt" "$XRIO_TEST_PRIORITY" || die "the build ran at a lower priority than it was started with"
done

# A build of a commit the series does not hold, as a trial of changes not yet
# exported has, still compiles, but writes no record and removes the ones before
# it, since staging, an ASan run and packing take a build by its record. It
# says so before it compiles and again at its end.
echo "A change no patch holds." >"$src/unexported.txt"
git -C "$src" add unexported.txt
git -C "$src" commit -q -m "An unexported change"
"$work/browser/tools/build.sh" "$src" release >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
printf '%s\n' chrome xrio/common:xrio_persona_validator_fixture content_unittests >"$work/expected.txt"
if building_for_mac; then echo chrome/installer/mac:copies >>"$work/expected.txt"; fi
diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS" || die "a build of an unexported commit did not compile"
for record in XRIO_CHROME_BUILD.txt XRIO_PERSONA_VALIDATOR_BUILD.txt XRIO_NATIVE_TESTS_BUILD.txt; do
  [[ ! -e $src/out/xrio-release/$record ]] || die "a build of an unexported commit left $record"
done
unrecorded="not recorded: the xrio branches are not the series of browser/patches (patches src)"
said=$(grep -nF "$unrecorded" "$work/build.log" | cut -d: -f1 | tr '\n' ' ')
compiled=$(grep -n '^== .* building ' "$work/build.log" | cut -d: -f1)
read -r before_compiling at_end extra <<<"$said"
[[ -n ${at_end:-} && -z ${extra:-} && $before_compiling -lt $compiled && $at_end -gt $compiled ]] ||
  { cat "$work/build.log" >&2; die "a build of an unexported commit did not say so once before compiling and once at its end"; }
git -C "$src" reset -q --hard HEAD~1
"$work/browser/tools/build.sh" "$src" release >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
! grep -qF "not recorded" "$work/build.log" || die "a build of the series said it was not recorded"
test -f "$src/out/xrio-release/XRIO_PERSONA_VALIDATOR_BUILD.txt"
check_chrome_record release
check_native_record release content_unittests

# check-build-records.sh names each record of a build that differs from what
# the directory and the checkout would record now, and exits 3 for any.
# records_say STATUS LINE...: it exits with STATUS, printing the inputs' line
# and then exactly the LINEs.
records_say() {
  local expected_status=$1 status=0 output inputs
  shift
  output=$("$work/browser/tools/check-build-records.sh" "$src" release 2>&1) || status=$?
  inputs=$(hash_variant release)
  printf 'inputs %s %s\n' "$inputs" "${records_built:-$inputs}" >"$work/records-expected.txt"
  if (( $# )); then printf '%s\n' "$@" >>"$work/records-expected.txt"; fi
  if [[ $status != "$expected_status" ]] || ! diff -u "$work/records-expected.txt" - <<<"$output"; then
    die "check-build-records.sh exited $status, printing: $output"
  fi
}
release_out=$src/out/xrio-release
records_say 0
chrome_file=$(chrome_executable "$release_out")
cp -p "$chrome_file" "$work/chrome-before"
echo "Another browser." >>"$chrome_file"
records_say 3 chrome
cp -p "$work/chrome-before" "$chrome_file"
mv "$release_out/content_unittests" "$work/content_unittests-before"
records_say 3 'native tests'
mv "$work/content_unittests-before" "$release_out/content_unittests"
mv "$release_out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$work/persona-record-before"
records_say 3 'Persona validator'
mv "$work/persona-record-before" "$release_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
echo "// A change not yet built." >>"$src/xrio/common/persona.h"
records_say 3 src/xrio
cp "$work/browser/xrio/common/persona.h" "$src/xrio/common/persona.h"
# An input changed in the directory, as a new patch would: every record names
# the inputs before it, and the copy of browser/xrio still matches.
records_built=$(hash_variant release)
cp "$work/browser/unit_tests.txt" "$work/unit_tests-before.txt"
echo "# A line that changes the inputs." >>"$work/browser/unit_tests.txt"
records_say 3 chrome 'native tests' 'Persona validator'
cp "$work/unit_tests-before.txt" "$work/browser/unit_tests.txt"
records_built=''
records_say 0
mv "$release_out/XRIO_CHROME_BUILD.txt" "$work/chrome-record-before"
records_built=unrecorded
records_say 3 chrome
records_built=''
mv "$work/chrome-record-before" "$release_out/XRIO_CHROME_BUILD.txt"
if "$work/browser/tools/check-build-records.sh" "$src" common >"$work/records.log" 2>&1; then
  die "check-build-records.sh took a variant that is none"
fi
grep -qF "no build variant 'common'" "$work/records.log" || { cat "$work/records.log" >&2; die "the variant that is none was refused for another reason"; }
# A missing file of the copy of our code differs; one that is there but
# cannot be read is a failure to read, never a difference that would send a
# caller to build again. So is a record that cannot be read.
records_fail() {
  local status=0
  "$work/browser/tools/check-build-records.sh" "$src" release >"$work/records.log" 2>&1 || status=$?
  if (( status == 0 || status == 3 )) || ! grep -qF "$1" "$work/records.log"; then
    cat "$work/records.log" >&2
    die "check-build-records.sh exited $status where it could not read: $1"
  fi
}
copied_header=$src/xrio/common/persona.h
rm "$copied_header"
records_say 3 src/xrio
cp -p "$work/browser/xrio/common/persona.h" "$copied_header"
records_say 0
chmod 000 "$copied_header"
if [[ -r $copied_header ]]; then
  echo "skipped: an unreadable file, which this user reads all the same"
else
  records_fail "cannot be read"
  chmod 000 "$release_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
  chmod u+r "$copied_header"
  records_fail "XRIO_PERSONA_VALIDATOR_BUILD.txt cannot be read"
  chmod u+r "$release_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
fi
rm -f "$copied_header"
cp -p "$work/browser/xrio/common/persona.h" "$copied_header"
records_say 0
# The same checkout through a path with a space in it, each of whose files
# is read whole.
ln -s "$work" "$work/a checkout"
status=0
"$work/browser/tools/check-build-records.sh" "$work/a checkout/src" release >"$work/records.log" 2>&1 || status=$?
(( status == 0 )) || { cat "$work/records.log" >&2; die "check-build-records.sh exited $status for a checkout under a path with a space"; }
rm "$work/a checkout"
# On macOS, chrome's record names the packaging folder beside the app too.
if building_for_mac; then
  packaging=$(mac_packaging_folder "$release_out")
  mv "$packaging" "$work/packaging-before"
  records_say 3 chrome
  mv "$work/packaging-before" "$packaging"
  records_say 0
fi
# A file that is there and readable whose checksum cannot be read, as a
# directory in the Persona fixture's place: a failure, not a difference.
mv "$release_out/xrio_persona_validator_fixture" "$work/validator-before"
mkdir "$release_out/xrio_persona_validator_fixture"
records_fail "XRIO_PERSONA_VALIDATOR_BUILD.txt cannot be written again"
rmdir "$release_out/xrio_persona_validator_fixture"
mv "$work/validator-before" "$release_out/xrio_persona_validator_fixture"
mv "$release_out/content_unittests" "$work/content_unittests-before"
mkdir "$release_out/content_unittests"
records_fail "XRIO_NATIVE_TESTS_BUILD.txt cannot be written again"
rmdir "$release_out/content_unittests"
mv "$work/content_unittests-before" "$release_out/content_unittests"

# A directory at a record's path is a read error, distinct from a missing
# record, which above reports the part that needs rebuilding.
for record in XRIO_PERSONA_VALIDATOR_BUILD.txt XRIO_NATIVE_TESTS_BUILD.txt; do
  mv "$release_out/$record" "$work/record-before"
  mkdir "$release_out/$record"
  records_fail "$record cannot be read"
  rmdir "$release_out/$record"
  mv "$work/record-before" "$release_out/$record"
done

# --out names the output folder in out/, by its name alone: a path, a name
# that starts with a dot or a dash, or none, is refused before anything is
# written.
for name in ../elsewhere nested/out .hidden -dash ""; do
  if "$work/browser/tools/build.sh" --out "$name" "$src" dcheck >"$work/build.log" 2>&1; then
    die "--out $name was taken"
  fi
  grep -qF "takes a folder's name in out/" "$work/build.log" || { cat "$work/build.log" >&2; die "--out $name refused for another reason"; }
done
[[ ! -e $src/elsewhere && ! -e $src/out/nested && ! -e $src/out/.hidden && ! -e $src/out/-dash ]] ||
  die "a refused --out made a folder"
"$work/browser/tools/build.sh" --gen-only --out xrio-named "$src" dcheck >"$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  die "--out xrio-named was refused"
}
[[ -f $src/out/xrio-named/args.gn ]] || die "--out xrio-named did not write the settings in out/xrio-named"
rm -r "$src/out/xrio-named"

# The build must read exactly the profiles the settings took and the list
# checked. Refused: a build that reads a profile its settings do not take, as
# Chromium's default would give any official variant, or V8's would; and a
# release build whose list checked another V8 file than the one it reads.
refused_build() {
  local why=$1
  shift
  if "$@" >"$work/build.log" 2>&1; then die "$why passed"; fi
  grep -qF "the build reads the profiles" "$work/build.log" || {
    cat "$work/build.log" >&2
    die "$why failed for another reason"
  }
}
linux_profile=$(<"$src/chrome/build/linux.pgo.txt")
XRIO_TEST_NINJA="cflags = -fprofile-use=../../chrome/build/pgo_profiles/$linux_profile" refused_build \
  "a DCHECK build that reads Chromium's profile" "$work/browser/tools/build.sh" --gen-only "$src" dcheck
XRIO_TEST_NINJA="args = --turbo-profiling-input ../../v8/tools/builtins-pgo/profiles/x64.profile" refused_build \
  "a DCHECK build that reads V8's profile" "$work/browser/tools/build.sh" --gen-only "$src" dcheck
cp "$work/browser/optimization_profiles.txt" "$work/profiles.saved"
cp "$src/v8/tools/builtins-pgo/profiles/x64.profile" "$src/v8/tools/builtins-pgo/profiles/x86.profile"
sed -i.old 's/^v8 x64\.profile /v8 x86.profile /' "$work/browser/optimization_profiles.txt"
refused_build "a release build whose list checked another V8 file than it reads" \
  "$work/browser/tools/build.sh" --gen-only "$src" release
mv "$work/profiles.saved" "$work/browser/optimization_profiles.txt"
rm "$src/v8/tools/builtins-pgo/profiles/x86.profile" "$work/browser/optimization_profiles.txt.old"
"$work/browser/tools/build.sh" --gen-only "$src" release >"$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  die "a release build that reads the profiles it checked was refused"
}
# A ninja file an earlier build left, which build.ninja no longer reaches,
# names a profile this build does not read, and does not count.
printf 'cflags = -fprofile-use=../../chrome/build/pgo_profiles/chrome-linux-earlier.profdata\n' \
  >"$src/out/xrio-dcheck/obj/left-by-an-earlier-build.ninja"
"$work/browser/tools/build.sh" --gen-only "$src" dcheck >"$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  die "a ninja file the build no longer reads refused it"
}
rm "$src/out/xrio-dcheck/obj/left-by-an-earlier-build.ninja"
# Widevine support is Linux x64's alone. The settings fixture turns it on by
# a line in common.gn, which every build reads, or, given "default", as a
# default of Chromium's or of a patch would, with no line in browser/args.
widevine_on() {
  cp "$work/browser/args/common.gn" "$work/common.gn.saved"
  grep -v '^enable_widevine = ' "$work/common.gn.saved" >"$work/browser/args/common.gn" || true
  if [[ ${1:-} == default ]]; then
    export XRIO_TEST_WIDEVINE_DEFAULT=true
  else
    echo 'enable_widevine = true' >>"$work/browser/args/common.gn"
  fi
}
widevine_restore() {
  mv "$work/common.gn.saved" "$work/browser/args/common.gn"
  unset XRIO_TEST_WIDEVINE_DEFAULT
}
# Fails unless a build with Widevine support on is refused as one for the
# system and processor given, on a host with the processor given third, or the
# second where none is.
widevine_refused() {
  local system=$1 cpu=$2 host=${3:-$2}
  if XRIO_TEST_HOST_CPU=$host "$work/browser/tools/build.sh" --gen-only "$src" dcheck >"$work/build.log" 2>&1; then
    die "a $system $cpu build with Widevine support on was not refused"
  fi
  grep -qF "the $system $cpu build has Widevine support on: only Linux x64 builds may have it" "$work/build.log" || {
    cat "$work/build.log" >&2
    die "a $system $cpu build with Widevine support on failed for another reason"
  }
}
# A Linux x64 build may have it on, and a Linux arm64 build may not, each built
# for the host's processor, as a Linux build is. The macOS and Windows cases
# are below, with the builds for those systems.
if [[ $(host_system) == linux ]]; then
  for way in setting default; do
    widevine_on "$way"
    XRIO_TEST_HOST_CPU=x64 "$work/browser/tools/build.sh" --gen-only "$src" dcheck >"$work/build.log" 2>&1 || {
      cat "$work/build.log" >&2
      die "a Linux x64 build with Widevine support on by its $way was refused"
    }
    widevine_refused linux arm64
    widevine_restore
  done
  # The system and processor are GN's, not the host's or the script's: a
  # build that names arm64 on an x64 host is refused, and so is one whose
  # settings name Windows though the script was not asked for it.
  widevine_on
  echo 'target_cpu = "arm64"' >>"$work/browser/args/common.gn"
  widevine_refused linux arm64 x64
  widevine_restore
  widevine_on
  echo 'target_os = "win"' >>"$work/browser/args/common.gn"
  widevine_refused win x64
  widevine_restore
fi
# GN escapes each byte of a character outside ASCII apart, so a ninja file can
# hold bytes that are not UTF-8, as a crate's author's name does in Chromium's
# own: in a UTF-8 locale, macOS's awk and sed stop at them, sed where the path
# does not start with ../../, and GNU grep drops a line that holds them. Read:
# such a line in a file build.ninja reaches, and a profile of the builder's
# own in the output folder whose name holds them, which is left to the
# builder. Refused: a profile in Chromium's profile folder whose name holds
# them, which no setting took.
[[ $(LC_ALL=C.UTF-8 locale charmap) == UTF-8 ]] || die "this system has no locale C.UTF-8, which the build's reading of bytes that are not UTF-8 is checked in"
release_out=$src/out/xrio-release
dcheck_out=$src/out/xrio-dcheck
for out in "$release_out" "$dcheck_out"; do
  cp "$out/build.ninja" "$out/build.ninja.saved"
  echo 'subninja obj/escaped.ninja' >>"$out/build.ninja"
done
read_escaped() {
  LC_ALL=C.UTF-8 "$work/browser/tools/build.sh" --gen-only "$src" release >"$work/build.log" 2>&1 || {
    cat "$work/build.log" >&2
    die "a release build was refused for $1"
  }
}
printf 'rustenv = CARGO_PKG_AUTHORS=Volker\\$ Str\\\303\\\266bel\n' >"$release_out/obj/escaped.ninja"
read_escaped "a generated file that holds bytes that are not UTF-8"
printf 'cflags = -fprofile-use=Str\\\303\\\266bel.profdata\n' >"$release_out/obj/escaped.ninja"
read_escaped "a profile of the builder's own whose name holds bytes that are not UTF-8"
printf 'cflags = -fprofile-use=../../chrome/build/pgo_profiles/Str\\\303\\\266bel.profdata\n' >"$dcheck_out/obj/escaped.ninja"
LC_ALL=C.UTF-8 refused_build "a DCHECK build that reads a profile whose name holds bytes that are not UTF-8" \
  "$work/browser/tools/build.sh" --gen-only "$src" dcheck
for out in "$release_out" "$dcheck_out"; do
  mv "$out/build.ninja.saved" "$out/build.ninja"
  rm "$out/obj/escaped.ninja"
done

# What a build does on macOS, on every system: a stand-in uname says the build
# runs there, on an arm64 Mac, and stand-ins for sha256sum and readlink cannot
# read a file or link of the bundle or the packaging folder whose path ends as
# XRIO_TEST_UNREADABLE says.
mkdir "$work/macos"
cat >"$work/macos/uname" <<EOF
#!/usr/bin/env bash
case \$* in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) exec "$(command -v uname)" "\$@" ;;
esac
EOF
for tool in sha256sum readlink; do
  cat >"$work/macos/$tool" <<EOF
#!/usr/bin/env bash
for argument; do
  if [[ -n \${XRIO_TEST_UNREADABLE:-} && \$argument == *"\$XRIO_TEST_UNREADABLE" ]]; then
    echo "$tool: \$argument: Permission denied" >&2
    exit 1
  fi
done
exec "$(command -v "$tool")" "\$@"
EOF
done
chmod +x "$work/macos"/*
(
  export PATH="$work/macos:$PATH"
  # A macOS build with Widevine support on is refused.
  for way in setting default; do
    widevine_on "$way"
    widevine_refused mac arm64
    widevine_restore
  done
  record=$src/out/xrio-release/XRIO_CHROME_BUILD.txt
  build_chrome() { "$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1; }
  packaging="$src/out/xrio-release/Chromium Packaging"
  # A file an earlier build left in the packaging folder, which this build's
  # copies do not name.
  mkdir -p "$packaging/signing"
  printf 'Earlier\n' >"$packaging/signing/earlier.py"
  build_chrome || { cat "$work/build.log" >&2; exit 1; }
  # Chromium's packaging folder, which the release's signing reads, is built
  # with the browser on macOS, and recorded with it.
  printf '%s\n' chrome chrome/installer/mac:copies | diff -u - "$XRIO_TEST_TARGETS" ||
    die "a build of chrome on macOS did not build its packaging folder"
  check_chrome_record release
# A failed scan must not leave a packable record from the earlier build.
if XRIO_TEST_FAIL_LICENSE_SCAN=true "$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1; then
  die "a build with a failed SPDX scan succeeded"
fi
grep -qF "fixture license scan failed" "$work/build.log"
[[ ! -e $src/out/xrio-release/XRIO_CHROME_BUILD.txt ]]
"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
  [[ $(tail -n 2 "$record" | cut -d' ' -f1) == $'chrome_app\nchrome_packaging' ]] ||
    die "a build on macOS did not record its app bundle and its packaging folder"
  [[ ! -e $packaging/signing/earlier.py ]] || die "a file an earlier build left in the packaging folder was kept"
  # The browser's code is in the bundle's framework, not in its executable,
  # and the framework's current version is a link: a change to either alone
  # changes the record.
  before=$(grep '^chrome_app ' "$record")
  XRIO_TEST_FRAMEWORK=changed build_chrome || { cat "$work/build.log" >&2; exit 1; }
  check_chrome_record release
  [[ $(grep '^chrome_app ' "$record") != "$before" ]] || die "a change to the app bundle's framework left the browser's record as it was"
  XRIO_TEST_CURRENT=2 build_chrome || { cat "$work/build.log" >&2; exit 1; }
  check_chrome_record release
  [[ $(grep '^chrome_app ' "$record") != "$before" ]] || die "a link moved in the app bundle left the browser's record as it was"
  # A change to a signing script alone changes the record too.
  before=$(grep '^chrome_packaging ' "$record")
  XRIO_TEST_PACKAGING=changed build_chrome || { cat "$work/build.log" >&2; exit 1; }
  check_chrome_record release
  [[ $(grep '^chrome_packaging ' "$record") != "$before" ]] || die "a change to the packaging folder left the browser's record as it was"
  # A build that made no packaging folder leaves no record.
  if XRIO_TEST_PACKAGING=missing build_chrome; then
    die "a build on macOS that made no packaging folder succeeded"
  fi
  grep -qF "the build produced no Chromium Packaging folder" "$work/build.log" ||
    { cat "$work/build.log" >&2; die "a missing packaging folder was not reported"; }
  [[ ! -e $record ]] || die "a build on macOS that made no packaging folder wrote the browser's record"
  # A build of other targets neither builds the packaging folder nor removes
  # it.
  build_chrome || { cat "$work/build.log" >&2; exit 1; }
  "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
  printf '%s\n' content_unittests | diff -u - "$XRIO_TEST_TARGETS" ||
    die "a build on macOS of other targets than chrome built the packaging folder"
  [[ -f $packaging/signing/pipeline.py ]] || die "a build on macOS of other targets than chrome removed the packaging folder"
  # Only a release build is packed and signed, so a build of chrome of
  # another variant asks for no packaging folder, whose tools need not
  # compile under its settings, and its record names the app alone, as
  # check-build-records.sh reads it.
  for variant in dcheck asan; do
    "$work/browser/tools/build.sh" "$src" "$variant" >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
    printf '%s\n' chrome xrio/common:xrio_persona_validator_fixture content_unittests | diff -u - "$XRIO_TEST_TARGETS" ||
      die "a $variant build of chrome on macOS asked for the packaging folder"
    [[ ! -e $src/out/xrio-$variant/Chromium\ Packaging ]] || die "a $variant build of chrome on macOS built the packaging folder"
    check_chrome_record "$variant"
    "$work/browser/tools/check-build-records.sh" "$src" "$variant" >"$work/records.log" 2>&1 ||
      { cat "$work/records.log" >&2; die "check-build-records.sh took a $variant build on macOS for another"; }
  done
  # A file or link of the bundle, or a file of the packaging folder, that
  # cannot be read leaves no record.
  for unreadable in /fixture.pak /current.pak /pipeline.py; do
    if XRIO_TEST_UNREADABLE=$unreadable build_chrome; then
      die "a build whose bundle or packaging folder has a file or link it cannot read ($unreadable) succeeded"
    fi
    grep -qF "Permission denied" "$work/build.log" || { cat "$work/build.log" >&2; die "the unreadable $unreadable was not read"; }
    [[ ! -e $record ]] || die "a build whose bundle or packaging folder has a file or link it cannot read ($unreadable) wrote the browser's record"
  done
  # An Xcode whose SDK is not the release's stops the build before it
  # compiles.
  rm -f "$XRIO_TEST_TARGETS"
  if XRIO_TEST_SDK=27.2 build_chrome; then
    die "a build with another macOS SDK than the release's succeeded"
  fi
  grep -qF "the selected Xcode's macOS SDK is 27.2, and $version builds with 26.5" "$work/build.log" ||
    { cat "$work/build.log" >&2; die "another macOS SDK was not reported"; }
  [[ ! -e $XRIO_TEST_TARGETS ]] || die "a build with another macOS SDK compiled"
  # XRIO_MAC_SDK lets a build take the SDK it names, and only that one.
  if XRIO_TEST_SDK=27.2 XRIO_MAC_SDK=27.1 build_chrome; then
    die "a build with an SDK other than the one XRIO_MAC_SDK names succeeded"
  fi
  [[ ! -e $XRIO_TEST_TARGETS ]] || die "a build with an SDK other than the one XRIO_MAC_SDK names compiled"
  XRIO_TEST_SDK=27.2 XRIO_MAC_SDK=27.2 build_chrome || { cat "$work/build.log" >&2; die "a build with the SDK XRIO_MAC_SDK names was refused"; }
  grep -qF "== building with macOS SDK 27.2 in place of 26.5, the official one, as XRIO_MAC_SDK asks" "$work/build.log" ||
    { cat "$work/build.log" >&2; die "a build with the SDK XRIO_MAC_SDK names did not say so"; }
  rm -f "$XRIO_TEST_TARGETS"
  # A Windows build is cross-compiled on Linux only.
  if XRIO_WIN_TOOLCHAIN=/nonexistent "$work/browser/tools/build.sh" --target-os win "$src" release chrome >"$work/build.log" 2>&1; then
    die "a Windows build on macOS was not refused"
  fi
  grep -qF "a Windows build is cross-compiled on Linux only" "$work/build.log" ||
    { cat "$work/build.log" >&2; die "a Windows build on macOS was not refused for its host"; }
  [[ ! -e $XRIO_TEST_TARGETS ]] || die "a Windows build on macOS compiled"
)

# A font the list no longer names is removed, and one whose checksum differs
# from the list's stops the build before it compiles.
touch "$src/out/xrio-release/xrio_fonts/Unlisted.ttf"
"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/xrio_fonts/Unlisted.ttf ]] || die "a font the list does not name was kept"
cp "$work/browser/fonts/sources.txt" "$work/sources.txt"
printf 'Other.ttf %064d https://example.invalid/Other.ttf\n' 0 >>"$work/browser/fonts/sources.txt"
mkdir -p "$work/font-cache/downloads"
printf 'Not the listed font\n' >"$work/font-cache/downloads/$(printf %s https://example.invalid/Other.ttf | sha256sum | cut -c1-32)"
rm -f "$XRIO_TEST_TARGETS"
if "$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1; then
  die "a font with the wrong checksum was installed"
fi
grep -qF "Other.ttf from https://example.invalid/Other.ttf does not have the checksum" "$work/build.log" ||
  { cat "$work/build.log" >&2; die "the checksum failure was not reported"; }
[[ ! -e $work/font-cache/downloads/$(printf %s https://example.invalid/Other.ttf | sha256sum | cut -c1-32) ]] ||
  die "a download without the listed font stayed in the cache"
[[ ! -e $XRIO_TEST_TARGETS && ! -e $src/out/xrio-release/xrio_fonts/Other.ttf ]] ||
  die "a build with a font of the wrong checksum compiled or installed it"
# A download that is not a valid archive is removed too, so that the next
# run fetches it again.
cp "$work/sources.txt" "$work/browser/fonts/sources.txt"
printf 'Packed.ttf %064d https://example.invalid/Packed.zip Packed.ttf\n' 0 >>"$work/browser/fonts/sources.txt"
packed=$work/font-cache/downloads/$(printf %s https://example.invalid/Packed.zip | sha256sum | cut -c1-32)
printf 'Not an archive\n' >"$packed"
if "$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1; then
  die "a font from a download that is not an archive was installed"
fi
grep -qF "https://example.invalid/Packed.zip has no Packed.ttf, or is not a valid archive" "$work/build.log" ||
  { cat "$work/build.log" >&2; die "the invalid archive was not reported"; }
[[ ! -e $packed ]] || die "a download that is not an archive stayed in the cache"
# A Linux font set's files install below its directory, laid out as listed:
# a file of a Debian package's data archive, and a file beside sources.txt.
# The packaged file's name holds brackets, as variable fonts' names do, beside
# a file that the name, read as a pattern, would match instead.
packaged='Packaged[wght].ttf'
mkdir -p "$work/deb/usr/share/fonts/truetype/fixture"
printf 'Packaged font\n' >"$work/deb/usr/share/fonts/truetype/fixture/$packaged"
printf 'Another font\n' >"$work/deb/usr/share/fonts/truetype/fixture/Packagedw.ttf"
tar -C "$work/deb" -cJf "$work/data.tar.xz" ./usr
printf '2.0\n' >"$work/debian-binary"
# S writes no symbol table, which a package has none of: macOS's ar puts one
# first in the BSD format, and then cannot read the archive's members back.
(cd "$work" && ar rcS fixture.deb debian-binary data.tar.xz)
cp "$work/fixture.deb" "$work/font-cache/downloads/$(printf %s https://example.invalid/fixture.deb | sha256sum | cut -c1-32)"
printf 'Set configuration\n' >"$work/browser/fonts/fixture.fonts.conf"
cp "$work/sources.txt" "$work/browser/fonts/sources.txt"
printf 'fixture-1/usr/share/fonts/truetype/fixture/%s %s https://example.invalid/fixture.deb %s\n' "$packaged" \
  "$(sha256sum <"$work/deb/usr/share/fonts/truetype/fixture/$packaged" | cut -d' ' -f1)" \
  "./usr/share/fonts/truetype/fixture/$packaged" >>"$work/browser/fonts/sources.txt"
printf 'fixture-1/etc/fonts/fonts.conf %s file:fixture.fonts.conf\n' \
  "$(sha256sum <"$work/browser/fonts/fixture.fonts.conf" | cut -d' ' -f1)" >>"$work/browser/fonts/sources.txt"
# Ubuntu's packages compress their data with zstd. The build host has it and
# the CI runner does not, so a file from such a package is checked where
# zstd is installed.
if command -v zstd >/dev/null; then
  mkdir -p "$work/deb-zst/usr/share/fonts/truetype/fixture"
  printf 'Font from a zstd package\n' >"$work/deb-zst/usr/share/fonts/truetype/fixture/Zstd.ttf"
  tar -C "$work/deb-zst" -cf - ./usr | zstd -q -o "$work/data.tar.zst"
  (cd "$work" && ar rcS fixture-zst.deb debian-binary data.tar.zst)
  cp "$work/fixture-zst.deb" \
    "$work/font-cache/downloads/$(printf %s https://example.invalid/fixture-zst.deb | sha256sum | cut -c1-32)"
  printf 'fixture-1/usr/share/fonts/truetype/fixture/Zstd.ttf %s https://example.invalid/fixture-zst.deb %s\n' \
    "$(sha256sum <"$work/deb-zst/usr/share/fonts/truetype/fixture/Zstd.ttf" | cut -d' ' -f1)" \
    ./usr/share/fonts/truetype/fixture/Zstd.ttf >>"$work/browser/fonts/sources.txt"
fi
"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
cmp -s "$work/deb/usr/share/fonts/truetype/fixture/$packaged" \
  "$src/out/xrio-release/xrio_fonts/fixture-1/usr/share/fonts/truetype/fixture/$packaged" ||
  die "the build did not install a font set's packaged file"
if command -v zstd >/dev/null; then
  cmp -s "$work/deb-zst/usr/share/fonts/truetype/fixture/Zstd.ttf" \
    "$src/out/xrio-release/xrio_fonts/fixture-1/usr/share/fonts/truetype/fixture/Zstd.ttf" ||
    die "the build did not install a font set's file from a zstd package"
fi
cmp -s "$work/browser/fonts/fixture.fonts.conf" "$src/out/xrio-release/xrio_fonts/fixture-1/etc/fonts/fonts.conf" ||
  die "the build did not install a font set's file from beside the list"
# A path that leaves its set's directory is refused before anything compiles.
printf 'fixture-1/../Escaped.ttf %064d https://example.invalid/Escaped.ttf\n' 0 >>"$work/browser/fonts/sources.txt"
rm -f "$XRIO_TEST_TARGETS"
if "$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1; then
  die "a path that leaves its font set was installed"
fi
grep -qF "which is not a file name or a font set's path" "$work/build.log" ||
  { cat "$work/build.log" >&2; die "the path that leaves its font set was not reported"; }
[[ ! -e $XRIO_TEST_TARGETS ]] || die "a build with a path that leaves its font set compiled"
# A set the list no longer names goes, with the directories it leaves empty.
cp "$work/sources.txt" "$work/browser/fonts/sources.txt"
"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/xrio_fonts/fixture-1 ]] || die "a font set the list no longer names was kept"
"$work/browser/tools/build.sh" "$src" release >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }

rm "$src/out/xrio-release/xrio_persona_validator_fixture" "$src/out/xrio-release/XRIO_PERSONA_VALIDATOR_BUILD.txt" \
  "$src/out/xrio-release/XRIO_CHROME_BUILD.txt"
"$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  exit 1
}
printf '%s\n' content_unittests >"$work/expected.txt"
diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS"
[[ ! -e $src/out/xrio-release/xrio_persona_validator_fixture ]]
[[ ! -e $src/out/xrio-release/XRIO_PERSONA_VALIDATOR_BUILD.txt ]]
[[ ! -e $src/out/xrio-release/XRIO_CHROME_BUILD.txt ]]
check_native_record release content_unittests

if XRIO_TEST_FAIL_BUILD=true "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a failed native build succeeded"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
[[ ! -e $src/out/xrio-release/XRIO_CHROME_BUILD.txt ]]

"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
check_chrome_record release
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
"$work/browser/tools/build.sh" --gen-only "$src" release >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]

if XRIO_TEST_CHANGE_INPUTS="$work/browser/unit_tests.txt" "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a native build with changing inputs succeeded"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]

printf 'other_unittests *\ncontent_unittests *\nother_unittests *' >"$work/browser/unit_tests.txt"
"$work/browser/tools/build.sh" "$src" release other_unittests content_unittests >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
check_native_record release content_unittests other_unittests
rm "$src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt"
"$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
cp "$browser_dir/unit_tests.txt" "$work/browser/unit_tests.txt"
for mode in missing not-executable; do
  rm -f "$src/out/xrio-release/content_unittests"
  if XRIO_TEST_NATIVE_MODE=$mode "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
    die "a native build with $mode output succeeded"
  fi
  [[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
done

printf 'content_unittests * extra\n' >"$work/browser/unit_tests.txt"
if "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a malformed native test entry was accepted"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
cp "$browser_dir/unit_tests.txt" "$work/browser/unit_tests.txt"

release_before=$(hash_variant release)
dcheck_before=$(hash_variant dcheck)
printf '\n# Test-list change\n' >>"$work/browser/unit_tests.txt"
[[ $release_before != "$(hash_variant release)" ]] || die "release inputs ignore the unit-test list"
[[ $dcheck_before != "$(hash_variant dcheck)" ]] || die "DCHECK inputs ignore the unit-test list"
release_before=$(hash_variant release)
printf '\n# Font-list change\n' >>"$work/browser/fonts/sources.txt"
[[ $release_before != "$(hash_variant release)" ]] || die "release inputs ignore the font list"

# A Windows build is cross-compiled on Linux only; the stand-in macOS above
# checks that macOS refuses one.
if [[ $(uname -s) != Linux ]]; then
  echo "Default targets, build priority, fonts, browser and native build records and unit-test and font input identity passed; Windows builds are checked on Linux only."
  exit 0
fi

# A Windows build. Microsoft's toolchain stands in as a folder laid out as
# depot_tools lays it out, and the tools that mount it and check it as
# scripts that record what they were asked: ciopfs, mountpoint and fusermount
# share one file of what is mounted, and depot_tools' script and Chromium's
# vs_toolchain.py are stood in for in the checkout, where the build runs them.
win_home=$toolchain_work/home
toolchain=$toolchain_work/toolchain
mounts=$toolchain_work/mounts.txt
mkdir -p "$win_home" "$toolchain/vs_files.ciopfs" "$toolchain/vs_files/0123456789"
chmod 700 "$toolchain"
: >"$mounts"
mkdir -p "$src/build/toolchain/win/rc/linux64" "$src/third_party/depot_tools/win_toolchain"
printf '#!/usr/bin/env bash\nexit 0\n' >"$src/build/toolchain/win/rc/linux64/rc"
cat >"$src/build/ciopfs" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# The lock's descriptor must not reach the mount's process.
[[ -z $(find /proc/$$/fd -lname "$XRIO_TEST_TOOLCHAIN/lock") ]] || exit 3
[[ $* == "-o use_ino vs_files.ciopfs vs_files" ]] || exit 4
# It holds a file open for each one a compiler has open through it.
[[ $(ulimit -n) == "$(ulimit -Hn)" ]] || exit 5
echo "$(pwd -P)/vs_files" >>"$XRIO_TEST_MOUNTS"
STUB
cat >"$work/bin/mountpoint" <<'STUB'
#!/usr/bin/env bash
[[ $1 == -q ]] && grep -qxF "$2" "$XRIO_TEST_MOUNTS"
STUB
cat >"$work/bin/fusermount" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -u ]] && grep -qxF "$2" "$XRIO_TEST_MOUNTS"
# A mount still busy, as a process left running in it keeps it.
[[ -z ${XRIO_TEST_UNMOUNT_FAILS:-} ]] || { echo "fusermount: $2: Device or resource busy" >&2; exit 1; }
grep -vxF "$2" "$XRIO_TEST_MOUNTS" >"$XRIO_TEST_MOUNTS.new" || true
mv "$XRIO_TEST_MOUNTS.new" "$XRIO_TEST_MOUNTS"
STUB
cat >"$src/third_party/depot_tools/win_toolchain/get_toolchain_if_necessary.py" <<'STUB'
import json, os, sys
args = sys.argv[1:]
with open(os.environ["XRIO_TEST_TOOLCHAIN_CALL"], "w") as f:
    f.write(os.getcwd() + "\n" + " ".join(args) + "\n")
with open(args[args.index("--output-json") + 1], "w") as f:
    json.dump({"version": "2026"}, f)
STUB
cat >"$src/build/vs_toolchain.py" <<'STUB'
import json, os
def ShouldUpdateToolchain():
    with open(os.path.join(os.path.dirname(__file__), "win_toolchain.json")) as f:
        return json.load(f)["version"] != os.environ.get("XRIO_TEST_VS_VERSION", "2026")
STUB
# stat as the system's, but for one directory that answers as another, as a
# bind mount of that other one would: XRIO_TEST_BIND is <path>:<path it shows>.
cat >"$work/bin/stat" <<STUB
#!/usr/bin/env bash
arguments=("\$@")
if [[ -n \${XRIO_TEST_BIND:-} && \${arguments[-1]} == "\${XRIO_TEST_BIND%%:*}" ]]; then
  arguments[-1]=\${XRIO_TEST_BIND#*:}
fi
exec "$(command -v stat)" "\${arguments[@]}"
STUB
chmod +x "$src/build/ciopfs" "$src/build/toolchain/win/rc/linux64/rc" "$work/bin/mountpoint" "$work/bin/fusermount" "$work/bin/stat"
export XRIO_TEST_MOUNTS=$mounts XRIO_TEST_TOOLCHAIN=$toolchain XRIO_TEST_TOOLCHAIN_CALL=$toolchain_work/call.txt
# Below the hard limit, as the usual soft limit of 1024 is, so that a build
# that left ciopfs at it would show.
(( $(ulimit -Hn) > 256 )) || die "run this test where more than 256 files may be open"
ulimit -Sn 256
win_out=$src/out/xrio-win-release

win_build() {
  HOME=$win_home XRIO_WIN_TOOLCHAIN=${XRIO_WIN_TOOLCHAIN-$toolchain} \
    "$work/browser/tools/build.sh" --target-os win "$src" release "$@" >"$work/build.log" 2>&1
}

# Fails unless a Windows build is refused with a message holding the text
# given, before it compiled anything, and leaves nothing mounted.
refused() {
  local expected=$1
  shift
  rm -f "$XRIO_TEST_TARGETS"
  if win_build "$@"; then
    die "a Windows build was not refused for: $expected"
  fi
  grep -qF -- "$expected" "$work/build.log" || { cat "$work/build.log" >&2; die "the refusal did not say: $expected"; }
  [[ ! -e $XRIO_TEST_TARGETS ]] || die "a refused Windows build compiled"
  [[ ! -s $mounts ]] || die "a refused Windows build left the toolchain mounted"
  [[ ! -e $src/build/win_toolchain.json ]] || die "a refused Windows build left its toolchain record"
}

# A Windows build with Widevine support on is refused, before it compiles.
for way in setting default; do
  widevine_on "$way"
  refused "the win x64 build has Widevine support on: only Linux x64 builds may have it"
  widevine_restore
done

win_build || { cat "$work/build.log" >&2; die "the Windows build failed"; }
printf '%s\n' chrome xrio/common:xrio_persona_validator_fixture content_unittests >"$work/expected.txt"
diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS"
tail -n "$(( $(wc -l <"$work/browser/args/win.gn") + 1 ))" "$win_out/args.gn" | diff -u <(echo; cat "$work/browser/args/win.gn") - ||
  die "a Windows build's settings do not end with args/win.gn"
printf '%s\n%s\n' "$toolchain" "--force --no-download --toolchain-dir . --output-json $src/build/win_toolchain.json 0123456789" |
  diff -u - "$XRIO_TEST_TOOLCHAIN_CALL" || die "depot_tools' script was not run in the toolchain folder, downloading nothing"
[[ ! -s $mounts ]] || die "the Windows build left the toolchain mounted"
[[ ! -e $src/build/win_toolchain.json ]] || die "the Windows build left its toolchain record in the checkout"
[[ ! -e $win_out/xrio_fonts ]] || die "the Windows build installed the Linux Sessions' fonts"
{
  echo "inputs $(hash_variant release win)"
  echo "variant release"
  echo "target_os win"
  echo "source $(git -C "$src" rev-parse HEAD)"
  echo "notices $(sha256sum <"$win_out/gen/components/resources/about_credits.html" | cut -d' ' -f1)"
  echo "spdx $(sha256sum <"$win_out/xrio-browser.spdx.json" | cut -d' ' -f1)"
  echo "chrome $(sha256sum <"$win_out/chrome.exe" | cut -d' ' -f1)"
  echo "chrome_dll $(sha256sum <"$win_out/chrome.dll" | cut -d' ' -f1)"
} | diff -u - "$win_out/XRIO_CHROME_BUILD.txt"
grep -qx "content_unittests $(sha256sum <"$win_out/content_unittests.exe" | cut -d' ' -f1)" "$win_out/XRIO_NATIVE_TESTS_BUILD.txt" ||
  die "the Windows build's native test record does not name content_unittests.exe"
# The record gives the folder the build set the toolchain up from, by its
# real path, and pack.py --tests reads it there: through a link too.
real_toolchain=$(cd -P "$toolchain" && pwd -P)
grep -qx "toolchain $real_toolchain" "$win_out/XRIO_NATIVE_TESTS_BUILD.txt" ||
  die "the Windows build's native test record does not give the toolchain's folder"
ln -s "$toolchain" "$toolchain_work/named"
XRIO_WIN_TOOLCHAIN=$toolchain_work/named win_build ||
  { cat "$work/build.log" >&2; die "a Windows build through a link to the toolchain failed"; }
rm "$toolchain_work/named"
[[ $(grep '^toolchain ' "$win_out/XRIO_NATIVE_TESTS_BUILD.txt") == "toolchain $real_toolchain" ]] ||
  die "a Windows build through a link to the toolchain does not give the toolchain's real path, once"
[[ $(hash_variant release) != "$(hash_variant release win)" ]] ||
  die "a Windows build's inputs are a Linux build's"
release_before=$(hash_variant release)
win_before=$(hash_variant release win)
printf '\n# Windows change\n' >>"$work/browser/args/win.gn"
[[ $release_before == "$(hash_variant release)" ]] || die "a Linux build's inputs include args/win.gn"
[[ $win_before != "$(hash_variant release win)" ]] ||
  die "a Windows build's inputs ignore args/win.gn"
cp "$browser_dir/args/win.gn" "$work/browser/args/win.gn"

# The browser's code is in chrome.dll, which chrome.exe loads: a change to it
# alone changes the record.
before=$(tail -n 2 "$win_out/XRIO_CHROME_BUILD.txt")
XRIO_TEST_CHROME_DLL=changed win_build chrome || { cat "$work/build.log" >&2; die "the Windows build failed"; }
[[ $(tail -n 2 "$win_out/XRIO_CHROME_BUILD.txt") != "$before" ]] || die "a change to chrome.dll alone left the Windows browser's record as it was"
# A build that cannot unmount the toolchain has not finished, whatever it
# compiled.
if XRIO_TEST_UNMOUNT_FAILS=1 win_build chrome; then
  die "a Windows build that could not unmount the toolchain succeeded"
fi
grep -qF "could not unmount $toolchain/vs_files" "$work/build.log" || { cat "$work/build.log" >&2; die "the failed unmount was not reported"; }
[[ ! -e $src/build/win_toolchain.json ]] || die "a Windows build that could not unmount left its toolchain record"
: >"$mounts"
# A mount left by a build that was stopped is replaced.
echo "$toolchain/vs_files" >>"$mounts"
win_build chrome || { cat "$work/build.log" >&2; die "a Windows build after a stopped one failed"; }
[[ ! -s $mounts ]] || die "the Windows build left the toolchain mounted"
# Without mode bits a Windows executable counts; a missing one does not.
rm -f "$win_out/content_unittests.exe"
if XRIO_TEST_NATIVE_MODE=missing win_build content_unittests; then
  die "a Windows build without content_unittests.exe succeeded"
fi
grep -qF "has no executable content_unittests.exe" "$work/build.log" || { cat "$work/build.log" >&2; die "the missing Windows executable was not reported"; }
[[ ! -e $win_out/XRIO_NATIVE_TESTS_BUILD.txt && ! -s $mounts ]] || die "a Windows build without its test binary left a record or a mount"

rm -f "$XRIO_TEST_TARGETS"
if HOME=$win_home XRIO_WIN_TOOLCHAIN=$toolchain "$work/browser/tools/build.sh" "$src" win >"$work/build.log" 2>&1; then
  die "args/win.gn was taken as a variant"
fi
grep -qF "no build variant 'win'" "$work/build.log" || { cat "$work/build.log" >&2; die "the variant win was not refused"; }
if "$work/browser/tools/build.sh" --target-os mac "$src" release >"$work/build.log" 2>&1; then
  die "a target system other than linux and win was taken"
fi
grep -qF "no target system 'mac'" "$work/build.log" || { cat "$work/build.log" >&2; die "the target system mac was not refused"; }

XRIO_WIN_TOOLCHAIN='' refused "a Windows build needs XRIO_WIN_TOOLCHAIN"
XRIO_WIN_TOOLCHAIN=toolchain refused "must be an absolute path"
XRIO_WIN_TOOLCHAIN=$toolchain_work/none refused "which is not a folder"
# Inside the checkout, the repository or the folder of CI's staging and the
# copies builds and tests run from, by a link too, or holding one of them.
for place in "$src/third_party/toolchain" "$work/toolchain" "$win_home/xrio/ci/toolchain"; do
  mkdir -p "$place"
  chmod 700 "$place"
  XRIO_WIN_TOOLCHAIN=$place refused "must not be inside"
  ln -sfn "$place" "$toolchain_work/link"
  XRIO_WIN_TOOLCHAIN=$toolchain_work/link refused "must not be inside"
  rm -rf "$place" "$toolchain_work/link"
done
# CI's staging as a link to a folder outside ~/xrio, as a disk of its own
# would be.
mkdir -p "$win_home/xrio" "$toolchain_work/staging/toolchain"
chmod 700 "$toolchain_work/staging/toolchain"
rm -rf "$win_home/xrio/ci"
ln -s "$toolchain_work/staging" "$win_home/xrio/ci"
XRIO_WIN_TOOLCHAIN=$toolchain_work/staging/toolchain refused "must not be inside $toolchain_work/staging"
rm -rf "$win_home/xrio/ci" "$toolchain_work/staging"
# Any folder directly in ~/xrio, as the copies that builds and tests run
# from, linked to a folder elsewhere.
mkdir -p "$toolchain_work/copies/toolchain"
chmod 700 "$toolchain_work/copies/toolchain"
ln -s "$toolchain_work/copies" "$win_home/xrio/work"
XRIO_WIN_TOOLCHAIN=$toolchain_work/copies/toolchain refused "must not be inside $toolchain_work/copies"
rm -rf "$win_home/xrio/work" "$toolchain_work/copies"
# CI's staging as a bind mount of a folder elsewhere: two paths to one folder
# that share no prefix.
mkdir -p "$win_home/xrio/ci" "$toolchain_work/backing/toolchain"
chmod 700 "$toolchain_work/backing/toolchain"
XRIO_TEST_BIND=$toolchain_work/backing:$win_home/xrio/ci XRIO_WIN_TOOLCHAIN=$toolchain_work/backing/toolchain \
  refused "must not be inside $win_home/xrio/ci"
rm -rf "$win_home/xrio/ci" "$toolchain_work/backing"
# The checkout's src as a bind mount of a folder elsewhere, which src's
# parent does not hold.
mkdir -p "$toolchain_work/backing/toolchain"
chmod 700 "$toolchain_work/backing/toolchain"
XRIO_TEST_BIND=$toolchain_work/backing:$src XRIO_WIN_TOOLCHAIN=$toolchain_work/backing/toolchain \
  refused "must not be inside $src"
rm -rf "$toolchain_work/backing"
# A ~/xrio that cannot be listed leaves its folders unknown.
chmod 300 "$win_home/xrio"
if ls "$win_home/xrio" >/dev/null 2>&1; then
  die "a folder at mode 300 could still be listed: run this test as a user whom a folder's mode stops"
fi
refused "cannot list the folders in $win_home/xrio"
chmod 700 "$win_home/xrio"
XRIO_WIN_TOOLCHAIN=/ refused "or hold it"
chmod 750 "$toolchain"
refused "must be readable by its user alone (mode 700), not 750"
chmod 700 "$toolchain"
mv "$toolchain/vs_files.ciopfs" "$toolchain_work/ciopfs-moved"
ln -s "$toolchain_work/ciopfs-moved" "$toolchain/vs_files.ciopfs"
refused "vs_files.ciopfs is not a folder"
rm "$toolchain/vs_files.ciopfs"
mv "$toolchain_work/ciopfs-moved" "$toolchain/vs_files.ciopfs"
exec {held}>"$toolchain/lock"
flock -n "$held"
refused "is using $toolchain"
exec {held}>&-
mkdir "$toolchain/vs_files/abcdef0123"
refused "must hold exactly one toolchain"
rmdir "$toolchain/vs_files/abcdef0123"
XRIO_TEST_VS_VERSION=2022 refused "is not the Visual Studio version"
mv "$src/build/ciopfs" "$toolchain_work/ciopfs"
refused 'add target_os = ["win"] to its .gclient'
mv "$toolchain_work/ciopfs" "$src/build/ciopfs"
win_build chrome || { cat "$work/build.log" >&2; die "the Windows build failed after the refusals"; }

echo "Default targets, build priority, fonts, browser and native build records, unit-test and font input identity, and Windows builds and their toolchain passed."
