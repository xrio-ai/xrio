# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# shellcheck disable=SC2154 # fixture is set by the test that sources this file.
# Sourced by the tests of check-packed.sh and check-command.sh, which set
# `fixture`, a folder of their own that they remove, and `fail`, which ends
# the test with a message: repacked writes a packed file again, broken as a
# case asks, and says reads what a check said of it.

# Writes the packed file <packed> again, as `$fixture/<name>.tgz`, with its
# manifest changed by <manifest change>, JavaScript that changes `manifest`,
# and after running the command <change>, if given, in the unpacked
# package's folder. Prints the new file's path.
#
# usage: repacked <packed> <name> <manifest change> [<change>]
repacked() {
  local original=$1 name=$2 edit=$3 change=${4-}
  rm -rf "$fixture/unpacked" || return 1
  mkdir "$fixture/unpacked" || return 1
  tar -xzf "$original" -C "$fixture/unpacked" || return 1
  node -e "
    const { readFileSync, writeFileSync } = require('node:fs')
    const file = process.argv[1]
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    $edit
    writeFileSync(file, JSON.stringify(manifest, null, 2))
  " "$fixture/unpacked/package/package.json" || return 1
  # So that `cd` takes a relative folder from the working directory, and prints
  # nothing of its own, whatever CDPATH the caller's shell set.
  unset CDPATH
  if [[ -n $change ]]; then (cd "$fixture/unpacked/package" && eval "$change") || return 1; fi
  tar -czf "$fixture/$name.tgz" -C "$fixture/unpacked" package || return 1
  echo "$fixture/$name.tgz"
}

# Whether the log <log> of the case <name>, without the colors the tools add
# when CI is set, which split a message's words, says <expected>: the test
# fails when it does not, saying which of <what> it was.
says() {
  local name=$1 log=$2 expected=$3 what=$4
  # Matched without a pipe, as literal text, so that no reader can stop early and leave sed writing to a closed pipe,
  # which `pipefail` would take for a log that does not say it.
  [[ $(sed $'s/\x1b\[[0-9;]*m//g' "$log") == *"$expected"* ]] || {
    cat "$log"
    fail "$what ($name) does not say: $expected"
  }
}
