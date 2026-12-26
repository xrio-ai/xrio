#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks fetch-chrome-for-testing.sh, and chrome-for-testing-version.sh,
# which names the version it installs, against archives made here, which a
# stand-in curl serves in place of Google's storage, on platforms a stand-in
# uname reports, and records of its own. Last, it checks the data the scripts
# read and the runner image's reference step: that the repository's record
# reads, that its checksums pin the reference's version for
# browser/chromium_version.txt, with the same linux64 archive as
# infra/ci-runner/Dockerfile, and that the step installs that version, and not
# again as the next one, so that a Chromium version update that leaves them
# behind fails here.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() {
  cat "$work/stderr" >&2 2>/dev/null || true
  echo "$*" >&2
  exit 1
}

# The script in a copy of the repository's layout, at a version of its own.
tools=$work/repo/packages/engine/tools
mkdir -p "$tools" "$work/repo/browser" "$work/bin" "$work/storage"
cp "$here/fetch-chrome-for-testing.sh" "$here/chrome-for-testing-version.sh" "$tools/"
echo 1.2.3.4 >"$work/repo/browser/chromium_version.txt"
# Writes the record of the references for versions Chrome for Testing has no
# build of, one line for each argument.
record() { printf '%s\n' "$@" >"$tools/chrome-for-testing-references.txt"; }
record "# No lines"

cat >"$work/bin/uname" <<'EOF'
#!/usr/bin/env bash
case $1 in
  -s) echo "$XRIO_TEST_SYSTEM" ;;
  -m) echo "$XRIO_TEST_MACHINE" ;;
  *) exit 1 ;;
