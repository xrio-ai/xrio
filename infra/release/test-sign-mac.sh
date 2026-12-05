#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks sign-mac.sh's own steps on any system, against stand-ins: for
# security, xcrun, ditto, codesign and spctl, which record each call and
# answer as macOS's do, and for sign-mac-app.py, which test-sign-mac-app.sh
# checks on a Mac. Each stand-in writes its arguments to FAKE_LOG/calls, one
# call a line. Nothing reaches Apple or the network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}

# The secrets' stand-ins, each a text no other value here holds, so that a
# search for one finds it only where it leaked.
certificate='standInCertificateBytesOfThisTest'
certificate_base64=$(printf '%s' "$certificate" | base64)
certificate_password='standInCertificatePassword'
notary_key='-----BEGIN PRIVATE KEY-----standInNotaryKeyOfThisTest-----END PRIVATE KEY-----'
key_id=STANDINKEY
issuer=00000000-0000-0000-0000-000000000001
submission=2efe2717-52ef-43a5-96dc-0797e4ca1041
identity=0123456789ABCDEF0123456789ABCDEF01234567

mkdir "$work/script" "$work/bin" "$work/input"
cp "$here/sign-mac.sh" "$work/script/"
# sign-mac-app.py: sign makes the signed app in its output folder. It fails
# when it is given a secret in its environment, or when the certificate's or
# the notary key's file is on disk while it runs, in the folder beside the
# keychain the script made, since it runs Chromium's scripts.
cat >"$work/script/sign-mac-app.py" <<'EOF'
import os, re, sys
log_path = os.path.join(os.environ["FAKE_LOG"], "calls")
with open(log_path, "a") as log:
    log.write("sign-mac-app.py " + " ".join(sys.argv[1:]) + "\n")
names = ["MACOS_CERTIFICATE_P12", "MACOS_CERTIFICATE_PASSWORD", "NOTARY_API_KEY", "NOTARY_API_KEY_ID", "NOTARY_API_ISSUER_ID"]
given = [name for name in names if name in os.environ]
if given:
    sys.exit("sign-mac-app.py was given " + ", ".join(given))
made = re.search(r"^security create-keychain -p \S+ (.*)/signing\.keychain-db$", open(log_path).read(), re.MULTILINE)
for name in ["certificate.p12", "notary-key.p8"]:
    if made and os.path.exists(os.path.join(made.group(1), name)):
        sys.exit("sign-mac-app.py ran beside " + name)
if sys.argv[1] == "sign":
    os.makedirs(os.path.join(sys.argv[4], "Chromium.app", "Contents"))
EOF
# security: a keychain is a file; find-identity lists FAKE_IDENTITIES
# Developer ID identities; import records whether it read the certificate.
cat >"$work/bin/security" <<'EOF'
#!/usr/bin/env bash
printf 'security %s\n' "$*" >>"$FAKE_LOG/calls"
case $1 in
  create-keychain) : >"${!#}" ;;
  delete-keychain) rm -f "$2" ;;
  import) [[ $(<"$2") == "$FAKE_CERTIFICATE" ]] && echo "security read the certificate" >>"$FAKE_LOG/calls" ;;
  list-keychains) [[ $* == *" -s "* ]] || echo '    "/Users/runner/Library/Keychains/login.keychain-db"' ;;
  find-identity)
    for ((i = 1; i <= FAKE_IDENTITIES; i++)); do
      echo "  $i) $FAKE_IDENTITY \"Developer ID Application: Stand In ($i)\""
    done
    echo '  1) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Apple Development: Stand In (2)"'
    echo "     $FAKE_IDENTITIES valid identities found"
    ;;
