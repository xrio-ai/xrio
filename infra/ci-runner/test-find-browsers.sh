#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs find-browsers.sh against folders of its own that stand in for the
# runner's staged builds and Chrome for Testing: with both browsers it names
# the three, and with any one missing, a build not unpacked from its archive,
# or a reference of another version, it fails and names none, so that no part runs its suites with a browser
# missing, which would skip the tests that need it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "FAIL: $*" >&2; cat "$work/find.log" >&2 2>/dev/null || true; exit 1; }

inputs=$(cd "$repo" && infra/ci-runner/browser-inputs.sh .)
version=$(<"$repo/browser/chromium_version.txt")
build=$work/builds/$inputs
reference=$work/references/$version/chrome-linux64/chrome

# A staged build with its validator fixture, and a reference that reports
# the given version.
stage() {
  rm -rf "$work/builds" "$work/references"
  mkdir -p "$build" "$(dirname "$reference")"
  printf 'inputs %s\nunpacked from its archive, build 0123456789abcdef\n' "$inputs" >"$build/STAGED.txt"
  printf '#!/usr/bin/env bash\n' >"$build/xrio_persona_validator_fixture"
  chmod +x "$build/xrio_persona_validator_fixture"
  printf '#!/usr/bin/env bash\necho "Google Chrome for Testing %s"\n' "${1:-$version}" >"$reference"
  chmod +x "$reference"
}
find_browsers() {
  : >"$work/env"
  (cd "$repo" && GITHUB_ENV=$work/env bash infra/ci-runner/find-browsers.sh "$work/builds" "$work/references") \
    >"$work/find.log" 2>&1
}
fails() {
  if find_browsers; then fail "find-browsers.sh succeeded with $1"; fi
  [[ ! -s $work/env ]] || fail "find-browsers.sh named a browser with $1: $(<"$work/env")"
  grep -qF "::error::" "$work/find.log" || fail "find-browsers.sh gave no error with $1"
}

stage
find_browsers || fail "find-browsers.sh failed with both browsers"
expected="XRIO_BROWSER_PATH=$build/chrome
XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture
XRIO_REFERENCE_PATH=$reference"
[[ $(<"$work/env") == "$expected" ]] || fail "find-browsers.sh named $(<"$work/env"), not $expected"

stage
rm "$build/STAGED.txt"
fails "no build staged"

stage
echo "inputs $inputs" >"$build/STAGED.txt"
fails "a build staged by copying its files, not unpacked from its archive"

stage
rm "$build/xrio_persona_validator_fixture"
fails "no validator fixture"

stage
rm "$reference"
fails "no Chrome for Testing"

stage 1.0.0.0
fails "a Chrome for Testing of another version"

# Without GITHUB_ENV it names nothing anywhere, and fails.
stage
if (cd "$repo" && env -u GITHUB_ENV bash infra/ci-runner/find-browsers.sh "$work/builds" "$work/references") \
  >"$work/find.log" 2>&1; then
  fail "find-browsers.sh succeeded with no GITHUB_ENV"
fi

echo "find-browsers.sh: both browsers named, and each one missing, a build not unpacked from its archive, or a reference of another version, fails the step and names none"
