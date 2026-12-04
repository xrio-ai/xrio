#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Finds the browsers a part of the check runs its suites with, and names them
# to the job's later steps through GITHUB_ENV:
#
# - The build of Xrio Browser made from this commit's browser/, which the
#   build server stages under the hash of its inputs and mounts read-only
#   (stage-browser.sh), unpacked from its archive, so that the suites run the
#   bytes a user gets, and its Persona validator fixture.
# - Chrome for Testing of the same Chromium version, in the runner image,
#   which the parity harness compares Xrio Browser with, and which some
#   integration tests start in its place.
#
# Every part that runs a browser suite runs this first, so that each suite
# has the same three variables whichever part it runs in. A browser it cannot
# find fails the job, and names nothing: the suites skip the tests that need
# a browser no variable names, so a part would otherwise pass having run
# none of them.
#
#   find-browsers.sh [<builds folder> <reference folder>]
#
# Run from the repository root. The folders are the runner's,
# /opt/xrio/builds and /opt/chrome-for-testing, unless given, as
# test-find-browsers.sh gives its own.
set -euo pipefail

: "${GITHUB_ENV:?find-browsers.sh names the browsers to a GitHub Actions job}"
builds=${1:-/opt/xrio/builds}
references=${2:-/opt/chrome-for-testing}

inputs=$(infra/ci-runner/browser-inputs.sh .)
build=$builds/$inputs
if [[ ! -f $build/STAGED.txt ]]; then
  echo "::error::No build of Xrio Browser is staged for this commit's browser/ (inputs $inputs). Build it on the build server, then run infra/ci-runner/stage-browser.sh."
  exit 1
fi
cat "$build/STAGED.txt"
if ! grep -qE '^unpacked from its archive, build [0-9a-f]{16}$' "$build/STAGED.txt"; then
  echo "::error::The build staged for this commit's browser/ (inputs $inputs) was not unpacked from its archive, as a user gets it. Remove its stage on the build server when no job uses it, and stage it again with infra/ci-runner/stage-browser.sh."
  exit 1
fi
if [[ ! -x $build/xrio_persona_validator_fixture ]]; then
  echo "::error::The build staged for this commit's browser/ (inputs $inputs) has no Persona validator fixture. Stage it again with infra/ci-runner/stage-browser.sh."
  exit 1
fi

version=$(cat browser/chromium_version.txt)
reference=$references/$version/chrome-linux64/chrome
if [[ ! -x $reference ]]; then
  echo "::error::The runner image has no Chrome for Testing $version. Set NEXT_REFERENCE_VERSION and NEXT_REFERENCE_SHA256 in infra/ci-runner/Dockerfile on main and redeploy the runner; the pull request that moves to $version then puts them in REFERENCE_* and empties them."
  exit 1
fi
if ! "$reference" --version | grep -F " $version"; then
  echo "::error::$reference does not report Chrome $version."
  exit 1
fi

{
  echo "XRIO_BROWSER_PATH=$build/chrome"
  echo "XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture"
  echo "XRIO_REFERENCE_PATH=$reference"
} >>"$GITHUB_ENV"
