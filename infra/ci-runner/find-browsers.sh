#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Finds the browsers a part of the check runs its suites with, and names them
# to the job's later steps through GITHUB_ENV:
#
# - The build of Xrio Browser made from this commit's browser/, which the
#   build server stages under the hash of its inputs and mounts read-only
#   (stage-browser.sh), unpacked from its archive, so that the suites run the
#   bytes a user gets, and its Persona validator fixture. It is named in a
#   folder of links to the stage's files, made in RUNNER_TEMP, with this
#   commit's Persona library as `personas` in place of the one the stage was
#   packed with: the Engine reads a build's library beside the executable it
#   is named by, and a stage is found by browser inputs, which the library is
#   not among, so a commit that changes only the library would otherwise run
#   its suites with another. The browser finds its own files by its resolved
#   path, which stays the stage's.
# - Chrome for Testing of the same Chromium version, or of the version
#   packages/engine/tools/chrome-for-testing-references.txt gives in its
#   place, as chrome-for-testing-version.sh there prints, in the runner image,
#   which the parity harness compares Xrio Browser with, and which some
#   integration tests start in its place.
#
# Every part that runs a browser suite runs this first, so that each suite
# has the same three variables whichever part it runs in. A browser it cannot
# find fails the job, and names nothing: the suites skip the tests that need
# a browser no variable names, so a part would otherwise pass having run
# none of them.
#
# With --variant dcheck, for the part that runs suites against the DCHECK
# build, it finds that build instead, held to the same checks, and names it
# with its fixture and XRIO_BROWSER_VARIANT=dcheck, which the tests that
# differ by variant read; that part runs no suite with Chrome for Testing, so
# none is named.
#
#   find-browsers.sh [--variant <variant>] [<builds folder> <reference folder>]
#
# <variant> is release, the default, or dcheck. Run from the repository root.
# The folders are the runner's, /opt/xrio/builds and /opt/chrome-for-testing,
# unless given, as test-find-browsers.sh gives its own.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

: "${GITHUB_ENV:?find-browsers.sh names the browsers to a GitHub Actions job}"
variant=release
if [[ ${1:-} == --variant ]]; then
  variant=${2:?find-browsers.sh: --variant takes release or dcheck}
  shift 2
fi
builds=${1:-/opt/xrio/builds}
references=${2:-/opt/chrome-for-testing}

# What each variant's build is called, how it is staged, and the line its
# STAGED.txt must hold: a release build staged before variants were recorded
# has none, though no stage of that age is unpacked from its archive.
case $variant in
  release) name=build stage=infra/ci-runner/stage-browser.sh staged_variant='' ;;
  dcheck) name="DCHECK build" stage="infra/ci-runner/stage-browser.sh --variant dcheck" staged_variant="variant dcheck" ;;
  *)
    echo "find-browsers.sh: CI finds release and dcheck builds, not '$variant'" >&2
    exit 2
    ;;
esac
inputs=$(infra/ci-runner/browser-inputs.sh . "$variant")
build=$builds/$inputs
if [[ ! -f $build/STAGED.txt ]] || { [[ -n $staged_variant ]] && ! grep -qxF "$staged_variant" "$build/STAGED.txt"; }; then
  echo "::error::No $name of Xrio Browser is staged for this commit's browser/ (inputs $inputs). Build the $variant variant on the build server, then run $stage."
  exit 1
fi
cat "$build/STAGED.txt"
if ! grep -qE '^unpacked from its archive, build [0-9a-f]{16}$' "$build/STAGED.txt"; then
  echo "::error::The $name staged for this commit's browser/ (inputs $inputs) was not unpacked from its archive, as a user gets it. When no job uses it, remove its stage, builds/$inputs of the build server's CI directory, with infra/ci-runner/remove-stage.sh, and stage it again with $stage."
  exit 1
fi
if [[ ! -x $build/xrio_persona_validator_fixture ]]; then
  echo "::error::The $name staged for this commit's browser/ (inputs $inputs) has no Persona validator fixture. Stage it again with $stage."
  exit 1
fi
# The stage's folder as a whole path, so that the links below, which are read
# from the browser's folder, lead to its files whatever folder was given.
build=$(cd "$build" && pwd)

# The stage's files, linked, with this commit's library beside them, as the
# header says, once every check has passed. Made again from nothing each
# time, so that no link of an earlier job's stays.
browser=${RUNNER_TEMP:?find-browsers.sh makes the folder of the browser in RUNNER_TEMP, as a GitHub Actions job has it}/xrio-browser-$variant
link_browser() {
  local file
  rm -rf "$browser"
  mkdir "$browser"
  for file in "$build"/*; do
    [[ ${file##*/} == personas ]] || ln -s "$file" "$browser/"
  done
  ln -s "$PWD/packages/engine/personas" "$browser/personas"
}

if [[ $variant == dcheck ]]; then
  link_browser
  {
    echo "XRIO_BROWSER_PATH=$browser/chrome"
    echo "XRIO_BROWSER_VARIANT=dcheck"
    echo "XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture"
  } >>"$GITHUB_ENV"
  exit 0
fi

if ! version=$(bash packages/engine/tools/chrome-for-testing-version.sh); then
  echo "::error::packages/engine/tools/chrome-for-testing-version.sh could not name the reference's version."
  exit 1
fi
reference=$references/$version/chrome-linux64/chrome
if [[ ! -x $reference ]]; then
  echo "::error::The runner image has no Chrome for Testing $version, the reference for browser/chromium_version.txt. Set NEXT_REFERENCE_VERSION and NEXT_REFERENCE_SHA256 in infra/ci-runner/Dockerfile on main and redeploy the runner; the pull request that moves to $version then puts them in REFERENCE_* and empties them."
  exit 1
fi
if ! "$reference" --version | grep -F " $version"; then
  echo "::error::$reference does not report Chrome $version."
  exit 1
fi

link_browser
{
  echo "XRIO_BROWSER_PATH=$browser/chrome"
  echo "XRIO_PERSONA_VALIDATOR_PATH=$build/xrio_persona_validator_fixture"
  echo "XRIO_REFERENCE_PATH=$reference"
} >>"$GITHUB_ENV"
