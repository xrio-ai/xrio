#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Builds Xrio Browser from a Chromium checkout, at the priority it is started
# with: a machine that builds the browser is there to build it as fast as it
# can. Start it with nice to leave the machine's other work the CPU first.
#
#   browser/tools/build.sh [--gen-only] [--source-manifest] [--target-os win] [--out NAME] CHROMIUM_SRC VARIANT [TARGET...]
#
# VARIANT names a file in browser/args, whose settings are added to
# args/common.gn. With no TARGET, builds chrome, the Persona validator and
# content_unittests. Output goes to CHROMIUM_SRC/out/xrio-VARIANT, or with
# --out to CHROMIUM_SRC/out/NAME, a folder's name alone, as release-build.sh
# builds a release into a folder of its own.
# On macOS, a release build of chrome also builds Chromium's packaging folder,
# whose scripts and entitlements files a release signs the app with
# (chrome/installer/mac:copies), and records it with the app. A build of
# another variant leaves it out, since only a release build is packed and
# signed.
# A build is for the system it runs on, Linux or macOS. On Linux,
# --target-os win cross-compiles for Windows x64 instead, with args/win.gn
# added last and the output in CHROMIUM_SRC/out/xrio-win-VARIANT unless --out
# names another. It needs a checkout whose .gclient says target_os = ["win"],
# and Microsoft's toolchain
# in the folder XRIO_WIN_TOOLCHAIN names (win-toolchain.sh).
# The checkout must be on the xrio branch (import.sh), and each dependency
# with patches on its own xrio branch. A build writes its records only where
# those branches hold exactly the series of browser/patches (check-series.sh);
# a build of other commits writes none, removes the ones before it, and says
# so before it compiles and at its end. Our own code, browser/xrio, is copied
# into the checkout first, so a build always compiles the code next to these
# tools. A build of chrome or of the native tests also installs the fonts
# Sessions present (fetch-fonts.sh), but for Windows. A variant optimized with
# a profile, as release is, first fetches the profiles its settings take into
# the checkout and refuses any that is not the one browser/optimization_profiles.txt
# lists (fetch-profiles.sh).
# --gen-only writes the settings and stops before compiling.
# --source-manifest records the source and tool inputs of a release browser.
# XRIO_BUILD_JOBS caps the number of parallel jobs.
# Native test records cover executables, not locale packs. Use the plain
# binary names from unit_tests.txt as targets; Session tests need chrome too.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

