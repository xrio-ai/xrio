#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks that fetch-profiles.sh fetches the profiles a build asks for by
# Chromium's own scripts, and refuses each kind of profile that is not the
# listed one, against stand-ins for those scripts (fixtures/profiles.py).
set -euo pipefail
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$browser_dir" "$work/browser"
fetch=$work/browser/tools/fetch-profiles.sh
list=$work/browser/optimization_profiles.txt
src=$work/src
export XRIO_TEST_PROFILE_FETCHES=$work/fetches.txt

# A checkout as chromium_src takes one, with the stand-ins and a list that
# names what they fetch.
fresh() {
  rm -rf "$src" "$XRIO_TEST_PROFILE_FETCHES"
  mkdir -p "$src/chrome" "$src/.git"
  : >"$work/.gclient"
  : >"$src/chrome/VERSION"
  python3 "$browser_dir/tools/fixtures/profiles.py" "$src" "$work/browser"
}

# The path of the profile the list names for TARGET.
listed_path() {
  local file
  file=$(awk -v target="$1" '$1 == target { print $2 }' "$list")
  if [[ $1 == v8 ]]; then
    echo "$src/v8/tools/builtins-pgo/profiles/$file"
  else
    echo "$src/chrome/build/pgo_profiles/$file"
  fi
}

# Gives TARGET's line in the list the size and SHA-256 of its profile as it
# now is.
relist() {
  local path size sha256
  path=$(listed_path "$1")
  size=$(wc -c <"$path" | tr -d ' ')
  sha256=$(shasum -a 256 <"$path")
  awk -v target="$1" -v size="$size" -v sha256="${sha256%% *}" \
    '$1 == target { $3 = size; $4 = sha256 } { print }' "$list" >"$list.new"
  mv "$list.new" "$list"
}

# Runs the fetch with the arguments given, and fails unless it is refused
# with a message that holds MESSAGE.
refused() {
  local message=$1
  shift
  if "$fetch" "$src" "$@" >"$work/fetch.log" 2>&1; then
    die "a fetch of $* that should be refused passed"
  fi
  grep -qF -- "$message" "$work/fetch.log" || {
    cat "$work/fetch.log" >&2
    die "a fetch of $* was refused, but not for: $message"
  }
}

# Runs the fetch, its standard output in fetch.out and its standard error in
# fetch.log, and fails if it is refused.
fetched() {
  "$fetch" "$src" "$@" >"$work/fetch.out" 2>"$work/fetch.log" || {
    cat "$work/fetch.log" >&2
    die "a fetch of $* was refused"
  }
}

fresh
fetched linux chromium v8
printf 'linux\nv8\n' | diff -u - "$XRIO_TEST_PROFILE_FETCHES" || die "the fetch did not run Chromium's and V8's scripts"
[[ -f $(listed_path linux) && -f $(listed_path v8) ]] || die "the profiles were not fetched"
# A profile already fetched is checked again, and passes.
fetched linux chromium v8
# Its standard output is the paths it checked, and nothing the scripts print.
printf 'chrome/build/pgo_profiles/%s\nv8/tools/builtins-pgo/profiles/x64.profile\n' "$(<"$src/chrome/build/linux.pgo.txt")" |
  diff -u - "$work/fetch.out" || die "the fetch did not print the paths it checked, and those alone"
grep -qF "stand-in update_pgo_profiles.py:" "$work/fetch.log" || die "what Chromium's script prints does not reach standard error"

fresh
fetched linux v8
echo v8 | diff -u - "$XRIO_TEST_PROFILE_FETCHES" || die "a fetch of V8's profile alone ran Chromium's script"
[[ ! -e $(listed_path linux) ]] || die "Chromium's profile was fetched though not asked for"

fresh
fetched win chromium
echo win64 | diff -u - "$XRIO_TEST_PROFILE_FETCHES" || die "a Windows build did not fetch the win64 profile"

# A macOS build takes the arm64 Mac's profile, and only an arm64 Mac's is
# listed.
mkdir "$work/mac"
for machine in arm64 x86_64; do
  cat >"$work/mac/uname" <<EOF
#!/usr/bin/env bash
if [[ \$* == -m ]]; then echo $machine; else exec "$(command -v uname)" "\$@"; fi
EOF
  chmod +x "$work/mac/uname"
  fresh
  if [[ $machine == arm64 ]]; then
    PATH="$work/mac:$PATH" fetched mac chromium
    echo mac-arm | diff -u - "$XRIO_TEST_PROFILE_FETCHES" || die "an arm64 Mac's build did not fetch the mac-arm profile"
  else
    PATH="$work/mac:$PATH" refused "a release build for macOS is for arm64" mac chromium
  fi
done

fresh
refused "no profile 'other'" linux other
refused "no profile for the system 'android'" android chromium

# A profile changed after it was fetched, which the scripts do not fetch
# again.
fresh
fetched linux chromium v8
echo changed >>"$(listed_path linux)"
refused "is not the profile optimization_profiles.txt lists for linux" linux chromium
echo changed >>"$(listed_path v8)"
refused "is not the profile optimization_profiles.txt lists for v8" linux v8
# Removing the file a refusal names makes the next fetch fetch the profile
# again, and pass: for V8's, whose script decides by meta.json and not by the
# profile, removing the profile alone would leave the build refused.
for profile in linux v8; do
  fresh
  fetched linux chromium v8
  echo changed >>"$(listed_path "$profile")"
  refused "is not the profile optimization_profiles.txt lists for $profile" linux chromium v8
  named=$(sed -n 's/.*: remove \(.*\) and build again to fetch it again$/\1/p' "$work/fetch.log")
  [[ -n $named ]] || die "the refusal for $profile names no file to remove"
  rm "$named"
  fetched linux chromium v8
done

# A change that keeps the size, which only the SHA-256 catches.
fresh
fetched linux v8
printf 'PROFILE FOR V8\n' >"$(listed_path v8)"
refused "is not the profile optimization_profiles.txt lists for v8" linux v8

# One whose size and SHA-256 the list gives, but not the SHA-1 its name gives.
fresh
fetched linux chromium
echo changed >>"$(listed_path linux)"
relist linux
refused "SHA-1 is not the one its name gives" linux chromium

fresh
XRIO_TEST_FETCH_NOTHING=1 refused "no profile" linux chromium
XRIO_TEST_FETCH_NOTHING=1 refused "no profile" linux v8

fresh
echo "chrome-linux-other.profdata" >"$src/chrome/build/linux.pgo.txt"
refused "chrome/build/linux.pgo.txt names chrome-linux-other.profdata" linux chromium

fresh
echo "chrome-linux-other.profdata" >"$src/chrome/build/linux.pgo.txt"
awk '$1 == "linux" { $2 = "chrome-linux-other.profdata" } { print }' "$list" >"$list.new" && mv "$list.new" "$list"
refused "chrome-linux-other.profdata does not give its profile's SHA-1" linux chromium

fresh
line=$(grep '^linux ' "$list")
echo "$line" >>"$list"
refused "lists more than one profile for linux" linux chromium

fresh
sed -i.old 's/^version .*/version 1.2.3.4/' "$list"
refused "written for '1.2.3.4'" linux chromium

fresh
awk '$1 != "win64"' "$list" >"$list.new" && mv "$list.new" "$list"
refused "lists no profile for win64" win chromium
fresh
sed -i.old 's/^\(v8 [^ ]* [0-9]*\) .*/\1 short/' "$list"
refused "is not <target> <file> <size> <sha256>" linux v8

echo "fetch-profiles.sh: all cases passed"
