#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks earlier-list.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does, and stand-ins for awk and sort that
# fail where a case asks. Nothing reaches the network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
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
# awk and sort as the system's, each failing where FAKE_TOOL_FAILS names it,
# as when temporary storage is full: sort once it has read its input. Each
# is resolved before PATH holds the stand-ins.
for tool in awk sort; do
  when=":"
  [[ $tool != sort ]] || when="cat >/dev/null"
  # shellcheck disable=SC2016 # the stand-in's own expansion, not this shell's
  printf '#!/usr/bin/env bash\nif [[ ${FAKE_TOOL_FAILS:-} == %s ]]; then %s; echo "%s: No space left on device" >&2; exit 1; fi\nexec %q "$@"\n' \
    "$tool" "$when" "$tool" "$(command -v "$tool")" >"$work/bin/$tool"
  chmod +x "$work/bin/$tool"
done
printf '{"list": "the signed list", "signatures": []}\n' >"$work/served.json"
# A release as GitHub lists it: a tag, whether it is a draft, when it was
# published, and its files, the <n>th file's id <base> + <n>.
release() { # <tag> <draft> <published at> <base> <file names...>
  node -e '
    const [tag, draft, publishedAt, base, ...names] = process.argv.slice(1)
    const assets = names.map((name, i) => ({ name, id: Number(base) + i }))
    console.log(JSON.stringify({ tag_name: tag, draft: draft === "true", published_at: publishedAt || null, assets }))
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

# The newest published browser release's release-list.json, as served,
# among its other files: by when it was published, not by its place.
older=$(release browser-149.0.7700.1 false 2026-11-01T10:00:00Z 10 SHA256SUMS release-list.json)
newer=$(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 SHA256SUMS release-list.json)
# A release made a draft again may keep the time it was published.
draft=$(release browser-149.0.7700.3 true 2026-11-20T10:00:00Z 30 release-list.json)
other=$(release notes-1 false 2026-12-01T10:00:00Z 40 release-list.json)
FAKE_RELEASES="[$draft, $other, $older, $newer]" run || {
  cat "$work/stderr" >&2
  fail "The earlier list was not fetched"
}
cmp -s "$work/served.json" "$work/earlier.json" || fail "The list written is not the one served"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "The newest release's tag and list were not printed"
grep -qxF "https://api.example/repos/o/r/releases/assets/21" "$work/log/calls" || fail "Another file than the newest list was downloaded"
grep -qxF "Accept: application/octet-stream" "$work/log/calls" || fail "The list was not asked for as a file"
token_kept "a list fetched"

# A newest release without a list, or a failed answer, writes no list.
FAKE_RELEASES="[$older, $(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 SHA256SUMS)]" \
  refused "browser-149.0.7700.2, has no release-list.json" "a newest release without a list"
FAKE_RELEASES="[$(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 release-list.json release-list.json)]" \
  refused "has no release-list.json" "a release with two lists"
FAKE_PAGES_FAIL=1 refused "cannot be read" "a page that cannot be read"
token_kept "a page that cannot be read"
# A step that fails while the releases are read fails the fetch, rather than
# taking the run for the first release's.
for tool in awk sort; do
  FAKE_TOOL_FAILS=$tool FAKE_RELEASES="[$older, $newer]" refused "the releases of o/r cannot be read" \
    "a $tool that fails while the releases are read"
done
FAKE_RELEASES="[$newer]" FAKE_ASSET_FAILS=1 refused "cannot be downloaded" "a failed download"

# An out file that exists is never written over.
touch "$work/earlier.json"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/earlier-list.sh" o/r "$work/earlier.json" \
  2>"$work/stderr"; then
  fail "Not refused: an existing out file"
fi
grep -qF "exists already" "$work/stderr" || fail "An existing out file was not named"

echo "earlier-list.sh: every case passed"
