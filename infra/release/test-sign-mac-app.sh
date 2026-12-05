#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks sign-mac.sh ad-hoc, and so sign-mac-app.py, on a Mac, on a fixture
# app laid out as Chromium's signing scripts name its parts:
#
#   test-sign-mac-app.sh <src>
#
# <src> is the src folder of a Chromium checkout of the version Xrio Browser
# is built from, which it only reads. Its packaging folder is the one the
# build writes, made here from <src> as the build makes it for Xrio Browser:
# Chromium's signing scripts, their build-time settings filled in, and
# Chromium's three entitlements files. Its app holds a small executable or
# library at each part's place, and libffmpeg.dylib; the app's executable
# loads the framework, as the browser's does.
#
# It holds that each part is signed with the options and entitlements
# Chromium's own files give it, written out here, as a rehearsal changes them,
# and with no secure timestamp, and that the signed app loads its framework;
# that the check of a signature with the Developer ID refuses that app, naming
# disable-library-validation, the options it lacks, and a part re-signed with
# get-task-allow; that check-mac-archive.sh, on archives packed here with
# tar, the app at the top of each as in the release's, passes the app in
# ad-hoc and prints an executable that loads its framework, refuses it in
# developer-id, naming its missing team once, by its part, and refuses an
# app changed after signing; that a packaging folder whose entitlements
# differ from mac-entitlements.txt, or grant one as anything but true, is
# refused, so that the record is held to Chromium's files at <src>'s
# version; and that so is a signing script whose SHA-256 is not the one
# mac-signing-scripts.txt records, which holds that record to <src>'s scripts
# too. It signs ad hoc alone: no certificate, keychain or network is used.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)

fail() {
  echo "$*" >&2
  exit 1
}

