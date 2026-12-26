#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Downloads Chrome for Testing of Xrio Browser's Chromium version, the browser
# for integration tests on a machine without a build of Xrio Browser. Unlike
# Google Chrome, it never updates itself. Xrio itself never downloads it.
#
# Usage: fetch-chrome-for-testing.sh
#
# The version is the one chrome-for-testing-version.sh, beside this script,
# prints: browser/chromium_version.txt's, or the one that
# chrome-for-testing-references.txt gives in its place where Chrome for
# Testing publishes no build of it. The archive for this machine's platform
# must have the SHA-256 that chrome-for-testing-checksums.txt gives for that
# version and platform, and a version or platform without one is refused. The browser goes in
# $XDG_CACHE_HOME/xrio/chrome-for-testing/<version>/ only once its archive has
# downloaded whole and passed that check, and a browser already there is kept.
# An unset, empty or relative XDG_CACHE_HOME, which the XDG Base Directory
# Specification says to ignore, means ~/.cache, on macOS too: this is a test
# tool's download, not Xrio's own data. The script prints the
# browser's executable, for the tests' XRIO_BROWSER_PATH, and nothing else on
# standard output. Run the tests only if it succeeds, since they take an empty
# XRIO_BROWSER_PATH for a browser that fails to start:
#
#   browser=$(packages/engine/tools/fetch-chrome-for-testing.sh) &&
#     XRIO_BROWSER_PATH=$browser pnpm test:integration
#
# On Windows it runs in Git for Windows' bash, which writes the path in its
# own form, /c/...; `cygpath -w` gives the form Node reads.
set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

(($# == 0)) || die "usage: fetch-chrome-for-testing.sh"
for tool in curl sha256sum; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
checksums=$here/chrome-for-testing-checksums.txt
version=$(bash "$here/chrome-for-testing-version.sh")

# Chrome for Testing's names for the platforms it publishes archives for.
case $(uname -s)/$(uname -m) in
  Linux/x86_64) platform=linux64 ;;
  Linux/aarch64) platform=linux-arm64 ;;
  Darwin/arm64) platform=mac-arm64 ;;
  Darwin/x86_64) platform=mac-x64 ;;
  # Git for Windows' bash, which names the system by its MSYS2 environment and Windows' version.
  MINGW64_NT-*/x86_64 | MSYS_NT-*/x86_64) platform=win64 ;;
  *) die "Chrome for Testing has no archive for $(uname -s) on $(uname -m)" ;;
esac
case $platform in
  linux*) executable=chrome-$platform/chrome ;;
  mac*) executable="chrome-$platform/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" ;;
  win*) executable=chrome-$platform/chrome.exe ;;
esac
# Unpacks the zip $1 into the folder $2: on Windows with Windows' own tar, a
# bsdtar that reads zips, since some Git for Windows installs have no unzip
# and Git's own tar reads no zip; it is named by its full path, so that Git's
# is never the one run.
if [[ $platform == win* ]]; then
  windows_tar=$(cygpath -u 'C:\Windows\System32\tar.exe')
  [[ -f $windows_tar ]] || die "Windows' tar is missing at $windows_tar"
  unpack() { "$windows_tar" -xf "$(cygpath -w "$1")" -C "$(cygpath -w "$2")"; }
else
  command -v unzip >/dev/null || die "unzip not found"
  unpack() { unzip -q "$1" -d "$2"; }
fi

sha256=$(awk -v version="$version" -v platform="$platform" '$1 == version && $2 == platform { print $3 }' "$checksums")
if [[ -z $sha256 ]]; then
  pinned=$(awk -v version="$version" '$1 == version { printf "%s%s", separator, $2; separator = ", " }' "$checksums")
  [[ -n $pinned ]] ||
    die "$checksums pins no Chrome for Testing $version, the reference for browser/chromium_version.txt; add its checksums there, as the file says"
  die "$checksums pins Chrome for Testing $version for $pinned, not for $platform"
fi
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "$checksums has a malformed line for Chrome for Testing $version on $platform"

cache=$HOME/.cache
[[ ${XDG_CACHE_HOME:-} != /* ]] || cache=$XDG_CACHE_HOME
directory=$cache/xrio/chrome-for-testing/$version
installed=$directory/chrome-$platform
if [[ -e $installed ]]; then
  [[ -x $directory/$executable ]] || die "$installed has no executable $executable; remove it and run again"
  echo "$directory/$executable"
  exit 0
fi

mkdir -p "$directory"
# Downloaded and unpacked next to the browser's place, so that moving it there
# is atomic.
archive=$(mktemp "$directory/.chrome-$platform.zip.XXXXXX")
unpacked=$(mktemp -d "$directory/.chrome-$platform.XXXXXX")
trap 'rm -rf "$archive" "$unpacked"' EXIT

url=https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/chrome-$platform.zip
echo "Downloading Chrome for Testing $version for $platform from $url" >&2
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
  --output "$archive" "$url" || die "could not download $url"
[[ $(sha256sum <"$archive" | cut -d' ' -f1) == "$sha256" ]] ||
  die "the download from $url does not have the SHA-256 that $checksums gives"
unpack "$archive" "$unpacked" || die "could not unpack the download from $url"
[[ -x $unpacked/$executable ]] || die "the download from $url has no executable $executable"
# Another run may have finished first while this one downloaded; its browser
# came from the same archive, so it is kept. The check and the move are two
# steps: a run that finished between them would get this copy inside its
# browser's directory, unused.
if [[ -e $installed ]]; then
  echo "Another run installed Chrome for Testing $version in $installed first; keeping it" >&2
else
  mv "$unpacked/chrome-$platform" "$installed"
  echo "Installed Chrome for Testing $version in $installed" >&2
fi
echo "$directory/$executable"
