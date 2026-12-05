#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Writes stand-ins for system programs, for the tests of this folder to put
# first on PATH:
#
#   bash fixtures/stand-ins.sh <bin> <program>...
#
# Each stand-in, <bin>/<program>, runs the system's program, resolved here,
# before <bin> is on PATH, so that no stand-in finds itself. It fails
# instead, as when temporary storage is full, where a case asks: when
# FAKE_TOOL_FAILS names the program and, with FAKE_TOOL_FAILS_ON set, its
# last argument matches that pattern, as */saved. A sort that fails reads
# its input first, as sort does before it writes, so that what writes to
# it is not stopped by a broken pipe.
set -euo pipefail

die() {
  echo "stand-ins.sh: $*" >&2
  exit 1
}

(($# >= 2)) || die "usage: bash fixtures/stand-ins.sh <bin> <program>..."
bin=$1
shift
[[ -d $bin ]] || die "$bin is not a folder"
for program in "$@"; do
  real=$(command -v "$program") || die "no $program on PATH"
  [[ $real == /* && $real != "$bin"/* ]] || die "$program resolves to $real, not a system program outside $bin"
  reads=":"
  [[ $program != sort ]] || reads="cat >/dev/null"
  # shellcheck disable=SC2016 # the stand-in's own expansions, not this shell's
  printf '#!/usr/bin/env bash\nif [[ ${FAKE_TOOL_FAILS:-} == %s ]] && { [[ -z ${FAKE_TOOL_FAILS_ON:-} ]] || [[ ${!#} == $FAKE_TOOL_FAILS_ON ]]; }; then\n  %s\n  echo "%s: No space left on device" >&2\n  exit 1\nfi\nexec %q "$@"\n' \
    "$program" "$reads" "$program" "$real" >"$bin/$program"
  chmod +x "$bin/$program"
done
