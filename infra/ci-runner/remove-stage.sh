#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Removes staged builds of Xrio Browser (stage-browser.sh). Run on the build
# server, when no job uses the stage:
#
#   remove-stage.sh <stage-dir>...
#
# <stage-dir> is a folder of <ci-dir>/builds, such as ~/xrio/ci/builds/<hash>,
# given by its own name, not through a link and with no slash after it; every
# one given is of one <ci-dir>, and none twice. A stage's fonts are hard links to the read-only copies in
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
# The names staging gives the folders of builds: a stage's, the 16 hexadecimal
# digits browser-inputs.sh prints, and the folder mktemp makes for a staging
# in progress, which one stopped before its end leaves. In the C locale, so
# that each range holds only those ASCII characters.
LC_ALL=C
readonly stage_name='^([0-9a-f]{16}|\.staging\.[0-9A-Za-z]{6})$'
# Each is checked before any is removed, so that a mistyped one removes none.
# The last component is taken from the argument's own text, and must be one
# of those names, whole: a command substitution would drop a trailing
# newline, and any other spelling, "link/.", "..", an empty name or a
# trailing slash among them, would leave this to work out which folder it
# means. Only the folder that holds it is resolved.
stages=() ci=
for given in "$@"; do
  name=${given##*/}
  [[ $name =~ $stage_name ]] || die "'$given' does not end in a name staging gives: give the stage's own folder"
  # With its slash, so that "/<name>" is in "/".
  folder=.
  if [[ $given == */* ]]; then folder=${given%/*}/; fi
  # "./" first, so that cd reads a folder named "-" as that folder, not as
  # the previous working directory.
  [[ $folder == /* ]] || folder=./$folder
  # Physically, -P, so that "link/.." is the folder above the link's target,
  # as the system resolves the path, not the folder that holds the link. The
  # slash after it keeps a newline that ends the folder's name, which the
  # command substitution would otherwise drop.
  parent=$(cd -P -- "$folder" 2>/dev/null && printf '%s/' "$PWD") || die "$given is not in a folder"
  parent=${parent%/}
  # A CI directory is the one staging writes its lock in, so that a folder
  # named builds elsewhere is never a stage's.
  [[ ${parent##*/} == builds && -f ${parent%/*}/fonts.lock ]] ||
    die "$given is not in a CI directory's builds folder"
  [[ -z $ci || $ci == "${parent%/*}" ]] || die "$given is of another CI directory than $ci"
  ci=${parent%/*}
  # Given twice, a stage would be removed once and then fail to be found,
  # leaving the stages after it.
  for stage in "${stages[@]}"; do
    [[ $stage != "$parent/$name" ]] || die "$given names $stage again"
  done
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