esac
EOF
# xcrun: notarytool submit answers FAKE_ANSWER, as JSON, and exits
# FAKE_SUBMIT_EXIT; notarytool log writes a log, or fails when FAKE_LOG_FAILS
# is set; each records whether its key file holds the notary key.
cat >"$work/bin/xcrun" <<'EOF'
#!/usr/bin/env bash
printf 'xcrun %s\n' "$*" >>"$FAKE_LOG/calls"
for ((i = 1; i < $#; i++)); do
  if [[ ${!i} == --key ]]; then
    next=$((i + 1))
    [[ $(<"${!next}") == "$FAKE_NOTARY_KEY" ]] && echo "notarytool read the key" >>"$FAKE_LOG/calls"
  fi
done
case "$1 $2" in
  "notarytool submit")
    [[ -z $FAKE_ANSWER ]] || printf '{"id":"%s","status":"%s","message":"Processing complete"}\n' "$FAKE_SUBMISSION" "$FAKE_ANSWER"
    exit "$FAKE_SUBMIT_EXIT"
    ;;
  "notarytool log")
    [[ -z ${FAKE_LOG_FAILS:-} ]] || exit 69
    echo '{"status":"stand-in log"}' >"${!#}"
    ;;
esac
EOF
# ditto makes the zip it is given; codesign and spctl pass.
cat >"$work/bin/ditto" <<'EOF'
#!/usr/bin/env bash
printf 'ditto %s\n' "$*" >>"$FAKE_LOG/calls"
: >"${!#}"
EOF
for program in codesign spctl; do
  cat >"$work/bin/$program" <<'EOF'
#!/usr/bin/env bash
printf '%s %s\n' "${0##*/}" "$*" >>"$FAKE_LOG/calls"
EOF
done
# Every other program sign-mac.sh starts runs as itself, resolved here
# before the stand-ins' folder is on PATH, behind a stand-in that first
# records any of the five secrets in its environment. Each stand-in above
# records them too.
cat >"$work/leak-check.sh" <<'EOF'
for name in MACOS_CERTIFICATE_P12 MACOS_CERTIFICATE_PASSWORD NOTARY_API_KEY NOTARY_API_KEY_ID NOTARY_API_ISSUER_ID; do
  if [[ -n ${!name+set} ]]; then echo "${0##*/} was given $name" >>"$FAKE_LOG/leaks"; fi
done
EOF
for program in security xcrun ditto codesign spctl; do
  # shellcheck disable=SC2016 # the stand-in, not this test, expands it
  sed -i '1a source "$FAKE_LEAK_CHECK"' "$work/bin/$program"
done
for program in dirname mktemp chmod rm od tr sed base64 python3; do
  real=$(command -v "$program") || fail "no $program on PATH"
  # shellcheck disable=SC2016 # the stand-in, not this test, expands them
  printf '#!/usr/bin/env bash\nsource "$FAKE_LEAK_CHECK"\nexec %q "$@"\n' "$real" >"$work/bin/$program"
