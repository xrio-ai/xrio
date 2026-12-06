#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Fetches the profiles a build for one system is optimized with into a
# Chromium checkout, and checks each against browser/optimization_profiles.txt.
#
#   browser/tools/fetch-profiles.sh CHROMIUM_SRC TARGET_OS PROFILE...
#
# TARGET_OS is linux, mac or win, as build.sh names the system a build is for;
# a macOS build is for the Mac it runs on, and only an arm64 Mac's profile is
# listed. Each PROFILE is chromium or v8, the profiles the build's settings
# take (build.sh). Chromium's profile for the system is fetched by the name its
# chrome/build/<target>.pgo.txt gives, by tools/update_pgo_profiles.py, into
# chrome/build/pgo_profiles/; V8's builtins profile by V8's own download
# script, which checks that the profile was made for the V8 revision Chromium's
# DEPS pins, into v8/tools/builtins-pgo/profiles/. They need depot_tools, which
# the checkout carries, and Google's public storage, and the build machine
# fetches each profile once, since each script decides by a file whether to
# download at all. Chromium's downloads nothing when the profile's own file
# exists, whatever it holds. V8's downloads nothing when that folder's
# meta.json names the checkout's V8 version, whatever the profiles beside it
# hold; when meta.json is missing, cannot be read or names another version, it
# empties the folder, but for files whose names start with a dot, and downloads
# every profile again.
#
# It refuses, with the reason: a list written for another Chromium version
# than the pinned one; a .pgo.txt that names another file than the list; and a
# profile that is missing after the fetch, or whose size or SHA-256 is not the
# list's, or, for Chromium's, whose SHA-1 is not the one its name gives. A
# profile that does not match is left where it is, for whoever reads why: the
# refusal names the file its script decides by, the profile for Chromium's and
# meta.json for V8's, to remove so that the next build fetches it again.
#
# It prints the path of each profile it checked, relative to CHROMIUM_SRC, one
# per line, and nothing else on its standard output, so that build.sh can hold
# what the generated build reads to them; what it and the two scripts say goes
# to standard error.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

usage="usage: fetch-profiles.sh CHROMIUM_SRC TARGET_OS PROFILE..."
(($# >= 3)) || die "$usage"
src=$(chromium_src "$1")
target_os=$2
shift 2
chromium=false
v8=false
for profile in "$@"; do
  case $profile in
    chromium) chromium=true ;;
    v8) v8=true ;;
    *) die "no profile '$profile': chromium or v8" ;;
  esac
done
list=$browser_dir/optimization_profiles.txt

# The name tools/update_pgo_profiles.py gives the profile of a build for the
# system named, on this machine.
case $target_os in
  linux) target=linux ;;
  win) target=win64 ;;
  mac)
    [[ $(uname -m) == arm64 ]] || die "a release build for macOS is for arm64, and this Mac is $(uname -m)"
    target=mac-arm
    ;;
  *) die "no profile for the system '$target_os': linux, mac or win" ;;
esac

# A file's digest by the algorithm named, 1 or 256, on Linux and on macOS.
digest() {
  local sum
  if command -v "sha$1sum" >/dev/null; then
    sum=$("sha$1sum" <"$2")
  else
    sum=$(shasum -a "$1" <"$2")
  fi
  echo "${sum%% *}"
}

# The list's line for a target, as its file, size and SHA-256.
listed() {
  local line
  line=$(awk -v target="$1" '!/^#/ && $1 == target' "$list")
  [[ -n $line ]] || die "optimization_profiles.txt lists no profile for $1"
  (($(wc -l <<<"$line") == 1)) || die "optimization_profiles.txt lists more than one profile for $1"
  read -r _ file size sha256 extra <<<"$line"
  [[ $file =~ ^[A-Za-z0-9._-]+$ && $size =~ ^[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ && -z $extra ]] ||
    die "optimization_profiles.txt's line for $1 is not <target> <file> <size> <sha256>"
  echo "$file $size $sha256"
}

# Refuses PATH unless it is the file the list's line for TARGET describes;
# REFETCH is the file whose removal makes the next build fetch it again.
check_profile() {
  local target=$1 path=$2 refetch=$3 entry size sha256
  entry=$(listed "$target")
  read -r _ size sha256 <<<"$entry"
  [[ -f $path ]] || die "no profile $path after the fetch"
  [[ $(wc -c <"$path" | tr -d ' ') == "$size" && $(digest 256 "$path") == "$sha256" ]] ||
    die "$path is not the profile optimization_profiles.txt lists for $target: remove $refetch and build again to fetch it again"
}

version=$(pinned_version)
written_for=$(awk '!/^#/ && NF { print; exit }' "$list")
[[ $written_for == "version $version" ]] ||
  die "optimization_profiles.txt is written for '${written_for#version }', and the pinned version is $version: list the new version's profiles"

if $chromium; then
  entry=$(listed "$target")
  read -r name _ <<<"$entry"
  named=$(<"$src/chrome/build/$target.pgo.txt")
  [[ $named == "$name" ]] ||
    die "chrome/build/$target.pgo.txt names $named, and optimization_profiles.txt $name"
  # Chromium's name for a profile gives the SHA-1 of its content, followed by
  # one more hash.
  [[ $name =~ -([0-9a-f]{40})-[0-9a-f]{40}\.profdata$ ]] || die "$name does not give its profile's SHA-1"
  sha1=${BASH_REMATCH[1]}
  # The arguments of Chromium's own fetch hook for this script, in DEPS at the
  # pinned version; a version that changes them fails here with the script's
  # own error.
  python3 "$src/tools/update_pgo_profiles.py" --target="$target" update \
    --gs-url-base=chromium-optimization-profiles/pgo_profiles >&2
  profile=$src/chrome/build/pgo_profiles/$name
  check_profile "$target" "$profile" "$profile"
  [[ $(digest 1 "$profile") == "$sha1" ]] ||
    die "$profile's SHA-1 is not the one its name gives: remove $profile and build again to fetch it again"
  echo "Chromium's profile for $target is the listed one" >&2
  echo "chrome/build/pgo_profiles/$name"
fi

if $v8; then
  # The arguments of V8's fetch hook in Chromium's DEPS, as for Chromium's
  # script above.
  python3 "$src/v8/tools/builtins-pgo/download_profiles.py" download \
    --depot-tools "$src/third_party/depot_tools" --check-v8-revision --quiet >&2
  entry=$(listed v8)
  read -r v8_name _ <<<"$entry"
  v8_profiles=$src/v8/tools/builtins-pgo/profiles
  check_profile v8 "$v8_profiles/$v8_name" "$v8_profiles/meta.json"
  echo "V8's builtins profile is the listed one" >&2
  echo "v8/tools/builtins-pgo/profiles/$v8_name"
fi