usage="usage: build.sh [--gen-only] [--source-manifest] [--target-os win] [--out NAME] CHROMIUM_SRC VARIANT [TARGET...]"
gen_only=false
source_manifest=false
target_os=$(host_system)
out_name=
while (( $# > 0 )); do
  case $1 in
    --gen-only) gen_only=true ;;
    --source-manifest) source_manifest=true ;;
    --target-os)
      (( $# >= 2 )) || die "$usage"
      target_os=$2
      shift
      ;;
    --out)
      (( $# >= 2 )) || die "$usage"
      # A name alone, so that the output stays in the checkout's out/, two
      # folders below src, as a Windows test binary finds the source tree
      # (pack.py --tests); and never empty, which would build into the
      # default folder.
      folder_name "$2" ||
        die "--out takes a folder's name in out/, of letters, digits, dots, dashes and underscores: not '$2'"
      out_name=$2
      shift
      ;;
    *) break ;;
  esac
  shift
done
if [[ $target_os == win ]]; then
  [[ $(host_system) == linux ]] || die "a Windows build is cross-compiled on Linux only"
elif [[ $target_os != "$(host_system)" ]]; then
  die "no target system '$target_os' here: $(host_system), the default, or win"
fi
(( $# >= 2 )) || die "$usage"
src=$(chromium_src "$1")
variant=$2
shift 2
if (( $# > 0 )); then
  targets=("$@")
else
  targets=(chrome xrio/common:xrio_persona_validator_fixture content_unittests)
fi

require_variant "$variant"
version=$(pinned_version)
actual=$(source_version "$src")
[[ $actual == "$version" ]] || die "the checkout's source is $actual, not the pinned $version: run sync.sh"
# Right after sync.sh the checkout is plain Chromium; only the xrio branches
# have our patches.
require_no_import_in_progress "$src"
require_xrio_branch "$src" "$version"
dependencies=$(patched_dependencies)
while IFS= read -r path; do
  if [[ -n $path ]]; then require_dependency_xrio_branch "$src" "$version" "$path"; fi
done <<<"$dependencies"
# Checked before compiling: a dependency off its pinned revision that no
# series patches would put changes in the build that the patches do not hold.
moved=$(moved_dependencies "$src")
while IFS= read -r path; do
  [[ -n $path ]] || continue
  grep -qxF "$path" <<<"$dependencies" ||
    die "the dependency $path is not at the revision $version pins, and browser/patches has no patches for it: export its commits, or run import.sh"
done <<<"$moved"
for tool in gn autoninja; do
  command -v "$tool" >/dev/null || die "$tool not found: put depot_tools on PATH"
done
# A build outside Google takes the macOS SDK of the Xcode that DEVELOPER_DIR
# or xcode-select names, whichever version that is. A newer SDK changes which
# system interfaces the browser compiles against, so builds take the one the
# release names for its official builds. XRIO_MAC_SDK names one other SDK
# version a build may take in its place, for a builder with no Xcode that has
# the official one: the build still targets the macOS versions Chromium's
# deployment target names, and says which SDK it took.
if building_for_mac; then
  official=$(sed -n 's/^ *mac_sdk_official_version = "\([0-9.]*\)"$/\1/p' "$src/build/config/mac/mac_sdk.gni")
  [[ -n $official ]] || die "build/config/mac/mac_sdk.gni names no official macOS SDK version"
  sdk=$(xcrun --sdk macosx --show-sdk-version) || die "xcrun finds no macOS SDK: install Xcode"
  if [[ -n ${XRIO_MAC_SDK:-} && $sdk == "$XRIO_MAC_SDK" && $sdk != "$official" ]]; then
    echo "== building with macOS SDK $sdk in place of $official, the official one, as XRIO_MAC_SDK asks"
  else
    [[ $sdk == "$official" ]] ||
      die "the selected Xcode's macOS SDK is $sdk, and $version builds with $official: select an Xcode that has it, as with DEVELOPER_DIR=/Applications/<Xcode>.app/Contents/Developer, or name $sdk in XRIO_MAC_SDK to build with it instead"
  fi
fi
if [[ $target_os == win ]]; then
  # shellcheck source=win-toolchain.sh
  source "$(dirname "$0")/win-toolchain.sh"
  # A build that leaves the toolchain mounted, or its record in the checkout,
  # has not finished, whatever it compiled.
  release_toolchain() {
    local status=$?
    if ! win_toolchain_release && ((status == 0)); then
      status=1
    fi
    exit "$status"
  }
  trap release_toolchain EXIT
  win_toolchain_setup "$src"
fi

inputs_before=$(browser_input_hash "$variant" "$target_os")
source_before=$(source_revisions "$src")
copy_xrio "$src"
persona_requested=false
chrome_requested=false
for target in "${targets[@]}"; do
  case $target in
    xrio_persona_validator_fixture|xrio/common:xrio_persona_validator_fixture|//xrio/common:xrio_persona_validator_fixture) persona_requested=true ;;
    chrome|//chrome) chrome_requested=true ;;
  esac
done
if $source_manifest && { $gen_only || ! $chrome_requested || [[ $variant != release ]]; }; then
  die "--source-manifest requires a release build of chrome"
fi
# On macOS, a release build of chrome also makes the folder the app is signed
# from. No other variant is signed, and its tools need not compile under
# another variant's settings: ASan's, with the SDK release builds take, fails
# on its disk image library.
packaging_requested=false
if $chrome_requested && [[ $target_os == mac && $variant == release ]]; then
  packaging_requested=true
  targets+=(chrome/installer/mac:copies)
fi

# Only a build that requests every listed binary can replace their record.
# Existing executables may have been left by a different set of inputs.
native_binaries=$(
  while read -r binary filter extra || [[ -n ${binary:-} ]]; do
    [[ -z $binary || $binary == \#* ]] && continue
    [[ -n $filter && -z ${extra:-} ]] || die "unit_tests.txt requires a binary and one filter per line"
    echo "$binary"
  done <"$browser_dir/unit_tests.txt" | LC_ALL=C sort -u
)
native_requested=false
if [[ -n $native_binaries ]]; then
  native_requested=true
  while IFS= read -r binary; do
    requested=false
    for target in "${targets[@]}"; do
      if [[ $target == "$binary" ]]; then requested=true; fi
    done
    if ! $requested; then native_requested=false; fi
  done <<<"$native_binaries"
fi

args=()
while IFS= read -r file; do args+=("$file"); done <<<"$(build_args "$variant" "$target_os")"
out="out/xrio-$variant"
if [[ $target_os == win ]]; then out="out/xrio-win-$variant"; fi
if [[ -n $out_name ]]; then out="out/$out_name"; fi
mkdir -p "$src/$out"
{
  echo "# Written by browser/tools/build.sh from ${args[*]/#/browser/args/}:"
  echo "# change those files, not this one."
  for file in "${args[@]}"; do
    echo
    cat "$browser_dir/args/$file"
  done
} >"$src/$out/args.gn"

if $source_manifest; then
  source_started=$(date +%s)
  python3 -B "$browser_dir/tools/source-archive.py" prepare "$src" "$src/$out"
  source_seconds=$(( $(date +%s) - source_started ))
fi

# The profiles the settings take, each fetched and checked against the list
# before gn reads it (fetch-profiles.sh), which prints the paths it checked.
taken=$(profiles_taken "${args[@]}") || die "the settings in browser/args cannot be read for the profiles they take"
checked=
if [[ -n $taken ]]; then
  # shellcheck disable=SC2086 # one profile per word
  checked=$("$(dirname "$0")/fetch-profiles.sh" "$src" "$target_os" $taken)
fi

# GN only warns about a setting it does not know, a misspelled one for
# example, and builds as if it were absent. A silently ignored line such as
# safe_browsing_use_unrar would ship code we must not ship, so it is an error.
(cd "$src" && gn gen --fail-on-unused-args "$out")
# Widevine support is Linux x64's alone. The build reads the settings as GN
# resolved them, so that neither browser/args nor a default of Chromium's or of
# a patch can turn it on for another system or processor unseen. A build that
# names no target system or processor is for the host's, as Chromium's
# BUILDCONFIG.gn has it.
settings=$(cd "$src" && gn args "$out" --list --short) || die "gn cannot list the build's settings"
gn_setting() { sed -n "s/^$1 = //p" <<<"$settings"; }
gn_string() { sed -n "s/^$1 = \"\(.*\)\"$/\1/p" <<<"$settings"; }
widevine=$(gn_setting enable_widevine)
system=$(gn_string target_os)
[[ -n $system ]] || system=$(gn_string host_os)
cpu=$(gn_string target_cpu)
[[ -n $cpu ]] || cpu=$(gn_string host_cpu)
case $widevine in
  false) ;;
  true)
    [[ $system == linux && $cpu == x64 ]] ||
      die "the ${system:-unknown system} ${cpu:-unknown processor} build has Widevine support on: only Linux x64 builds may have it"
    ;;
  *) die "gn gives enable_widevine as '$widevine', which the build cannot read as on or off" ;;
esac
# The profiles of Chromium's and V8's the generated build reads, by the
# compiler's -fprofile-use and mksnapshot's --turbo-profiling-input, must be
# exactly those checked above. So a profile taken by a default the reader above
# does not know, as Chromium's for any official build, is refused, and so is a
# list that checked another file than the one V8 reads. A profile of the
# builder's own, outside those two folders, is left to them. Only the ninja
# files the build reads count, build.ninja and those it reaches by subninja or
# include, since gn gen leaves the file of a target that no longer exists.
# GN escapes each byte of a character outside ASCII apart, as in a crate's
# author's name, so the files can hold bytes that are not UTF-8, at which
# macOS's awk and sed stop in a UTF-8 locale, and on which GNU grep drops a
# line: every command here that reads them, or a path taken from them, reads
# bytes.
read_profiles=$(cd "$src/$out" && LC_ALL=C awk '
  BEGIN {
    queue[1] = "build.ninja"; seen["build.ninja"] = 1; files = 1
    for (i = 1; i <= files; i++) {
      file = queue[i]
      while ((status = (getline line < file)) > 0) {
        if (line ~ /^(subninja|include) /) {
          split(line, word, " ")
          if (!(word[2] in seen)) { seen[word[2]] = 1; queue[++files] = word[2] }
        } else if (match(line, /-fprofile-use=[^ ]+/)) {
          print substr(line, RSTART + 14, RLENGTH - 14)
        } else if (match(line, /--turbo-profiling-input [^ ]+/)) {
          print substr(line, RSTART + 24, RLENGTH - 24)
        }
      }
      if (status < 0) { print "cannot read " file > "/dev/stderr"; exit 1 }
      close(file)
    }
  }') || die "the generated build files cannot be read for the profiles they take"
read_profiles=$(LC_ALL=C sed -E 's#^(\.\./\.\./)##' <<<"$read_profiles" |
  { LC_ALL=C grep -E '^(chrome/build/pgo_profiles|v8/tools/builtins-pgo/profiles)/' || true; } | LC_ALL=C sort -u)
expected=$(if [[ -n $checked ]]; then LC_ALL=C sort -u <<<"$checked"; fi)
[[ $read_profiles == "$expected" ]] ||
  die "the build reads the profiles [${read_profiles//$'\n'/, }], and the settings took and checked [${expected//$'\n'/, }]: name each profile a build takes in browser/args, and list it"
echo "Settings that differ from Chromium's defaults:"
(cd "$src" && gn args "$out" --list --short --overrides-only)
if $gen_only; then
  exit 0
fi
# A record names the input hash, which covers the patch files, but the build
# compiles the checkout's commits, so a build records only where those are
# the series' patches. A build of other commits, as a trial of changes not
# yet exported, still builds, and leaves no record of its own or of a build
# before it for staging, an ASan run or pack.py to take.
series_status=0
# Its error output, which says what differs or what could not be read, goes
# to the build's log.
series=$(bash "$(dirname "$0")/check-series.sh" "$src") || series_status=$?
case $series_status in
  0) recording=true ;;
  3)
    recording=false
    unrecorded="not recorded: the xrio branches are not the series of browser/patches ($series); export the commits and build again for a build staging and an ASan run take"
    echo "== $(date -u +%FT%TZ) $unrecorded"
    rm -f "$src/$out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$src/$out/XRIO_NATIVE_TESTS_BUILD.txt"
    ;;
  *) die "the checkout's xrio branches cannot be compared with browser/patches (check-series.sh)" ;;
esac
rm -f "$src/$out/XRIO_CHROME_BUILD.txt" "$src/$out/xrio-source-manifest.json"
rm -rf "$src/$out/xrio-source-files"
if $source_manifest && ! $recording; then
  die "cannot write a source manifest for an unrecorded build"
fi
# Ninja copies the packaging folder's files in again, but leaves a file an
# earlier build copied there, which the signing would then read.
if $packaging_requested; then
  rm -rf "$(mac_packaging_folder "$src/$out")"
fi
# Sessions present only these fonts, so a browser or native test without them
# would be incomplete. A Session on Windows presents the machine's own fonts.
if [[ $target_os != win ]] && { $chrome_requested || $native_requested; }; then
  "$(dirname "$0")/fetch-fonts.sh" "$src/$out"
fi
if $native_requested; then
  rm -f "$src/$out/XRIO_NATIVE_TESTS_BUILD.txt"
fi

jobs=()
if [[ -n ${XRIO_BUILD_JOBS:-} ]]; then
  jobs=(-j "$XRIO_BUILD_JOBS")
fi
started=$(date +%s)
echo "== $(date -u +%FT%TZ) building ${targets[*]} in $out"
(cd "$src" && autoninja ${jobs[@]+"${jobs[@]}"} -C "$out" "${targets[@]}")
if $chrome_requested; then
  python3 -B "$browser_dir/tools/write-browser-spdx.py" "$src" "$src/$out" "$target_os" "$variant" "$inputs_before"
fi
if $chrome_requested || $persona_requested || $native_requested; then
  [[ $inputs_before == "$(browser_input_hash "$variant" "$target_os")" ]] || die "browser inputs changed during the build: build again"
  [[ $source_before == "$(source_revisions "$src")" ]] || die "the revision of src or of a patched dependency changed during the build: build again"
  require_patched_checkout "$src" "$version"
  require_unchanged_xrio_copy "$src"
  diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null || die "the copied source differs from the repository: build again"
fi
chrome=$(chrome_executable "$src/$out" "$target_os")
if $chrome_requested; then
  built_executable "$chrome" "$target_os" || die "the build produced no executable ${chrome#"$src/$out/"}"
  if $packaging_requested; then
    [[ -d $(mac_packaging_folder "$src/$out") ]] || die "the build produced no Chromium Packaging folder"
  fi
  if $recording; then
    chrome_build_record "$src" "$src/$out" "$variant" "$target_os" >"$src/$out/XRIO_CHROME_BUILD.txt.new"
    if $source_manifest; then
      source_targets=(chrome)
      if $packaging_requested; then source_targets+=(chrome/installer/mac:copies); fi
      source_started=$(date +%s)
      python3 -B "$browser_dir/tools/source-archive.py" record "$src" "$src/$out" \
        "$src/$out/XRIO_CHROME_BUILD.txt.new" "$target_os" "${source_targets[@]}"
      source_seconds=$(( $(date +%s) - source_started + source_seconds ))
      echo "== $(date -u +%FT%TZ) recorded source inputs in $source_seconds seconds"
    fi
    mv "$src/$out/XRIO_CHROME_BUILD.txt.new" "$src/$out/XRIO_CHROME_BUILD.txt"
  fi
fi
if $persona_requested && $recording; then
  persona_validator_build_record "$src" "$src/$out" "$variant" "$target_os" >"$src/$out/XRIO_PERSONA_VALIDATOR_BUILD.txt.new"
  mv "$src/$out/XRIO_PERSONA_VALIDATOR_BUILD.txt.new" "$src/$out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
fi
if $native_requested && $recording; then
  browser_native_tests_record "$src" "$src/$out" "$variant" "$target_os" "${win_toolchain_root:-}" >"$src/$out/XRIO_NATIVE_TESTS_BUILD.txt.new"
  mv "$src/$out/XRIO_NATIVE_TESTS_BUILD.txt.new" "$src/$out/XRIO_NATIVE_TESTS_BUILD.txt"
fi
minutes=$(( ($(date +%s) - started + 59) / 60 ))
echo "== $(date -u +%FT%TZ) built ${targets[*]} in $out in $minutes minutes"
if ! $recording; then echo "== $(date -u +%FT%TZ) $unrecorded"; fi
# A Windows build cannot run here.
if [[ $target_os != win && -x $chrome ]]; then
  "$chrome" --version
fi
