#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Removes staged builds of Xrio Browser (stage-browser.sh). Run on the build
# server, when no job uses the stage:
#
#   remove-stage.sh <stage-dir>...
#
# <stage-dir> is a folder of <ci-dir>/builds, such as ~/xrio/ci/builds/<hash>.
# A stage's fonts are hard links to the read-only copies in <ci-dir>/fonts,
# which every stage of the same font shares, so a mode set on a stage's file
# is set on that shared copy. Removing a folder's entries needs only the
# folder writable, so this makes the stage's folders writable and never one of
# its files, and removes the stage by its own path. The shared copies it
# linked stay until a later staging removes those no stage links.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

die() {
  echo "error: $*" >&2
  exit 1
}

(($# > 0)) || { echo "usage: remove-stage.sh <stage-dir>..." >&2; exit 2; }
# Each is checked before any is removed, so that a mistyped one removes none.
stages=()
for given in "$@"; do
  # A link to a stage would be followed by cd below, and the stage removed
  # under a name that is not its own.
  [[ -d $given && ! -L ${given%/} ]] || die "$given is not a folder"
  stage=$(cd "$given" && pwd -P)
  # By its resolved path, so that "builds/." or ".." names no stage, and the
  # store, <ci-dir>/fonts, is never one.
  [[ $(basename "$(dirname "$stage")") == builds ]] || die "$given is not a stage, a folder of a CI directory's builds"
  stages+=("$stage")
done
for stage in "${stages[@]}"; do
  # find without -L lists real folders only, never a link's target.
  find "$stage" -type d ! -perm -u=rwx -exec chmod u+rwx {} +
  rm -rf -- "$stage"
done
