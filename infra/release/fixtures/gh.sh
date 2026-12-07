#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for gh, copied as gh first on PATH by test-check-draft.sh, for
# `gh attestation verify` alone: it records each call's arguments in
# $FAKE_LOG/gh, one per line, each call's after a line "--", and fails for
# the archive named by FAKE_ATTEST_FAILS, as gh does for an archive without
# the attestation asked for, and, with FAKE_GH_ACCEPTS set, for any token but
# that one, taken as gh takes it, GH_TOKEN first, then GITHUB_TOKEN, as gh
# does for bad credentials. Nothing reaches the network.
set -euo pipefail
{
  echo "--"
  printf '%s\n' "$@"
} >>"$FAKE_LOG/gh"
[[ ${1-} == attestation && ${2-} == verify ]] || {
  echo "the stand-in has no answer for gh $*" >&2
  exit 2
}
used=${GH_TOKEN:-${GITHUB_TOKEN:-}}
if [[ -n ${FAKE_GH_ACCEPTS:-} && $used != "$FAKE_GH_ACCEPTS" ]]; then
  echo "HTTP 401: Bad credentials (https://api.github.com/)" >&2
  exit 1
fi
if [[ -n ${FAKE_ATTEST_FAILS:-} && ${3##*/} == "$FAKE_ATTEST_FAILS" ]]; then
  echo "Error: verifying with issuer \"sigstore.dev\"" >&2
  exit 1
fi
if [[ -n ${FAKE_ATTEST_SUMS:-} ]]; then
  digest=$(sha256sum <"$3")
  grep -qxF "${digest%% *} *${3##*/}" "$FAKE_ATTEST_SUMS" || {
    echo "No attestation for this file's digest" >&2
    exit 1
  }
fi
echo "${3##*/} was attested by:"
