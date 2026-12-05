#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a release's macOS archive on a Mac, as a user downloads it, before
# the release is published:
#
#   check-mac-archive.sh ad-hoc <unsigned> <signed> <sums> <out>
#   check-mac-archive.sh developer-id <team> <unsigned> <signed> <sums> <out>
#
# <team> is the Team ID of the Developer ID certificate the release signs
# with, ten capitals and digits, which every signed part must name.
# <unsigned> is the archive browser/tools/pack.py packed from the build, the
# one the release's folder held; <signed> is the archive downloaded from the
# draft release, its app as the release workflow signed it; <sums> is the
# draft's SHA256SUMS, downloaded beside it. <out> is a folder that must not
# exist: the signed archive is unpacked there and left there, so that the
# browser's checks run on the app as a user unpacks it.
#
# In order, it refuses, with the reason:
# 1. a signed archive whose SHA-256 is not the one <sums> gives its name;
# 2. an archive that does not hold one app at its top;
# 3. a signed app that `codesign --verify --deep --strict` refuses;
# 4. a part whose signature is not the one the mode gives it: the check of
#    infra/release/sign-mac-app.py, which reads each part's options,
#    entitlements, signer and timestamp against the records, by Chromium's
#    list of parts in the unsigned archive's packaging folder. In
#    developer-id it names a part that carries disable-library-validation
#    or get-task-allow, or lacks an option Chromium's list gives it, a part
#    that is not signed or names a team other than <team>, and any other
#    Mach-O file in the app that is not signed, carries either of those
#    entitlements or names another team;
# 5. in developer-id alone, an app whose stapled ticket `xcrun stapler
#    validate` refuses, or that Gatekeeper (`spctl --assess --type execute`)
#    refuses. An ad-hoc app, a rehearsal's, has no ticket and Gatekeeper
#    refuses it by design, so ad-hoc says it skipped both.
# Then it prints the absolute path of the app's executable, which
# XRIO_BROWSER_PATH takes for the browser's checks from any folder.
#
# The unsigned archive is unpacked into a folder of its own, removed on
# every exit. It runs under the bash macOS ships, 3.2, as under a newer one,
# and needs Python 3.11 or later as python3, for Chromium's signing scripts.
set -euo pipefail

die() {
  echo "check-mac-archive.sh: $*" >&2
  exit 1
}

usage="usage: check-mac-archive.sh ad-hoc <unsigned> <signed> <sums> <out>, or developer-id <team> <unsigned> <signed> <sums> <out>"
if (($# < 1)); then die "$usage"; fi
mode=$1
shift
team=()
if [[ $mode == developer-id ]]; then
  if (($# < 1)); then die "$usage"; fi
  if [[ ! $1 =~ ^[A-Z0-9]{10}$ ]]; then die "$1 is not a Team ID of ten capitals and digits"; fi
  team=(--team "$1")
  shift
elif [[ $mode != ad-hoc ]]; then
  die "$mode is neither ad-hoc nor developer-id"
fi
if (($# != 4)); then die "$usage"; fi
unsigned=$1
signed=$2
sums=$3
out=$4
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
for file in "$unsigned" "$signed" "$sums"; do
  if [[ ! -f $file || -L $file ]]; then die "$file is not a file"; fi
done
if [[ -e $out || -L $out ]]; then die "$out exists already: name a new folder"; fi

name=${signed##*/}
sum=$(shasum --algorithm 256 "$signed") || die "$signed cannot be read"
sum=${sum%% *}
# SHA256SUMS as sha256sum --binary writes it: the SHA-256, then " *" and the name.
listed=$(awk -v name="$name" '{ file = substr($0, 67) } substr($0, 65, 2) == " *" && file == name { print substr($0, 1, 64) }' "$sums")
if [[ -z $listed ]]; then die "$sums names no $name"; fi
if [[ $listed != "$sum" ]]; then die "$name's SHA-256 is $sum, not $listed as $sums gives it"; fi

unpacked=$(mktemp -d)
trap 'rm -rf "$unpacked"' EXIT
# The one app at FOLDER's top, or a refusal.
app_of() { # <folder> <archive>
  local apps
  apps=$(find "$1" -mindepth 1 -maxdepth 1 -name '*.app' -type d)
  if [[ -z $apps || $apps == *$'\n'* ]]; then die "$2 holds no single app at its top"; fi
  echo "$apps"
}
tar -xJf "$unsigned" -C "$unpacked" || die "$unsigned cannot be unpacked"
app_of "$unpacked" "$unsigned" >/dev/null
mkdir "$out"
out=$(cd "$out" && pwd) || die "$out cannot be read"
tar -xJf "$signed" -C "$out" || die "$signed cannot be unpacked"
app=$(app_of "$out" "$signed") || exit 1

if [[ $(uname -s) != Darwin ]]; then die "the signatures are read with codesign, which only macOS has"; fi
codesign --verify --deep --strict --verbose=2 "$app" >&2 || die "codesign refuses the signed app"
python3 -I "$here/sign-mac-app.py" check "$mode" ${team[@]+"${team[@]}"} "$unpacked" "$out" >&2 ||
  die "the signed app's parts are not signed as $mode signs them"
if [[ $mode == developer-id ]]; then
  xcrun stapler validate "$app" >&2 || die "the signed app's stapled ticket does not validate"
  spctl --assess --type execute --verbose=2 "$app" >&2 || die "Gatekeeper refuses the signed app"
else
  echo "check-mac-archive.sh: ad-hoc: the ticket and Gatekeeper's assessment are not checked, since an ad-hoc app has no ticket and Gatekeeper refuses it" >&2
fi
executable=$(python3 -I -c '
import plistlib, sys
name = plistlib.load(open(sys.argv[1], "rb")).get("CFBundleExecutable")
if not isinstance(name, str) or not name or "/" in name:
    sys.exit(1)
print(name)
' "$app/Contents/Info.plist") || die "$app's Info.plist names no executable"
if [[ ! -f $app/Contents/MacOS/$executable || -L $app/Contents/MacOS/$executable ]]; then
  die "$app holds no executable $executable"
fi
echo "$app/Contents/MacOS/$executable"
