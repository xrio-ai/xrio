#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Removes staged builds of Xrio Browser (stage-browser.sh). Run on the build
# server, when no job uses the stage:
#
#   remove-stage.sh <stage-dir>...
#
# <stage-dir> is a folder of <ci-dir>/builds, such as ~/xrio/ci/builds/<hash>,
# given by its own name, not through a link; every one given is of one
# <ci-dir>. A stage's fonts are hard links to the read-only copies in
# <ci-dir>/fonts, which every stage of the same font shares, so a mode set on
# a stage's file is set on that shared copy. Removing a folder's entries
# needs only the folder writable, so this makes the stage's folders writable
# and never one of its files, and removes the stage by its own path. It holds
# <ci-dir>/fonts.lock while it removes, as staging holds it to link fonts and
# to remove old stages, so that two removals of one stage never run at once.
# The shared copies a stage linked stay until a later staging removes those
# no stage links.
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
# The folder that holds the stage is resolved, and the stage's own name is
# judged as given, so that no spelling of a link, "link/." or "link//"
# among them, leads to the folder it names. An empty name is refused too,
# since dirname gives "." for it, the working directory, which may be builds.
stages=() ci=
for given in "$@"; do
  name=$(basename -- "$given")
  [[ -n $name && $name != . && $name != .. ]] || die "'$given' is not a stage: give the stage's own folder"
  # Physically, -P, so that "link/.." is the folder above the link's target,
  # as the system resolves the path, not the folder that holds the link.
  parent=$(cd -P -- "$(dirname -- "$given")" 2>/dev/null && pwd -P) || die "$given is not a folder"
  # A CI directory is the one staging writes its lock in, so that a folder
  # named builds elsewhere, or the store, <ci-dir>/fonts, is never a stage's.
  [[ $(basename "$parent") == builds && -f $(dirname "$parent")/fonts.lock ]] ||
    die "$given is not a stage, a folder of a CI directory's builds"
  [[ -z $ci || $ci == "$(dirname "$parent")" ]] || die "$given is of another CI directory than $ci"
  ci=$(dirname "$parent")
  stages+=("$parent/$name")
done

# A staging's retention runs this holding the lock on descriptor 9, which this
# inherits: the same open lock, which flock takes at once. Run by a person,
# descriptor 9 is opened on the lock here, and flock waits for a staging that
# holds it.
if ! [[ /proc/self/fd/9 -ef $ci/fonts.lock ]]; then exec 9<"$ci/fonts.lock"; fi
flock -x 9
# Checked under the lock, which every removal holds.
for stage in "${stages[@]}"; do
  [[ ! -L $stage ]] || die "$stage is a link: give the stage's own folder"
  [[ -d $stage ]] || die "$stage is not a folder"
done
for stage in "${stages[@]}"; do
  # find without -L lists real folders only, never a link's target.
  find "$stage" -type d ! -perm -u=rwx -exec chmod u+rwx {} +
  rm -rf -- "$stage"
done