done
chmod +x "$work/bin"/*

# Runs sign-mac.sh <mode>, with the secrets set unless the case's
# environment, given as <name>=<value> before the mode, overrides one.
run() { # [<name>=<value>...] <mode>
  rm -rf "$work/log" "$work/out"
  mkdir "$work/log"
  env PATH="$work/bin:$PATH" FAKE_LOG="$work/log" FAKE_CERTIFICATE="$certificate" FAKE_NOTARY_KEY="$notary_key" \
    FAKE_IDENTITY="$identity" FAKE_IDENTITIES=1 FAKE_SUBMISSION="$submission" FAKE_ANSWER=Accepted FAKE_SUBMIT_EXIT=0 \
    MACOS_CERTIFICATE_P12="$certificate_base64" MACOS_CERTIFICATE_PASSWORD="$certificate_password" \
    NOTARY_API_KEY="$notary_key" NOTARY_API_KEY_ID="$key_id" NOTARY_API_ISSUER_ID="$issuer" \
    FAKE_LEAK_CHECK="$work/leak-check.sh" "${@:1:$#-1}" bash "$work/script/sign-mac.sh" "${!#}" "$work/input" "$work/out" \
    >"$work/stdout" 2>"$work/stderr"
  local status=$?
  if [[ -s $work/log/leaks ]]; then fail "a secret reached a program sign-mac.sh started: $(<"$work/log/leaks")"; fi
  return "$status"
}
calls() { cat "$work/log/calls" 2>/dev/null || true; }
called() { # <the case> <a call's text, matched as a whole line by grep -x>
  calls | grep -qxE -- "$2" || {
    calls >&2
    fail "$1: no call matches $2"
  }
}
not_called() { # <the case> <a call's text>
  if calls | grep -qE -- "$2"; then
    calls >&2
    fail "$1: a call matches $2"
  fi
}
passes() { # <the case> [<name>=<value>...] <mode>
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}
refused() { # <what the refusal says> <the case> [<name>=<value>...] <mode>
  if run "${@:3}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}
# The keychain and the folder holding the secrets' files are gone, and no
# secret's text is in what the script printed or in a call but the one that
# takes it.
cleaned() { # <the case>
  local keychain
  keychain=$(calls | sed -n 's/^security create-keychain -p [0-9a-f]* //p')
  [[ -n $keychain ]] || fail "$1: no keychain was made"
  called "$1" "security delete-keychain $keychain"
  [[ ! -e ${keychain%/*} ]] || fail "$1: the folder of the secrets' files is left: ${keychain%/*}"
  for secret in "$certificate" "$certificate_base64" "$notary_key" "$certificate_password"; do
    if grep -qF -- "$secret" "$work/stdout" "$work/stderr"; then fail "$1: a secret is printed"; fi
  done
  for secret in "$certificate" "$certificate_base64" "$notary_key"; do
    if calls | grep -qF -- "$secret"; then fail "$1: a secret is in a command's arguments"; fi
  done
  [[ $(calls | grep -cF -- "$certificate_password") == 1 ]] ||
    fail "$1: the certificate's password is in another command's arguments than its import"
}

passes "ad hoc" ad-hoc
called "ad hoc" "sign-mac-app.py sign - $work/input $work/out"
called "ad hoc" "codesign --verify --deep --strict --verbose=2 $work/out/Chromium.app"
not_called "ad hoc" "^(security|xcrun|ditto|spctl) "
[[ -d $work/out/Chromium.app ]] || fail "ad hoc: no signed app"
passes "ad hoc, with no secret set" MACOS_CERTIFICATE_P12= MACOS_CERTIFICATE_PASSWORD= NOTARY_API_KEY= \
  NOTARY_API_KEY_ID= NOTARY_API_ISSUER_ID= ad-hoc

passes "accepted" developer-id
cleaned "accepted"
called "accepted" "security read the certificate"
called "accepted" "security import [^ ]*/certificate\.p12 -k [^ ]*/signing\.keychain-db -f pkcs12 -x -P $certificate_password -T /usr/bin/codesign"
called "accepted" "security list-keychains -d user -s [^ ]*/signing\.keychain-db /Users/runner/Library/Keychains/login\.keychain-db"
called "accepted" "sign-mac-app.py sign $identity $work/input $work/out"
called "accepted" "ditto -c -k --sequesterRsrc --keepParent $work/out/Chromium\.app [^ ]*/notarize\.zip"
called "accepted" "xcrun notarytool submit [^ ]*/notarize\.zip --key [^ ]*/notary-key\.p8 --key-id $key_id --issuer $issuer --wait --timeout 90m --output-format json"
called "accepted" "notarytool read the key"
called "accepted" "xcrun notarytool log $submission --key [^ ]*/notary-key\.p8 --key-id $key_id --issuer $issuer $work/out/notary-log\.json"
called "accepted" "sign-mac-app.py staple $work/input $work/out"
called "accepted" "xcrun stapler validate $work/out/Chromium\.app"
called "accepted" "spctl --assess --type execute --verbose=2 $work/out/Chromium\.app"
called "accepted" "codesign --verify --deep --strict --verbose=2 $work/out/Chromium\.app"
# Signed, then submitted, then stapled, then checked, in that order.
order=$(calls | sed -nE 's/^(sign-mac-app\.py (sign|staple)|xcrun notarytool (submit|log)|xcrun stapler|spctl|codesign).*/\1/p' | tr '\n' ,)
[[ $order == "sign-mac-app.py sign,xcrun notarytool submit,xcrun notarytool log,sign-mac-app.py staple,xcrun stapler,spctl,codesign," ]] ||
  fail "accepted: the steps ran in the order $order"