(($# == 1)) || fail "usage: test-sign-mac-app.sh <src>"
src=$(cd "$1" && pwd)
[[ $(uname -s) == Darwin ]] || fail "test-sign-mac-app.sh signs with codesign, which only macOS has"
[[ -f $src/chrome/installer/mac/signing/parts.py ]] || fail "$src is not a Chromium checkout's src folder"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The packaging folder, as chrome/installer/mac:copies writes it for a build
# that is not Google Chrome's and holds no updater, with ANGLE linked in.
packaging=$work/input/Chromium\ Packaging
mkdir -p "$packaging/signing"
sources=$(sed -n '/^mac_signing_sources = \[/,/^\]/s/^ *"\(signing\/[a-z_]*\.py\)",$/\1/p' \
  "$src/chrome/installer/mac/mac_signing_sources.gni")
[[ -n $sources ]] || fail "mac_signing_sources.gni lists no signing script"
while IFS= read -r source; do cp "$src/chrome/installer/mac/$source" "$packaging/signing/"; done <<<"$sources"
# shellcheck source=/dev/null
version=$(source "$src/chrome/VERSION" && echo "$MAJOR.$MINOR.$BUILD.$PATCH")
sed -e 's/@GEN_HEADER@/Made by test-sign-mac-app.sh./' -e 's/@IS_CHROME_BRANDED@/False/' \
  -e 's/@ENABLE_UPDATER@/False/' -e 's/@USE_STATIC_ANGLE@/True/' -e 's/@PRODUCT_FULLNAME@/Chromium/' \
  -e 's/@MAC_BUNDLE_ID@/org.chromium.Chromium/' -e "s/@MAJOR@.@MINOR@.@BUILD@.@PATCH@/$version/" \
  "$src/chrome/installer/mac/signing/build_props_config.py.in" >"$packaging/signing/build_props_config.py"
! grep -nE '@[A-Z_]+@' "$packaging/signing/build_props_config.py" || fail "build_props_config.py.in has a setting not filled in"
for name in app-entitlements.plist helper-renderer-entitlements.plist helper-gpu-entitlements.plist; do
  cp "$src/chrome/app/$name" "$packaging/"
done

# The fixture app.
cat >"$work/main.c" <<'EOF'
int framework_part(void);
int main(void) { return framework_part(); }
EOF
cat >"$work/helper.c" <<'EOF'
int main(void) { return 0; }
EOF
cat >"$work/library.c" <<'EOF'
int framework_part(void) { return 0; }
EOF
app=$work/input/Chromium.app
framework_name="Chromium Framework"
framework=$app/Contents/Frameworks/$framework_name.framework
current=$framework/Versions/$version
plist() { # <file> <identifier> <executable> <package type>
  mkdir -p "${1%/*}"
  plutil -create xml1 "$1"
  plutil -insert CFBundleIdentifier -string "$2" "$1"
  plutil -insert CFBundleExecutable -string "$3" "$1"
  plutil -insert CFBundleShortVersionString -string "$version" "$1"
  plutil -insert CFBundlePackageType -string "$4" "$1"
}
mkdir -p "$current/Helpers" "$current/Libraries" "$app/Contents/MacOS"
cc -dynamiclib -install_name "@executable_path/../Frameworks/$framework_name.framework/$framework_name" \
  -o "$current/$framework_name" "$work/library.c"
plist "$current/Resources/Info.plist" org.chromium.Chromium.framework "$framework_name" FMWK
ln -s "$version" "$framework/Versions/Current"
for link in "$framework_name" Resources Helpers Libraries; do ln -s "Versions/Current/$link" "$framework/$link"; done
cc -o "$app/Contents/MacOS/Chromium" "$work/main.c" "$current/$framework_name"
plist "$app/Contents/Info.plist" org.chromium.Chromium Chromium APPL
cc -o "$work/helper" "$work/helper.c"
for helper in "" " (Renderer)" " (GPU)" " (Alerts)" " (Aperitif)" " (Aperitif Renderer)" " (Aperitif GPU)" \
  " (Aperitif Alerts)"; do
  bundle="$current/Helpers/Chromium Helper$helper.app"
  mkdir -p "$bundle/Contents/MacOS"
  cp "$work/helper" "$bundle/Contents/MacOS/Chromium Helper$helper"
  plist "$bundle/Contents/Info.plist" org.chromium.Chromium.helper "Chromium Helper$helper" APPL
done
for tool in chrome_crashpad_handler app_mode_loader web_app_shortcut_copier; do
  cp "$work/helper" "$current/Helpers/$tool"
done
for library in libaperitif libvk_swiftshader libvulkan libffmpeg; do
  cc -dynamiclib -install_name "@rpath/$library.dylib" -o "$current/Libraries/$library.dylib" "$work/library.c"
done

bash "$here/sign-mac.sh" ad-hoc "$work/input" "$work/out" >"$work/signed.log" 2>&1 || {
  cat "$work/signed.log" >&2
  fail "sign-mac.sh ad-hoc refused the fixture app"
}
signed=$work/out/Chromium.app
signed_framework=$signed/Contents/Frameworks/$framework_name.framework

# Each part's options, as codesign lists a signature's flags, and its
# entitlements, as Chromium's parts.py and entitlements files give them and
# a rehearsal changes them: no `library` or `restrict`, and
# disable-library-validation on each part with the hardened runtime.
hardened="adhoc,kill,runtime"
dlv=com.apple.security.cs.disable-library-validation
app_entitlements="com.apple.security.cs.disable-library-validation com.apple.security.device.audio-input com.apple.security.device.bluetooth com.apple.security.device.camera com.apple.security.device.print com.apple.security.device.usb com.apple.security.personal-information.location com.apple.security.personal-information.photos-library"
jit="com.apple.security.cs.allow-jit $dlv"
expected=(
  "$signed|$hardened|$app_entitlements"
  "$signed_framework|adhoc|"
  "$signed_framework/Helpers/Chromium Helper.app|$hardened|$dlv"
  "$signed_framework/Helpers/Chromium Helper (Renderer).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (GPU).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Alerts).app|$hardened|$dlv"
  "$signed_framework/Helpers/Chromium Helper (Aperitif).app|$hardened|$dlv"
  "$signed_framework/Helpers/Chromium Helper (Aperitif Renderer).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Aperitif GPU).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Aperitif Alerts).app|$hardened|$dlv"
  "$signed_framework/Helpers/chrome_crashpad_handler|$hardened|$dlv"
  "$signed_framework/Helpers/app_mode_loader|$hardened|$dlv"
  "$signed_framework/Helpers/web_app_shortcut_copier|$hardened|$dlv"
)
for library in libaperitif libvk_swiftshader libvulkan libffmpeg; do
  expected+=("$signed_framework/Libraries/$library.dylib|adhoc|")
done
for line in "${expected[@]}"; do
  IFS='|' read -r part options entitlements <<<"$line"
  shown=$(codesign --display --verbose=2 "$part" 2>&1 | sed -nE 's/^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\).*/\1/p')
  sorted=$(tr , '\n' <<<"$shown" | sort | paste -sd , -)
  [[ $sorted == "$options" ]] || fail "${part#"$work"/} is signed with the options $shown, not $options"
  # An ad-hoc signature asks Apple's timestamp server nothing.
  if codesign --display --verbose=2 "$part" 2>&1 | grep -q '^Timestamp='; then
    fail "${part#"$work"/}'s ad-hoc signature has a secure timestamp"
  fi
  granted=$(codesign --display --entitlements - --xml "$part" 2>/dev/null | python3 -I -c '
import plistlib, sys
shown = sys.stdin.buffer.read()
granted = plistlib.loads(shown) if shown.strip() else {}
if any(value is not True for value in granted.values()):
    sys.exit("an entitlement is not granted as true")
print(" ".join(sorted(granted)))
') || fail "${part#"$work"/}: its entitlements cannot be read, or one is not true"
  [[ $granted == "$entitlements" ]] || fail "${part#"$work"/} holds the entitlements '$granted', not '$entitlements'"
done
codesign --verify --deep --strict "$signed" || fail "the signed app does not verify"
"$signed/Contents/MacOS/Chromium" || fail "the signed app does not load its framework"
[[ ! -e $work/out/notary-submission.json ]] || fail "an ad-hoc signature was submitted to Apple"

# The check of a signature with the Developer ID refuses the rehearsal's app
# by its parts' names in Chromium's list: what it carries, and the options it
# lacks; and an app any part
# of which carries get-task-allow.
python3 -I "$here/sign-mac-app.py" check ad-hoc "$work/input" "$work/out" >"$work/check.log" 2>&1 || {
  cat "$work/check.log" >&2
  fail "check ad-hoc refuses the app sign-mac.sh signed ad hoc"
}

# check-mac-archive.sh, on the fixture laid out as the release's archives
# are, the app at the top of each, though packed with tar and not pack.py:
# the unsigned archive with its packaging folder, and the signed app's
# archive with the line SHA256SUMS gives it. In ad-hoc it passes and prints
# the executable, which loads its framework; in developer-id it refuses the
# rehearsal's signature; and it refuses an app changed after signing.
name=xrio-browser-$version-darwin-arm64.tar.xz
tar -cJf "$work/unsigned.tar.xz" -C "$work/input" .
mkdir "$work/draft"
tar -cJf "$work/draft/$name" -C "$work/out" Chromium.app
(cd "$work/draft" && shasum --algorithm 256 --binary "$name" >"$work/SHA256SUMS")
arguments=("$work/unsigned.tar.xz" "$work/draft/$name" "$work/SHA256SUMS")
# <out> given relative to the folder it runs in, so that the executable's
# path, printed absolute, holds from any folder.
executable=$(cd "$work" && bash "$here/check-mac-archive.sh" ad-hoc "${arguments[@]}" archive 2>"$work/archive.log") || {
  cat "$work/archive.log" >&2
  fail "check-mac-archive.sh ad-hoc refuses the archive of the app sign-mac.sh signed ad hoc"
}
[[ $executable == "$work/archive/Chromium.app/Contents/MacOS/Chromium" ]] ||
  fail "check-mac-archive.sh ad-hoc printed '$executable', not the unpacked app's executable"
"$executable" || fail "the app check-mac-archive.sh unpacked does not load its framework"
archive_refuses() { # <mode, and its Team ID> <what the refusal says> <the case>
  rm -rf "$work/archive"
  # shellcheck disable=SC2086 # <mode> is the mode, and with developer-id its Team ID.
  if bash "$here/check-mac-archive.sh" $1 "${arguments[@]}" "$work/archive" >"$work/archive.out" 2>"$work/archive.log"; then
    fail "check-mac-archive.sh $1 passes $3"
  fi
  grep -qF -- "$2" "$work/archive.log" || {
    cat "$work/archive.log" >&2
    fail "check-mac-archive.sh $1 refuses $3 without saying \"$2\""
  }
}
archive_refuses "developer-id ABCDE12345" "helper-app carries $dlv, which a signature with the Developer ID never does" \
  "the rehearsal's signature"
archive_refuses "developer-id ABCDE12345" "app names the team not set, not ABCDE12345" \
  "the app, whose ad-hoc signature names no team"
# The app's own part, not a helper's, which the line above also matches; and
# named once, by its part, not again by its executable's path.
grep -qE -- "(: |; )app names the team not set, not ABCDE12345" "$work/archive.log" ||
  fail "check-mac-archive.sh developer-id does not name the app's part as naming no team"
[[ $(grep -oF -- "Chromium.app/Contents/MacOS/Chromium names the team" "$work/archive.log" | wc -l) -eq 0 ]] ||
  fail "the app's executable is named twice: by its part and by its path"
cp -R "$work/out/Chromium.app" "$work/changed.app"
echo changed >"$work/changed.app/Contents/Resources-added"
mkdir "$work/changed"
mv "$work/changed.app" "$work/changed/Chromium.app"
tar -cJf "$work/draft/$name" -C "$work/changed" Chromium.app
(cd "$work/draft" && shasum --algorithm 256 --binary "$name" >"$work/SHA256SUMS")
archive_refuses ad-hoc "codesign refuses the signed app" "an app with a file added after signing"

developer_id_refuses() { # <what the refusal says> <the case>
  if python3 -I "$here/sign-mac-app.py" check developer-id --team ABCDE12345 "$work/input" "$work/out" >"$work/check.log" 2>&1; then
    fail "check developer-id passes $2"
  fi
  grep -qF -- "$1" "$work/check.log" || {
    cat "$work/check.log" >&2
    fail "check developer-id refuses $2 without saying \"$1\""
  }
}
developer_id_refuses "helper-app carries $dlv, which a signature with the Developer ID never does" \
  "a part that carries disable-library-validation"
developer_id_refuses "helper-app lacks the options ['library-validation', 'restrict'] Chromium's list gives it" \
  "a part that lacks options Chromium's list gives it"
printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>' \
  '<key>com.apple.security.get-task-allow</key><true/></dict></plist>' >"$work/get-task-allow.plist"
codesign --force --sign - --options kill,runtime --entitlements "$work/get-task-allow.plist" \
  "$signed_framework/Helpers/app_mode_loader" 2>/dev/null
developer_id_refuses "app-mode-app carries com.apple.security.get-task-allow, which a signature with the Developer ID never does" \
  "a part that carries get-task-allow"

# A packaging folder whose entitlements differ from the record is refused.
refused() { # <what the refusal says> <the case>
  rm -rf "$work/out"
  if bash "$here/sign-mac.sh" ad-hoc "$work/input" "$work/out" >"$work/refused.log" 2>&1; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/refused.log" || {
    cat "$work/refused.log" >&2
    fail "Refused without saying \"$1\": $2"
  }
}
# Sets the entitlement <key> of the plist <file> to the JSON <value>, or
# removes it for none; plutil would read the dots in an entitlement's name
# as a key path.
entitle() { # <file> <key> <value>
  python3 -I -c '
import json, plistlib, sys
file, key, value = sys.argv[1:]
with open(file, "rb") as handle:
    entitlements = plistlib.load(handle)
if value == "none":
    del entitlements[key]
else:
    entitlements[key] = json.loads(value)
with open(file, "wb") as handle:
    plistlib.dump(entitlements, handle)
' "$@"
}
cp "$packaging/app-entitlements.plist" "$work/app-entitlements.plist"
entitle "$packaging/app-entitlements.plist" com.apple.security.get-task-allow true
refused "app-entitlements.plist grants" "an entitlement the record lacks"
cp "$work/app-entitlements.plist" "$packaging/app-entitlements.plist"
entitle "$packaging/app-entitlements.plist" com.apple.security.device.camera none
refused "app-entitlements.plist grants" "an entitlement of the record missing"
cp "$work/app-entitlements.plist" "$packaging/app-entitlements.plist"
cp "$packaging/helper-gpu-entitlements.plist" "$work/helper-gpu-entitlements.plist"
entitle "$packaging/helper-gpu-entitlements.plist" com.apple.security.cs.allow-jit false
refused "helper-gpu-entitlements.plist grants" "an entitlement granted as false"
entitle "$packaging/helper-gpu-entitlements.plist" com.apple.security.cs.allow-jit 1
refused "helper-gpu-entitlements.plist grants an entitlement as something other than true" \
  "an entitlement granted as the integer 1, which Python takes as equal to true"
cp "$work/helper-gpu-entitlements.plist" "$packaging/helper-gpu-entitlements.plist"
# A signing script other than Chromium's, at <src>'s version, is refused.
echo "# changed" >>"$packaging/signing/parts.py"
refused "parts.py is not the script mac-signing-scripts.txt records" "a changed signing script"

echo "sign-mac.sh ad-hoc: ${#expected[@]} parts signed as a rehearsal signs them, the app loads its framework, check developer-id refuses it by name, check-mac-archive.sh passes its archive in ad-hoc alone, and entitlements or scripts other than the records' are refused"
