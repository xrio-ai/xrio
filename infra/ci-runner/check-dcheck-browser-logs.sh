#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The dcheck job's check of its browsers' stderr, given how its parity and
# Persona steps ended (success, failure, skipped or cancelled):
#
#   check-dcheck-browser-logs.sh <directory> <parity outcome> <persona outcome>
#
# Each suite whose step ran, passing or failing, must have kept its
# browsers' stderr, which check-browser-logs.sh then checks. The Persona
# suite runs only after the parity suite passes, so a parity failure still
# has its browsers checked. When neither ran, as after an earlier step
# failed, no browser of theirs ran, and there is nothing to check.
set -euo pipefail
if (($# != 3)); then
  echo "usage: $0 <directory> <parity outcome> <persona outcome>" >&2
  exit 2
fi
ran() { [[ $1 == success || $1 == failure ]]; }
suites=()
if ran "$2"; then suites+=(parity); fi
if ran "$3"; then suites+=(persona); fi
if ((${#suites[@]} == 0)); then
  echo "Neither the parity nor the Persona suite ran, so no browser stderr is checked."
  exit 0
fi
exec bash "$(dirname "$0")/check-browser-logs.sh" "$1" "${suites[@]}"
