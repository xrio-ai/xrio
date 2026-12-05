#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks place-signed-mac.sh against a stand-in for browser/tools/pack.py,
# whose --signed mode test-pack.py checks: the stand-in records its
# arguments, writes the signed archive as the text "signed" to the path it is
# given last, and fails, writing part of it, when FAKE_FAILS is set.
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

mkdir -p "$work/infra/release" "$work/browser/tools"
cp "$here/place-signed-mac.sh" "$work/infra/release/"
cat >"$work/browser/tools/pack.py" <<'EOF'
import os, sys
with open(os.environ["FAKE_LOG"], "w") as log:
    log.write(" ".join(sys.argv[1:]))
with open(sys.argv[4], "x") as archive:
    archive.write("signed" if not os.environ.get("FAKE_FAILS") else "sig")
sys.exit(1 if os.environ.get("FAKE_FAILS") else 0)
EOF

mac=xrio-browser-150.0.7800.12-darwin-arm64.tar.xz
linux=xrio-browser-150.0.7800.12-linux-x64.tar.xz
# A release folder as gather-release.sh writes it, with its SHA256SUMS.
gathered() {
  rm -rf "$work/release" "$work/log"
  mkdir "$work/release"
  echo unsigned >"$work/release/$mac"
  echo linux >"$work/release/$linux"
  echo database >"$work/release/dbip-city-lite-2026-12.mmdb.gz"
  (cd "$work/release" && sha256sum --binary -- "$linux" "$mac" >SHA256SUMS)
  cp -R "$work/release" "$work/before"
}
run() { # <name> [<environment>...]
  local name=$1
  shift
  env FAKE_LOG="$work/log" "$@" bash "$work/infra/release/place-signed-mac.sh" "$work/release" "$name" \
    "$work/signed.tar" 2>"$work/stderr"
}
unchanged() { # <case>
  diff -r "$work/before" "$work/release" >/dev/null || fail "$1: the release folder changed"
  rm -rf "$work/before"
}
leftovers() { # <case>
  local left
  left=$(find "$work" -maxdepth 1 -name 'release.signing.*')
  [[ -z $left ]] || fail "$1: left $left"
}

gathered
run "$mac" || {
  cat "$work/stderr" >&2
  fail "Refused: a release with a macOS archive"
}
[[ $(<"$work/log") == "--signed $work/release/$mac $work/signed.tar $work/release.signing."*"/$mac" ]] ||
  fail "pack.py was given $(<"$work/log")"
[[ $(<"$work/release/$mac") == signed ]] || fail "The signed archive is not in place of the unsigned one"
[[ $(<"$work/release/$linux") == linux ]] || fail "Another archive changed"
signed_sum=$(printf 'signed' | sha256sum)
linux_sum=$(sha256sum <"$work/release/$linux")
[[ $(<"$work/release/SHA256SUMS") == "${linux_sum%% *} *$linux"$'\n'"${signed_sum%% *} *$mac" ]] ||
  fail "SHA256SUMS is not the signed archive's, in the order it was: $(<"$work/release/SHA256SUMS")"
(cd "$work/release" && sha256sum --check --strict --quiet SHA256SUMS) || fail "SHA256SUMS does not check"
leftovers "A placed archive"
rm -rf "$work/before"

gathered
if run "$mac" FAKE_FAILS=1; then fail "Not refused: pack.py --signed failing"; fi
unchanged "pack.py --signed failing"
leftovers "pack.py --signed failing"

for name in "$linux" "../$mac" "xrio-browser-150.0.7800.12-darwin-arm64.tar.xz.part" "x/$mac"; do
  gathered
  if run "$name"; then fail "Not refused: the name $name"; fi
  grep -qF "$name is not a macOS archive's name" "$work/stderr" || fail "The name $name refused without saying why"
  [[ ! -e $work/log ]] || fail "The name $name reached pack.py"
  unchanged "The name $name"
done

gathered
other=xrio-browser-150.0.7800.12-darwin-x64.tar.xz
if run "$other"; then fail "Not refused: an archive the release does not hold"; fi
grep -qF "holds no archive $other" "$work/stderr" || fail "A missing archive refused without saying why"
unchanged "A missing archive"

gathered
(cd "$work/release" && sha256sum --binary -- "$linux" >SHA256SUMS)
rm -rf "$work/before"
cp -R "$work/release" "$work/before"
if run "$mac"; then fail "Not refused: an archive SHA256SUMS does not name"; fi
grep -qF "SHA256SUMS does not name $mac" "$work/stderr" || fail "An archive SHA256SUMS lacks refused without saying why"
unchanged "An archive SHA256SUMS lacks"

gathered
echo "not a sum" >>"$work/release/SHA256SUMS"
rm -rf "$work/before"
cp -R "$work/release" "$work/before"
if run "$mac"; then fail "Not refused: a line sha256sum --binary does not write"; fi
grep -qF "a line sha256sum --binary does not write: not a sum" "$work/stderr" || fail "A bad line refused without saying why"
unchanged "A bad line"

echo "place-signed-mac.sh: puts the signed archive in place by its name alone, writes SHA256SUMS again in its order, and changes nothing when it refuses"