esac
EOF
# Serves the archive under storage/ at the URL's path, and records each URL.
# With XRIO_TEST_CUT, it writes half the archive and fails as curl does when
# a transfer is cut short. With XRIO_TEST_OTHER_RUN, another run installs its
# browser there while this one downloads.
cat >"$work/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
while (($# > 1)); do
  if [[ $1 == --output ]]; then output=$2; fi
  shift
done
echo "$1" >>"$XRIO_TEST_DOWNLOADS"
source=$XRIO_TEST_STORAGE/${1#https://storage.googleapis.com/chrome-for-testing-public/}
[[ -f $source ]] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
if [[ -n ${XRIO_TEST_OTHER_RUN:-} ]]; then
  mkdir -p "$XRIO_TEST_OTHER_RUN"
  printf '#!/bin/sh\necho Another run\n' >"$XRIO_TEST_OTHER_RUN/chrome"
  chmod +x "$XRIO_TEST_OTHER_RUN/chrome"
fi
if [[ -n ${XRIO_TEST_CUT:-} ]]; then
  head -c $(($(wc -c <"$source") / 2)) "$source" >"$output"
  exit 18
fi
cp "$source" "$output"
EOF
# Git for Windows' cygpath, which gives Windows' tar at the place
# XRIO_TEST_WINDOWS_TAR names and every other path as it is; Windows' tar,
# which unpacks a zip as its bsdtar does; and unzip, which fails on Windows,
# where the script must not need it.
cat >"$work/bin/cygpath" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == -u && $2 == 'C:\Windows\System32\tar.exe' ]]; then echo "$XRIO_TEST_WINDOWS_TAR"; else echo "$2"; fi
EOF
cat >"$work/windows-tar" <<'EOF'
#!/usr/bin/env bash
[[ $1 == -xf && $3 == -C ]] || exit 2
exec "$XRIO_TEST_UNZIP" -q "$2" -d "$4"
EOF
cat >"$work/bin/unzip" <<'EOF'
#!/usr/bin/env bash
[[ $XRIO_TEST_SYSTEM != MINGW* ]] || { echo "unzip ran on Windows" >&2; exit 1; }
exec "$XRIO_TEST_UNZIP" "$@"
EOF
XRIO_TEST_UNZIP=$(command -v unzip) || fail "unzip not found"
chmod +x "$work/bin/uname" "$work/bin/curl" "$work/bin/cygpath" "$work/windows-tar" "$work/bin/unzip"
export XRIO_TEST_UNZIP XRIO_TEST_WINDOWS_TAR=$work/windows-tar
export PATH="$work/bin:$PATH" XRIO_TEST_STORAGE=$work/storage XRIO_TEST_DOWNLOADS=$work/downloads
export XDG_CACHE_HOME=$work/cache
: >"$XRIO_TEST_DOWNLOADS"

# Puts an archive that holds one file, executable or not, at the path given
# in the storage.
publish() {
  local version=$1 platform=$2 member=$3 mode=${4:-755} archive
  archive=$work/storage/$version/$platform/chrome-$platform.zip
  mkdir -p "$(dirname "$archive")"
  python3 -I - "$archive" "$member" "$mode" <<'EOF'
import sys
import zipfile

path, member, mode = sys.argv[1], sys.argv[2], int(sys.argv[3], 8)
with zipfile.ZipFile(path, "w") as archive:
    entry = zipfile.ZipInfo(member)
    entry.create_system = 3
    entry.external_attr = (0o100000 | mode) << 16
    archive.writestr(entry, "#!/bin/sh\necho Chrome for Testing\n")
EOF
}
# Pins the SHA-256 of the archive in the storage, in place of any earlier pin
# for its version and platform.
checksums=$tools/chrome-for-testing-checksums.txt
pin() {
  local version=$1 platform=$2
  awk -v version="$version" -v platform="$platform" '!($1 == version && $2 == platform)' "$checksums" >"$work/checksums"
  echo "$version $platform $(sha256sum <"$work/storage/$version/$platform/chrome-$platform.zip" | cut -d' ' -f1)" \
    >>"$work/checksums"
  mv "$work/checksums" "$checksums"
}

# Runs the script as on the system and machine given, keeping what it prints.
fetch() {
  XRIO_TEST_SYSTEM=$1 XRIO_TEST_MACHINE=$2 bash "$tools/fetch-chrome-for-testing.sh" >"$work/stdout" 2>"$work/stderr"
}
refused() {
  if fetch "$1" "$2"; then fail "$3 was not refused"; fi
  grep -qF "$4" "$work/stderr" || fail "$3 was refused without saying '$4'"
}
downloads() { wc -l <"$XRIO_TEST_DOWNLOADS" | tr -d ' '; }
# Nothing is left of an unfinished download or unpacking.
clean() {
  [[ -z $(find "$XDG_CACHE_HOME/xrio/chrome-for-testing" -mindepth 2 -maxdepth 2 -name '.*') ]] || fail "$1 left temporary files"
}

mac_executable="chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
printf '# Pinned archives\n' >"$checksums"
publish 1.2.3.4 linux64 chrome-linux64/chrome
pin 1.2.3.4 linux64
publish 1.2.3.4 mac-arm64 "$mac_executable"
pin 1.2.3.4 mac-arm64
publish 1.2.3.4 win64 chrome-win64/chrome.exe
pin 1.2.3.4 win64

# Each platform's browser is installed in its version's directory, and its
# executable printed alone, ready to run. Git for Windows' bash names the
# system by its MSYS2 environment and Windows' version.
for layout in "Linux x86_64 chrome-linux64/chrome" "Darwin arm64 $mac_executable" \
  "MINGW64_NT-10.0-26100 x86_64 chrome-win64/chrome.exe"; do
  read -r system machine executable <<<"$layout"
  fetch "$system" "$machine" || fail "fetching on $system $machine failed"
  expected=$XDG_CACHE_HOME/xrio/chrome-for-testing/1.2.3.4/$executable
  [[ $(<"$work/stdout") == "$expected" ]] || fail "on $system $machine, the script printed $(<"$work/stdout"), not $expected"
  [[ $("$expected") == "Chrome for Testing" ]] || fail "the browser installed on $system $machine does not run"
done
[[ $(downloads) == 3 ]] || fail "the script downloaded $(downloads) archives for three platforms"
grep -qxF https://storage.googleapis.com/chrome-for-testing-public/1.2.3.4/mac-arm64/chrome-mac-arm64.zip \
  "$XRIO_TEST_DOWNLOADS" || fail "the script did not download from Google's storage"
clean "an installation"

# An installed browser is kept, without a download.
rm -r "$work/storage/1.2.3.4"
fetch Linux x86_64 || fail "an installed browser was not kept"
[[ $(<"$work/stdout") == "$XDG_CACHE_HOME/xrio/chrome-for-testing/1.2.3.4/chrome-linux64/chrome" ]] ||
  fail "the script printed $(<"$work/stdout") for an installed browser"
[[ $(downloads) == 3 ]] || fail "an installed browser was downloaded again"

# A browser that another run installed while this one downloaded is kept, and
# this run's copy is not moved into it.
publish 1.2.3.4 linux64 chrome-linux64/chrome
other=$work/cache-other/xrio/chrome-for-testing/1.2.3.4/chrome-linux64
XDG_CACHE_HOME=$work/cache-other XRIO_TEST_OTHER_RUN=$other fetch Linux x86_64 ||
  fail "a browser that another run installed first failed this run"
[[ $(<"$work/stdout") == "$other/chrome" && $("$other/chrome") == "Another run" ]] ||
  fail "a browser that another run installed first was not kept"
[[ ! -e $other/chrome-linux64 ]] || fail "this run's copy was moved into another run's browser"
grep -qF "Another run installed Chrome for Testing 1.2.3.4 in $other first; keeping it" "$work/stderr" ||
  fail "the script did not say that another run had installed the browser"

# A version or platform that the checksums do not pin is refused before any
# download, so that a Chromium version update which leaves them behind shows.
refused Darwin x86_64 "a platform without a checksum" "pins Chrome for Testing 1.2.3.4 for linux64, mac-arm64, win64, not for mac-x64"
echo 1.2.3.5 >"$work/repo/browser/chromium_version.txt"
publish 1.2.3.5 linux64 chrome-linux64/chrome
refused Linux x86_64 "a version without a checksum" \
  "pins no Chrome for Testing 1.2.3.5, the reference for browser/chromium_version.txt; add its checksums there"
[[ $(downloads) == 4 ]] || fail "the script downloaded an archive without a checksum"
[[ ! -e $XDG_CACHE_HOME/xrio/chrome-for-testing/1.2.3.5 ]] || fail "a refused version got a directory"
# A line of the record for another Chromium version gives 1.2.3.5 nothing.
record "1.2.3.6 1.2.3.4"
refused Linux x86_64 "a version the record names no reference for" "pins no Chrome for Testing 1.2.3.5"
# Where the record gives Chrome for Testing 1.2.3.4 for Chromium 1.2.3.5,
# that version is installed for it.
record "# Chromium 1.2.3.5 is 1.2.3.4 with chrome/VERSION alone changed." "1.2.3.6 1.2.3.3" "1.2.3.5 1.2.3.4"
XDG_CACHE_HOME=$work/cache-recorded fetch Linux x86_64 || fail "the reference the record gives was not installed"
[[ $(<"$work/stdout") == "$work/cache-recorded/xrio/chrome-for-testing/1.2.3.4/chrome-linux64/chrome" ]] ||
  fail "for the reference the record gives, the script printed $(<"$work/stdout")"
[[ $(tail -n 1 "$XRIO_TEST_DOWNLOADS") == https://storage.googleapis.com/chrome-for-testing-public/1.2.3.4/linux64/chrome-linux64.zip ]] ||
  fail "the script did not download the reference the record gives"
# A line read as the parity harness reads it (tests/reference/ReferenceVersion.ts):
# blanks around and between its versions, and a carriage return at its end,
# are left out, and so is a comment after blanks.
printf '  # Evidence\r\n\r\n\t1.2.3.5 \t 1.2.3.4  \r\n' >"$tools/chrome-for-testing-references.txt"
[[ $(bash "$tools/chrome-for-testing-version.sh" 2>"$work/stderr") == 1.2.3.4 ]] ||
  fail "a record line with blanks and a carriage return did not give its reference"
# A malformed record installs nothing, whatever its other lines give.
for malformed in "1.2.3.5" "1.2.3.5 1.2.3.4 1.2.3.3" "1.2.3.5 latest" "1.2.3.5 1.2.3.4 # a comment" \
  "1.2.3.5 1.2.03.4" "1.2.3.5,1.2.3.4"; do
  record "1.2.3.6 1.2.3.3" "$malformed"
  refused Linux x86_64 "the record line '$malformed'" "line 2: write a Chromium version and a Chrome for Testing version"
done
record "1.2.3.5 1.2.3.5"
refused Linux x86_64 "a record line for a version itself" "line 1: a version needs no line for itself"
record "1.2.3.5 1.2.3.4" "1.2.3.5 1.2.3.3"
refused Linux x86_64 "two record lines for one version" "line 2: a second line for 1.2.3.5"
rm "$tools/chrome-for-testing-references.txt"
refused Linux x86_64 "a missing record" "chrome-for-testing-references.txt is missing"
record "# No lines"
refused FreeBSD amd64 "a platform without archives" "Chrome for Testing has no archive for FreeBSD on amd64"
XRIO_TEST_WINDOWS_TAR=$work/missing-tar refused MINGW64_NT-10.0-26100 x86_64 "Windows without its own tar" \
  "Windows' tar is missing at $work/missing-tar"
echo 1.2.3.5 linux64 not-a-checksum >>"$checksums"
refused Linux x86_64 "a malformed checksum" "has a malformed line for Chrome for Testing 1.2.3.5 on linux64"
echo 1.2.3.4 >"$work/repo/browser/chromium_version.txt"

# An archive that differs from its checksum, a download cut short, a 404 and an
# archive without the browser each install nothing.
publish 1.2.3.4 linux-arm64 chrome-linux-arm64/chrome
pin 1.2.3.4 linux-arm64
publish 1.2.3.4 linux-arm64 chrome-linux-arm64/other
refused Linux aarch64 "a changed archive" "does not have the SHA-256 that"
publish 1.2.3.4 linux-arm64 chrome-linux-arm64/chrome
export XRIO_TEST_CUT=yes
refused Linux aarch64 "a download cut short" "could not download"
unset XRIO_TEST_CUT
rm "$work/storage/1.2.3.4/linux-arm64/chrome-linux-arm64.zip"
refused Linux aarch64 "a missing archive" "could not download"
publish 1.2.3.4 linux-arm64 chrome-linux-arm64/chrome 644
pin 1.2.3.4 linux-arm64
refused Linux aarch64 "an archive without an executable browser" "has no executable chrome-linux-arm64/chrome"
[[ ! -e $XDG_CACHE_HOME/xrio/chrome-for-testing/1.2.3.4/chrome-linux-arm64 ]] || fail "a failed download installed a browser"
clean "a failed download"

# A browser directory without its executable is not taken for an installed
# browser.
mkdir "$XDG_CACHE_HOME/xrio/chrome-for-testing/1.2.3.4/chrome-linux-arm64"
refused Linux aarch64 "a damaged installation" "has no executable chrome-linux-arm64/chrome; remove it"

# Without XDG_CACHE_HOME, the browser goes under ~/.cache.
publish 1.2.3.4 mac-arm64 "$mac_executable"
env -u XDG_CACHE_HOME HOME="$work/home" XRIO_TEST_SYSTEM=Darwin XRIO_TEST_MACHINE=arm64 \
  bash "$tools/fetch-chrome-for-testing.sh" >"$work/stdout" 2>"$work/stderr" ||
  fail "fetching without XDG_CACHE_HOME failed"
[[ $(<"$work/stdout") == "$work/home/.cache/xrio/chrome-for-testing/1.2.3.4/$mac_executable" ]] ||
  fail "without XDG_CACHE_HOME, the browser went to $(<"$work/stdout")"

# An empty or relative XDG_CACHE_HOME is ignored too: a relative one would put
# the browser under the current directory, and print a path that holds only
# from there.
for cache_home in "" cache; do
  mkdir -p "$work/relative-$cache_home"
  (cd "$work/relative-$cache_home" && XDG_CACHE_HOME=$cache_home HOME="$work/home-$cache_home" XRIO_TEST_SYSTEM=Darwin \
    XRIO_TEST_MACHINE=arm64 bash "$tools/fetch-chrome-for-testing.sh" >"$work/stdout" 2>"$work/stderr") ||
    fail "fetching with XDG_CACHE_HOME='$cache_home' failed"
  [[ $(<"$work/stdout") == "$work/home-$cache_home/.cache/xrio/chrome-for-testing/1.2.3.4/$mac_executable" ]] ||
    fail "with XDG_CACHE_HOME='$cache_home', the browser went to $(<"$work/stdout")"
done

# The repository's own checksums pin the reference's version for
# browser/chromium_version.txt for the two platforms Xrio is developed on and
# for Windows, whose CI jobs start a Session from it, and the same linux64
# archive as the CI runner image's reference, so that a Chromium version
# update that misses either fails here rather than on a developer's machine.
: >"$work/stderr"
repository=$(cd "$here/../../.." && pwd)
version=$(bash "$here/chrome-for-testing-version.sh" 2>"$work/stderr") ||
  fail "chrome-for-testing-version.sh cannot read the repository's chrome-for-testing-references.txt"
pinned() {
  awk -v version="$version" -v platform="$1" '$1 == version && $2 == platform { print $3 }' \
    "$here/chrome-for-testing-checksums.txt"
}
for platform in linux64 mac-arm64 win64; do
  [[ $(pinned "$platform") =~ ^[0-9a-f]{64}$ ]] ||
    fail "chrome-for-testing-checksums.txt pins no $platform archive of Chrome for Testing $version, the reference for browser/chromium_version.txt"
done
dockerfile=$repository/infra/ci-runner/Dockerfile
declared() { sed -n "s/^ARG $1=//p" "$dockerfile"; }
[[ $(pinned linux64) == "$(declared REFERENCE_SHA256)" ]] ||
  fail "chrome-for-testing-checksums.txt and REFERENCE_SHA256 in infra/ci-runner/Dockerfile pin different linux64 archives"
# A move to a new version has the reference step install what the version file
# names, and not again as the next version: the step reads all four arguments,
# so one left out or left stale fails only in the deployment after the merge.
[[ $(declared REFERENCE_VERSION) == "$version" ]] ||
  fail "REFERENCE_VERSION in infra/ci-runner/Dockerfile is not $version, the reference for browser/chromium_version.txt"
for argument in NEXT_REFERENCE_VERSION NEXT_REFERENCE_SHA256; do
  grep -q "^ARG $argument=" "$dockerfile" ||
    fail "infra/ci-runner/Dockerfile declares no $argument: keep it, empty when no move is open"
done
[[ $(declared NEXT_REFERENCE_VERSION) != "$version" ]] ||
  fail "NEXT_REFERENCE_VERSION in infra/ci-runner/Dockerfile is $version, the reference for browser/chromium_version.txt: empty it and NEXT_REFERENCE_SHA256"

echo "fetch-chrome-for-testing.sh: pinned archives install once per version and platform, the record's reference in place of a version it gives one for; unpinned, changed, cut-short and incomplete ones install nothing, nor does a malformed record; the repository pins its reference, and its runner image installs it"
