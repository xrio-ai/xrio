#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for gh, copied as gh first on PATH by test-check-draft.sh, for
# `gh attestation verify` alone: it records each call's arguments in
# $FAKE_LOG/gh, one per line, each call's after a line "--", and fails for
# the archive named by FAKE_ATTEST_FAILS, as gh does for an archive without
# the attestation asked for. Nothing reaches the network.
set -euo pipefail
{
  echo "--"
  printf '%s\n' "$@"
} >>"$FAKE_LOG/gh"
[[ ${1-} == attestation && ${2-} == verify ]] || {
  echo "the stand-in has no answer for gh $*" >&2
  exit 2
}
if [[ -n ${FAKE_ATTEST_FAILS:-} && ${3##*/} == "$FAKE_ATTEST_FAILS" ]]; then
  echo "Error: verifying with issuer \"sigstore.dev\"" >&2
  exit 1
fi
echo "${3##*/} was attested by:"
