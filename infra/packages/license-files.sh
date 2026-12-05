# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-packed.sh, which checks the contract and the SDK as packed,
# by check-command.sh, which checks the xrio package so, and by
# check-image.sh, which checks the xrio package an image was built from.
#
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

# check_third_party_notices fails when the packed xrio package's
# THIRD_PARTY_NOTICES.txt lists no bundled package as the package's build
# writes one, apps/xrio/scripts/ThirdPartyNotices.ts, and says so: a line of
# 80 `=`; the package's name and version, as `<name> <version>`; its
# `License:` line; and, before the next such line, the heading of one of its
# license or notice files, `---- <file> ----`, with text under it. So a file
# cut to its heading, or to entries without a license's text, fails, though
# it is not empty. Each package's license and notices are held in the
# repository, by the build's tests; this holds that the packed file carries
# at least one.
#
# usage: check_third_party_notices <packed file>
check_third_party_notices() {
  local from=$1 text
  # Read whole, as above.
  text="$(tar -xzOf "$from" package/THIRD_PARTY_NOTICES.txt)" || {
    echo "$(basename "$from")'s THIRD_PARTY_NOTICES.txt cannot be read" >&2
    return 1
  }
  awk '
    BEGIN { rule = sprintf("%80s", ""); gsub(/ /, "=", rule) }
    $0 == rule { state = "heading"; next }
    state == "heading" { state = $0 ~ /^[^ ,]+ [^ ,]+$/ ? "license" : ""; next }
    state == "license" { state = $0 ~ /^License: [^ ]/ ? "files" : ""; next }
    (state == "files" || state == "text") && /^---- .+ ----$/ { state = "text"; next }
    state == "text" && /[^ \t]/ { found = 1; exit }
    END { exit !found }
  ' <<< "$text" && return 0
  echo "$(basename "$from")'s THIRD_PARTY_NOTICES.txt lists no bundled package with its license's text" >&2
  return 1
}