grep -qF "\"status\":\"Accepted\"" "$work/out/notary-submission.json" || fail "accepted: Apple's answer is not kept"
[[ -s $work/out/notary-log.json ]] || fail "accepted: Apple's log is not kept"

refused "answered 'Invalid' to submission $submission" "invalid" FAKE_ANSWER=Invalid developer-id
cleaned "invalid"
[[ -s $work/out/notary-log.json ]] || fail "invalid: Apple's log is not kept"
not_called "invalid" "^(sign-mac-app\.py staple|xcrun stapler|spctl) "
refused "answered 'Invalid'" "invalid, notarytool failing" FAKE_ANSWER=Invalid FAKE_SUBMIT_EXIT=1 developer-id
[[ -s $work/out/notary-log.json ]] || fail "invalid, notarytool failing: Apple's log is not kept"
refused "answered 'In Progress'" "still in progress at the timeout" "FAKE_ANSWER=In Progress" FAKE_SUBMIT_EXIT=1 developer-id
not_called "still in progress at the timeout" "^(sign-mac-app\.py staple|xcrun stapler|spctl) "
refused "gave no submission id (notarytool exited 1)" "no answer" FAKE_ANSWER= FAKE_SUBMIT_EXIT=1 developer-id
cleaned "no answer"
not_called "no answer" "^(xcrun notarytool log|sign-mac-app\.py staple|xcrun stapler|spctl) "
refused "not a UUID" "an id that is not a UUID" "FAKE_SUBMISSION=../x" developer-id
not_called "an id that is not a UUID" "^(xcrun notarytool log|sign-mac-app\.py staple) "
refused "Apple's log of submission $submission could not be fetched" "accepted, its log not fetched" \
  FAKE_LOG_FAILS=1 developer-id
cleaned "accepted, its log not fetched"
not_called "accepted, its log not fetched" "^(sign-mac-app\.py staple|xcrun stapler|spctl) "

for count in 0 2; do
  refused "holds $count valid Developer ID Application identities, not one" "$count identities" \
    FAKE_IDENTITIES=$count developer-id
  cleaned "$count identities"
  not_called "$count identities" "^(sign-mac-app\.py|xcrun|ditto) "
done
refused "MACOS_CERTIFICATE_P12 is not base64" "a certificate not in base64" "MACOS_CERTIFICATE_P12=not*base64" \
  developer-id
for name in MACOS_CERTIFICATE_P12 MACOS_CERTIFICATE_PASSWORD NOTARY_API_KEY NOTARY_API_KEY_ID NOTARY_API_ISSUER_ID; do
  refused "$name is not set" "no $name" "$name=" developer-id
  [[ -z $(calls) ]] || fail "no $name: a command ran"
done
mkdir -p "$work/out"
if env PATH="$work/bin:$PATH" FAKE_LOG="$work/log" bash "$work/script/sign-mac.sh" ad-hoc "$work/input" "$work/out" \
  2>"$work/stderr"; then
  fail "Not refused: an output folder that exists"
fi
grep -qF "exists already" "$work/stderr" || fail "an output folder that exists: refused without saying so"
refused "is neither ad-hoc nor developer-id" "another mode" release

echo "sign-mac.sh: signs ad hoc with no secret, notarizes and staples only an accepted submission, keeps Apple's answer and log, and leaves no secret behind"
