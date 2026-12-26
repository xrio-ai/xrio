#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs find-browsers.sh against folders of its own that stand in for the
# runner's staged builds and Chrome for Testing: with both browsers it names
# the three, and with any one missing, a build not unpacked from its
# archive, or a reference of another version, it fails and names none, so
# that no part runs its suites with a browser missing, which would skip the
# tests that need it. A reference of another version is named only where the
# record packages/engine/tools/chrome-for-testing-references.txt gives that
# version for the pinned one. With --variant dcheck it names the DCHECK build alone,
# held to the same checks. Either build is named in a folder of links to its
# stage's files with this commit's Persona library beside them, in place of
# the stage's own.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# As a job's own temporary folder, where find-browsers.sh makes the browser's folder.
export RUNNER_TEMP=$work/runner-temp
mkdir "$RUNNER_TEMP"
fail() { echo "FAIL: $*" >&2; cat "$work/find.log" >&2 2>/dev/null || true; exit 1; }

inputs=$(cd "$repo" && infra/ci-runner/browser-inputs.sh .)
dcheck_inputs=$(cd "$repo" && infra/ci-runner/browser-inputs.sh . dcheck)
# The pinned Chromium version, and the reference's version for it.
pinned=$(<"$repo/browser/chromium_version.txt")
version=$(bash "$repo/packages/engine/tools/chrome-for-testing-version.sh")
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
  # The browser and the library it was packed with, which the commit's replaces.
  printf '#!/usr/bin/env bash\n' >"$build/chrome"
  chmod +x "$build/chrome"
  mkdir "$build/personas"
  printf '{}\n' >"$build/personas/packed.json"
  printf '#!/usr/bin/env bash\necho "Google Chrome for Testing %s"\n' "${1:-$version}" >"$reference"
  chmod +x "$reference"
}
# Run as CI's parts run it, from the checkout $checkout: with no variant for
# the release build, and with --variant dcheck for the DCHECK one.
checkout=$repo
find_browsers() {
  local options=()
  if [[ $variant == dcheck ]]; then options=(--variant dcheck); fi
  : >"$work/env"
  (cd "$checkout" && GITHUB_ENV=$work/env bash infra/ci-runner/find-browsers.sh "${options[@]}" \
    "$work/builds" "$work/references") >"$work/find.log" 2>&1
}
fails() {
  if find_browsers; then fail "find-browsers.sh succeeded with $1"; fi
  [[ ! -s $work/env ]] || fail "find-browsers.sh named a browser with $1: $(<"$work/env")"
  grep -qF "::error::" "$work/find.log" || fail "find-browsers.sh gave no error with $1"
}
# The browser's folder holds a link to each of the stage's files, and this
# commit's library as its personas, not the stage's.
links_the_stage() {
  local folder=$RUNNER_TEMP/xrio-browser-$variant file
  for file in "$build"/*; do
    [[ ${file##*/} == personas ]] && continue
    [[ $(readlink "$folder/${file##*/}") == "$file" ]] || fail "$folder does not link $file"
  done
  [[ $(readlink "$folder/personas") == "$repo/packages/engine/personas" ]] ||
    fail "$folder/personas is $(readlink "$folder/personas"), not this commit's library"
  [[ $(find "$folder" -mindepth 1 -maxdepth 1 | wc -l) == $(find "$build" -mindepth 1 -maxdepth 1 | wc -l) ]] ||
    fail "$folder holds other entries than the stage's"
}

# A stage refused with the instruction to stage it again.
fails_restaging() {
  fails "$1"
  grep -qF "stage it again with infra/ci-runner/stage-browser.sh$2." "$work/find.log" ||
    fail "find-browsers.sh did not say to stage the build again with $1"
}

stage
find_browsers || fail "find-browsers.sh failed with both browsers"
expected="XRIO_BROWSER_PATH=$RUNNER_TEMP/xrio-browser-release/chrome
XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture
XRIO_REFERENCE_PATH=$reference"
[[ $(<"$work/env") == "$expected" ]] || fail "find-browsers.sh named $(<"$work/env"), not $expected"
links_the_stage
# Made again from nothing: a link an earlier job left goes.
touch "$RUNNER_TEMP/xrio-browser-release/left"
find_browsers || fail "find-browsers.sh failed with an earlier job's folder"
links_the_stage

