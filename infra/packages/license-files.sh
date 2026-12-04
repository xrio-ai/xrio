# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-packed.sh, which checks the contract and the SDK as packed,
# and by check-command.sh, which checks the xrio package so:
# check_license_files fails when the packed file lacks its LICENSE or its
# NOTICE at its root, or holds either without text, and says which. npm
# packs a package's LICENSE whatever its manifest's `files` names, but a
# manifest whose `files` lists what it packs, as the contract's and the
# SDK's do, packs a NOTICE only when it names it, so such a package can lose
# its NOTICE by that list alone. What each file says is held in the
# repository, by tests/Notices.unit.test.ts; this holds that the packed file
# carries them.
#
# usage: check_license_files <packed file>

check_license_files() {
  local packed=$1 listing name text missing=0
  listing="$(tar -tzf "$packed")" || { echo "$packed cannot be read" >&2; return 1; }
  for name in LICENSE NOTICE; do
    if ! grep -qxF "package/$name" <<< "$listing"; then
      echo "$(basename "$packed") holds no $name at its root" >&2
      missing=1
      continue
    fi
    # Read whole, not piped to a reader that may stop early and leave tar writing to a closed pipe.
    text="$(tar -xzOf "$packed" "package/$name")" || { echo "$packed cannot be read" >&2; return 1; }
    if [[ $text != *[![:space:]]* ]]; then
      echo "$(basename "$packed") holds a $name without text" >&2
      missing=1
    fi
  done
  return "$missing"
}
