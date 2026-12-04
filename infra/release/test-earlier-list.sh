#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks earlier-list.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does. Nothing reaches the network.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
printf '{"list": "the signed list", "signatures": []}\n' >"$work/served.json"
release() { # <asset names...>: the newest release's answer, with these assets
  node -e '
    const assets = process.argv.slice(1).map((name, i) => ({
      name, url: "https://api.example/repos/o/r/releases/assets/" + (i + 1)
    }))
    console.log(JSON.stringify({ tag_name: "browser-149.0.7700.1", draft: false, assets }))
  ' "$@"
}
run() {
  rm -rf "$work/log" "$work/earlier.json"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSET=$work/served.json GITHUB_TOKEN=$token \
    GITHUB_API_URL=https://api.example bash "$here/earlier-list.sh" o/r "$work/earlier.json" \
    >"$work/stdout" 2>"$work/stderr"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  [[ ! -e $work/earlier.json ]] || fail "A list was written: $2"
}
token_kept() {
  if grep -qF "$token" "$work/log/calls"; then fail "The token was an argument of curl: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
}

# No release published: nothing written, nothing printed, no failure.
run || {
  cat "$work/stderr" >&2
  fail "No release published failed"
}
[[ ! -e $work/earlier.json && ! -s $work/stdout ]] || fail "Something was written with no release published"
token_kept "no release published"

# The newest release's release-list.json, as served, among its other files.
FAKE_LATEST=$(release SHA256SUMS release-list.json xrio-browser-149.0.7700.1-linux-x64.tar.xz) run || {
  cat "$work/stderr" >&2
  fail "The earlier list was not fetched"
}
cmp -s "$work/served.json" "$work/earlier.json" || fail "The list written is not the one served"
[[ $(<"$work/stdout") == browser-149.0.7700.1 ]] || fail "The tag of the list's release was not printed"
grep -qxF "https://api.example/repos/o/r/releases/assets/2" "$work/log/calls" || fail "Another file than the list was downloaded"
grep -qxF "Accept: application/octet-stream" "$work/log/calls" || fail "The list was not asked for as a file"
token_kept "a list fetched"

# A newest release without a list, or a failed answer, writes no list.
FAKE_LATEST=$(release SHA256SUMS) refused "has no release-list.json" "a release without a list"
FAKE_LATEST=$(release release-list.json release-list.json) refused "has no release-list.json" "a release with two lists"
FAKE_LATEST_STATUS=500 refused "answered with HTTP 500" "a server error"
FAKE_LATEST=$(release release-list.json) FAKE_ASSET_FAILS=1 refused "cannot be downloaded" "a failed download"
token_kept "a server error"

# An out file that exists is never written over.
touch "$work/earlier.json"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/earlier-list.sh" o/r "$work/earlier.json" \
  2>"$work/stderr"; then
  fail "Not refused: an existing out file"
fi
grep -qF "exists already" "$work/stderr" || fail "An existing out file was not named"

echo "earlier-list.sh: every case passed"
