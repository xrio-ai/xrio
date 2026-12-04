#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs find-browsers.sh against folders of its own that stand in for the
# runner's staged builds and Chrome for Testing: with both browsers it names
# the three, and with any one missing, a build not unpacked from its
# archive, or a reference of another version, it fails and names none, so
# that no part runs its suites with a browser missing, which would skip the
# tests that need it. With --variant dcheck it names the DCHECK build alone,
# held to the same checks.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "FAIL: $*" >&2; cat "$work/find.log" >&2 2>/dev/null || true; exit 1; }

inputs=$(cd "$repo" && infra/ci-runner/browser-inputs.sh .)
dcheck_inputs=$(cd "$repo" && infra/ci-runner/browser-inputs.sh . dcheck)
version=$(<"$repo/browser/chromium_version.txt")
reference=$work/references/$version/chrome-linux64/chrome

# A build of the variant $variant staged as staging stages one, with its
# validator fixture, and a reference that reports the given version.
variant=release build=$work/builds/$inputs
stage() {
  rm -rf "$work/builds" "$work/references"
  mkdir -p "$build" "$(dirname "$reference")"
  printf 'variant %s\nunpacked from its archive, build 0123456789abcdef\n' "$variant" >"$build/STAGED.txt"
  printf '#!/usr/bin/env bash\n' >"$build/xrio_persona_validator_fixture"
  chmod +x "$build/xrio_persona_validator_fixture"
  printf '#!/usr/bin/env bash\necho "Google Chrome for Testing %s"\n' "${1:-$version}" >"$reference"
  chmod +x "$reference"
}
# Run as CI's parts run it: with no variant for the release build, and with
# --variant dcheck for the DCHECK one.
find_browsers() {
  local options=()
  if [[ $variant == dcheck ]]; then options=(--variant dcheck); fi
  : >"$work/env"
  (cd "$repo" && GITHUB_ENV=$work/env bash infra/ci-runner/find-browsers.sh "${options[@]}" \
    "$work/builds" "$work/references") >"$work/find.log" 2>&1
}
fails() {
  if find_browsers; then fail "find-browsers.sh succeeded with $1"; fi
  [[ ! -s $work/env ]] || fail "find-browsers.sh named a browser with $1: $(<"$work/env")"
  grep -qF "::error::" "$work/find.log" || fail "find-browsers.sh gave no error with $1"
}
# A stage refused with the instruction to stage it again.
fails_restaging() {
  fails "$1"
  grep -qF "stage it again with infra/ci-runner/stage-browser.sh$2." "$work/find.log" ||
    fail "find-browsers.sh did not say to stage the build again with $1"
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
fails_restaging "a build staged by copying its files, not unpacked from its archive" ""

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

# The DCHECK build, under its own inputs, with no reference needed.
variant=dcheck build=$work/builds/$dcheck_inputs
stage
rm "$reference"
find_browsers || fail "find-browsers.sh --variant dcheck failed with its build staged"
expected="XRIO_BROWSER_PATH=$build/chrome
XRIO_BROWSER_VARIANT=dcheck
XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture"
[[ $(<"$work/env") == "$expected" ]] || fail "find-browsers.sh --variant dcheck named $(<"$work/env"), not $expected"

stage
rm "$build/STAGED.txt"
fails "no DCHECK build staged"

stage
printf 'variant release\nunpacked from its archive, build 0123456789abcdef\n' >"$build/STAGED.txt"
fails "a stage under the DCHECK inputs that is not a DCHECK build"

stage
printf 'variant dcheck\n' >"$build/STAGED.txt"
fails_restaging "a DCHECK build staged by copying its files, not unpacked from its archive" " --variant dcheck"

stage
rm "$build/xrio_persona_validator_fixture"
fails "a DCHECK build with no validator fixture"

# A variant CI does not stage.
stage
if (cd "$repo" && GITHUB_ENV=$work/env bash infra/ci-runner/find-browsers.sh --variant asan "$work/builds" \
  "$work/references") >"$work/find.log" 2>&1; then
  fail "find-browsers.sh succeeded with --variant asan"
fi
grep -qF "CI finds release and dcheck builds, not 'asan'" "$work/find.log" || fail "find-browsers.sh did not refuse --variant asan"

echo "find-browsers.sh: both browsers named, and each one missing, a build not unpacked from its archive, or a reference of another version, fails the step and names none; the DCHECK build named alone, and held to the same checks; any other variant refused"
