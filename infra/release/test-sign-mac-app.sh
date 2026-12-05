#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks sign-mac.sh ad-hoc, and so sign-mac-app.py, on a Mac, on a fixture
# app laid out as Chromium's signing scripts name its parts:
#
#   test-sign-mac-app.sh <src>
#
# <src> is the src folder of a Chromium checkout of the version Xrio Browser
# is built from, which it only reads. Its packaging folder is the one the
# build writes, made here from <src> as the build makes it for Xrio
# Browser: Chromium's signing scripts, their build-time settings filled in,
# and Chromium's three entitlements files. Its app holds a small executable
# or library at each part's place, and libffmpeg.dylib; the app's
# executable loads the framework, as the browser's does.
#
# It holds that each part is signed with the options and entitlements
# Chromium's own files give it, written out here, less library validation,
# and with no secure timestamp, and that the signed app still loads its
# framework; that a packaging folder whose entitlements differ from
# mac-entitlements.txt, or grant one as anything but true, is refused, so
# that the record is held to Chromium's files at <src>'s version; and that
# so is a signing script whose SHA-256 is not the one mac-signing-scripts.txt
# records, which holds that record to <src>'s scripts too. It signs ad hoc
# alone: no certificate, keychain or network is used.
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
# that is not Google Chrome's and holds no updater, with ANGLE as a library.
packaging=$work/input/Chromium\ Packaging
mkdir -p "$packaging/signing"
sources=$(sed -n '/^mac_signing_sources = \[/,/^\]/s/^ *"\(signing\/[a-z_]*\.py\)",$/\1/p' \
  "$src/chrome/installer/mac/mac_signing_sources.gni")
[[ -n $sources ]] || fail "mac_signing_sources.gni lists no signing script"
while IFS= read -r source; do cp "$src/chrome/installer/mac/$source" "$packaging/signing/"; done <<<"$sources"
# shellcheck source=/dev/null
version=$(source "$src/chrome/VERSION" && echo "$MAJOR.$MINOR.$BUILD.$PATCH")
sed -e 's/@GEN_HEADER@/Made by test-sign-mac-app.sh./' -e 's/@IS_CHROME_BRANDED@/False/' \
  -e 's/@ENABLE_UPDATER@/False/' -e 's/@USE_STATIC_ANGLE@/False/' -e 's/@PRODUCT_FULLNAME@/Chromium/' \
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
for library in libaperitif libvk_swiftshader libvulkan libEGL libGLESv2 libffmpeg; do
  cc -dynamiclib -install_name "@rpath/$library.dylib" -o "$current/Libraries/$library.dylib" "$work/library.c"
done

bash "$here/sign-mac.sh" ad-hoc "$work/input" "$work/out" >"$work/signed.log" 2>&1 || {
  cat "$work/signed.log" >&2
  fail "sign-mac.sh ad-hoc refused the fixture app"
}
signed=$work/out/Chromium.app
signed_framework=$signed/Contents/Frameworks/$framework_name.framework

# Each part's options, as codesign lists a signature's flags, and its
# entitlements, as Chromium's parts.py and entitlements files give them.
hardened="adhoc,kill,restrict,runtime"
app_entitlements="com.apple.security.device.audio-input com.apple.security.device.bluetooth com.apple.security.device.camera com.apple.security.device.print com.apple.security.device.usb com.apple.security.personal-information.location com.apple.security.personal-information.photos-library"
jit=com.apple.security.cs.allow-jit
expected=(
  "$signed|$hardened|$app_entitlements"
  "$signed_framework|adhoc|"
  "$signed_framework/Helpers/Chromium Helper.app|$hardened|"
  "$signed_framework/Helpers/Chromium Helper (Renderer).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (GPU).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Alerts).app|$hardened|"
  "$signed_framework/Helpers/Chromium Helper (Aperitif).app|$hardened|"
  "$signed_framework/Helpers/Chromium Helper (Aperitif Renderer).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Aperitif GPU).app|$hardened|$jit"
  "$signed_framework/Helpers/Chromium Helper (Aperitif Alerts).app|$hardened|"
  "$signed_framework/Helpers/chrome_crashpad_handler|$hardened|"
  "$signed_framework/Helpers/app_mode_loader|$hardened|"
  "$signed_framework/Helpers/web_app_shortcut_copier|$hardened|"
)
for library in libaperitif libvk_swiftshader libvulkan libEGL libGLESv2 libffmpeg; do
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
cp "$packaging/app-entitlements.plist" "$work/app-entitlements.plist"
plutil -insert com.apple.security.get-task-allow -bool true "$packaging/app-entitlements.plist"
refused "app-entitlements.plist grants" "an entitlement the record lacks"
cp "$work/app-entitlements.plist" "$packaging/app-entitlements.plist"
plutil -remove com.apple.security.device.camera "$packaging/app-entitlements.plist"
refused "app-entitlements.plist grants" "an entitlement of the record missing"
cp "$work/app-entitlements.plist" "$packaging/app-entitlements.plist"
cp "$packaging/helper-gpu-entitlements.plist" "$work/helper-gpu-entitlements.plist"
plutil -replace com.apple.security.cs.allow-jit -bool false "$packaging/helper-gpu-entitlements.plist"
refused "helper-gpu-entitlements.plist grants" "an entitlement granted as false"
plutil -replace com.apple.security.cs.allow-jit -integer 1 "$packaging/helper-gpu-entitlements.plist"
refused "helper-gpu-entitlements.plist grants an entitlement as something other than true" \
  "an entitlement granted as the integer 1, which Python takes as equal to true"
cp "$work/helper-gpu-entitlements.plist" "$packaging/helper-gpu-entitlements.plist"
# A signing script other than Chromium's, at <src>'s version, is refused.
echo "# changed" >>"$packaging/signing/parts.py"
refused "parts.py is not the script mac-signing-scripts.txt records" "a changed signing script"

echo "sign-mac.sh ad-hoc: ${#expected[@]} parts signed with Chromium's options less library validation and its entitlements, the app loads its framework, and entitlements other than the record's are refused"
