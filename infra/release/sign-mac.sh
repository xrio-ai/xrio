#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Signs the macOS app of Xrio Browser, and in a release has Apple notarize it:
#
#   sign-mac.sh ad-hoc <input> <out>
#   sign-mac.sh developer-id <input> <out>
#
# <input> is the folder the build's archive unpacks to: the app, and beside
# it the packaging folder the build writes for it, which holds Chromium's
# signing scripts and the entitlements files they sign with. <out> is a
# folder that must not exist; it receives the signed app. sign-mac-app.py
# signs every part of the app with Chromium's scripts and checks each part's
# signature and entitlements against mac-entitlements.txt; its header says
# how.
#
# ad-hoc signs with no certificate, as a rehearsal does: it needs no secret
# and sends nothing anywhere. So that the app still launches, each part is
# signed without Chromium's `library` and `restrict` options, and each part
# with the hardened runtime also with disable-library-validation, which a
# signature with the Developer ID never carries.
#
# developer-id signs with the Developer ID Application certificate in
# MACOS_CERTIFICATE_P12, a .p12 file in base64 whose password is
# MACOS_CERTIFICATE_PASSWORD, imported into a keychain made for the run.
# Then it zips the app and submits it to Apple's notary service with the App
# Store Connect API key whose .p8 text is NOTARY_API_KEY, its ID
# NOTARY_API_KEY_ID and its issuer's ID NOTARY_API_ISSUER_ID, and waits for
# the answer, at most 90 minutes. Apple's answer goes to
# <out>/notary-submission.json and Apple's log of the submission to
# <out>/notary-log.json, whatever the answer, and it fails unless the answer
# is Accepted and the log was fetched. Then it staples the ticket to the app
# and each app inside it, and checks the app as a Mac that downloaded it
# would: the ticket with `xcrun stapler validate`, Gatekeeper's verdict with
# `spctl --assess`, and every signature with `codesign --verify --deep
# --strict`.
#
# What the secrets reach: in either mode it removes the five from its
# environment before it starts any program, developer-id once it has taken
# them into variables of its own shell, so that no program it starts,
# sign-mac-app.py and Chromium's scripts among them, is given one. The .p12
# file is written to a folder of mode 700 made for the run, imported with its
# private key marked as not extractable, and removed at once; the key's .p8
# file is written there only once the app is signed, for notarytool, and
# removed once Apple's answer and log are read, before stapling. That
# folder and the keychain are removed on every exit, and neither file's text
# is printed. security takes the .p12 file's password as an argument alone,
# and notarytool the key's ID and its issuer's, so each is in that command's
# argument list while it runs, on a runner GitHub hosts for that job alone.
#
# It runs under the bash macOS ships, 3.2, as under a newer one.
set -euo pipefail

die() {
  echo "sign-mac.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: sign-mac.sh ad-hoc|developer-id <input> <out>"
mode=$1
input=$2
out=$3
# Before any program starts: the shell's own commands alone run until the
# secrets are out of its environment.
[[ $mode == ad-hoc || $mode == developer-id ]] || die "$mode is neither ad-hoc nor developer-id"
if [[ $mode == developer-id ]]; then
  for name in MACOS_CERTIFICATE_P12 MACOS_CERTIFICATE_PASSWORD NOTARY_API_KEY NOTARY_API_KEY_ID NOTARY_API_ISSUER_ID; do
    [[ -n ${!name:-} ]] || die "$name is not set: developer-id signs with the certificate and the notary key it names"
  done
  certificate=$MACOS_CERTIFICATE_P12
  certificate_password=$MACOS_CERTIFICATE_PASSWORD
  notary_key=$NOTARY_API_KEY
  notary_key_id=$NOTARY_API_KEY_ID
  notary_issuer=$NOTARY_API_ISSUER_ID
fi
unset MACOS_CERTIFICATE_P12 MACOS_CERTIFICATE_PASSWORD NOTARY_API_KEY NOTARY_API_KEY_ID NOTARY_API_ISSUER_ID
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
[[ -d $input && ! -L $input ]] || die "$input is not a folder"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new folder"

# A field of the JSON file <file>'s top object, empty when it has none.
field() { # <file> <name>
  python3 -I -c '
import json, sys
try:
    value = json.load(open(sys.argv[1], encoding="utf-8")).get(sys.argv[2], "")
except (OSError, ValueError, AttributeError):
    value = ""
print(value if isinstance(value, str) else "")
' "$1" "$2"
}

if [[ $mode == ad-hoc ]]; then
  python3 -I "$here/sign-mac-app.py" sign - "$input" "$out"
  apps=("$out"/*.app)
  codesign --verify --deep --strict --verbose=2 "${apps[0]}"
  exit 0
fi

secrets=$(mktemp -d)
keychain=$secrets/signing.keychain-db
cleanup() {
  if [[ -e $keychain ]]; then security delete-keychain "$keychain" || true; fi
  rm -rf "$secrets"
}
trap cleanup EXIT
chmod 700 "$secrets"
printf '%s' "$certificate" | base64 --decode >"$secrets/certificate.p12" ||
  die "MACOS_CERTIFICATE_P12 is not base64"

# The keychain's own password, made for the run and never kept.
password=$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')
security create-keychain -p "$password" "$keychain"
# Locked on sleep, and after six hours, the longest a job may run on a runner
# GitHub hosts.
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$secrets/certificate.p12" -k "$keychain" -f pkcs12 -x -P "$certificate_password" \
  -T /usr/bin/codesign >/dev/null
rm -f "$secrets/certificate.p12"
# So that codesign may use the key without a prompt no one would answer.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
# codesign finds an identity only in a keychain on the search list.
searched=()
while IFS= read -r line; do
  line=${line#"${line%%[![:space:]]*}"}
  searched+=("${line//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${searched[@]+"${searched[@]}"}
hashes=()
while IFS= read -r hash; do hashes+=("$hash"); done < <(
  security find-identity -v -p codesigning "$keychain" |
    sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) "Developer ID Application: .*"$/\1/p'
)
((${#hashes[@]} == 1)) ||
  die "MACOS_CERTIFICATE_P12 holds ${#hashes[@]} valid Developer ID Application identities, not one"

python3 -I "$here/sign-mac-app.py" sign "${hashes[0]}" "$input" "$out"
apps=("$out"/*.app)
app=${apps[0]}

zip=$secrets/notarize.zip
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
printf '%s\n' "$notary_key" >"$secrets/notary-key.p8"
key=(--key "$secrets/notary-key.p8" --key-id "$notary_key_id" --issuer "$notary_issuer")
submitted=0
xcrun notarytool submit "$zip" "${key[@]}" --wait --timeout 90m --output-format json \
  >"$out/notary-submission.json" || submitted=$?
id=$(field "$out/notary-submission.json" id)
status=$(field "$out/notary-submission.json" status)
[[ -n $id ]] || die "Apple's notary service gave no submission id (notarytool exited $submitted)"
[[ $id =~ ^[0-9a-f-]{36}$ ]] || die "Apple's notary service gave the submission id '$id', not a UUID"
logged=0
xcrun notarytool log "$id" "${key[@]}" "$out/notary-log.json" || logged=$?
rm -f "$secrets/notary-key.p8"
[[ $status == Accepted ]] ||
  die "Apple's notary service answered '$status' to submission $id (notarytool exited $submitted): see notary-log.json"
((logged == 0)) || die "Apple's log of submission $id could not be fetched (notarytool exited $logged)"
python3 -I "$here/sign-mac-app.py" staple "$input" "$out"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=2 "$app"
codesign --verify --deep --strict --verbose=2 "$app"