# A builds folder given relative to the working directory: the browser it
# names still runs, its links leading to the stage's files.
stage
: >"$work/env"
(cd "$repo" && GITHUB_ENV=$work/env bash infra/ci-runner/find-browsers.sh \
  "$(realpath --relative-to="$repo" "$work/builds")" "$work/references") >"$work/find.log" 2>&1 ||
  fail "find-browsers.sh failed with a relative builds folder"
[[ $(<"$work/env") == "$expected" ]] || fail "find-browsers.sh named $(<"$work/env") with a relative builds folder"
links_the_stage
"$RUNNER_TEMP/xrio-browser-release/chrome" || fail "the browser named with a relative builds folder does not run"

stage
rm "$build/STAGED.txt"
fails "no build staged"

stage
echo "inputs $inputs" >"$build/STAGED.txt"
fails_restaging "a build staged by copying its files, not unpacked from its archive" ""
grep -qF "remove its stage, builds/$inputs of the build server's CI directory, with infra/ci-runner/remove-stage.sh," "$work/find.log" ||
  fail "find-browsers.sh did not name the stage and the command that removes it"

stage
rm "$build/xrio_persona_validator_fixture"
fails "no validator fixture"

stage
rm "$reference"
fails "no Chrome for Testing"

stage 1.0.0.0
fails "a Chrome for Testing of another version"

# A checkout whose record gives Chrome for Testing 1.0.0.0 for the pinned
# version: its browser inputs and library are the repository's, and the
# record is its own. Only a reference of the version the record gives is
# named; none is without a line for the pinned version, or with a line for
# another, or with a malformed record.
checkout=$work/recorded
mkdir -p "$checkout/infra" "$checkout/packages/engine/tools"
ln -s "$repo/browser" "$checkout/browser"
ln -s "$repo/infra/ci-runner" "$checkout/infra/ci-runner"
ln -s "$repo/packages/engine/personas" "$checkout/packages/engine/personas"
cp "$repo/packages/engine/tools/chrome-for-testing-version.sh" "$checkout/packages/engine/tools/"
record() { printf '%s\n' "$@" >"$checkout/packages/engine/tools/chrome-for-testing-references.txt"; }
# The staged build, and in place of the reference of the pinned version, one
# of 1.0.0.0, in its version's folder, as the runner image holds each.
stage_recorded() {
  stage
  rm -r "$work/references"
  mkdir -p "$work/references/1.0.0.0/chrome-linux64"
  printf '#!/usr/bin/env bash\necho "Google Chrome for Testing 1.0.0.0"\n' >"$work/references/1.0.0.0/chrome-linux64/chrome"
  chmod +x "$work/references/1.0.0.0/chrome-linux64/chrome"
}
stage_recorded
record "# Chromium 1.2.3.4 is Chromium 1.0.0.0 with chrome/VERSION alone changed." "1.2.3.4 1.0.0.0" \
  "$pinned 1.0.0.0"
find_browsers || fail "find-browsers.sh failed with the reference the record gives"
[[ $(<"$work/env") == "XRIO_BROWSER_PATH=$RUNNER_TEMP/xrio-browser-release/chrome
XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture
XRIO_REFERENCE_PATH=$work/references/1.0.0.0/chrome-linux64/chrome" ]] ||
  fail "find-browsers.sh named $(<"$work/env") with the reference the record gives"
record "# No line for the pinned version."
fails "a Chrome for Testing of another version and no line for the pinned version"
record "1.2.3.4 1.0.0.0"
fails "a Chrome for Testing that the record gives for another Chromium version"
record "$pinned 1.0.0.1"
fails "a Chrome for Testing of another version than the record gives"
record "$pinned 1.0.0.0 2.0.0.0"
fails "a malformed record"
grep -qF "could not name the reference's version" "$work/find.log" || fail "find-browsers.sh did not say why the record failed it"
checkout=$repo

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
expected="XRIO_BROWSER_PATH=$RUNNER_TEMP/xrio-browser-dcheck/chrome
XRIO_BROWSER_VARIANT=dcheck
XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture"
[[ $(<"$work/env") == "$expected" ]] || fail "find-browsers.sh --variant dcheck named $(<"$work/env"), not $expected"
links_the_stage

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

echo "find-browsers.sh: both browsers named, each build in a folder of links with this commit's library, from a relative builds folder too, and each one missing, a build not unpacked from its archive, or a reference of another version than the record gives, fails the step and names none; the DCHECK build named alone, and held to the same checks; any other variant refused"
