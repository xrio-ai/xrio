#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks upload-draft.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does and records each call: its arguments,
# and what it read from its standard input. Nothing reaches the network.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
tag=browser-150.0.7800.12
commit=cccccccccccccccccccccccccccccccccccccccc
moved=dddddddddddddddddddddddddddddddddddddddd

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin" "$work/files" "$work/pages"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
printf 'archive' >"$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz"
printf 'sums' >"$work/files/SHA256SUMS"
printf 'The notes, with "quotes" and a\nsecond line.\n' >"$work/notes.md"
# A page of <count> published releases of other tags, each with <bytes> of notes.
page() { # <file> <count> <bytes> [<extra release as JSON>]
  node -e '
    const [count, bytes, extra] = [Number(process.argv[1]), Number(process.argv[2]), process.argv[3]]
    const releases = Array.from({ length: count }, (_, i) => ({
      tag_name: "browser-149.0.7700." + i, draft: false, body: "n".repeat(bytes)
    }))
    if (extra) releases.push(JSON.parse(extra))
    console.log(JSON.stringify(releases))
  ' "$2" "$3" "${4:-}" >"$1"
}
run() { # [<earlier tag>]
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-draft.sh" o/r "$tag" "$commit" "${1:-}" "$work/notes.md" \
    "$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz" "$work/files/SHA256SUMS" >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case> [<earlier tag>]
  run "${2:-}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}
refused() { # <what the refusal says> <the case> [<earlier tag>]
  if run "${3:-}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}
# The token reaches curl on its standard input alone, never as an argument,
# and nothing the script prints holds it.
token_kept() {
  if grep -qF "$token" "$work/log/calls"; then fail "The token was an argument of curl: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
}
no_draft() { [[ ! -e $work/log/request ]] || fail "A draft was asked for: $1"; }

# A draft made of the tag, with the notes as its text, and each file
# uploaded; the tag read before the draft and after the upload.
passes "a first release"
token_kept "a run that passed"
calls=$(grep -c '^--$' "$work/log/calls")
[[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq $calls ]] ||
  fail "Not every call read the token's header from its standard input"
node -e '
  const fs = require("node:fs")
  const request = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  const notes = fs.readFileSync(process.argv[2], "utf8")
  if (request.tag_name !== process.argv[3] || request.draft !== true || request.prerelease !== false) process.exit(1)
  if (request.body !== notes.replace(/\n$/u, "")) process.exit(2)
' "$work/log/request" "$work/notes.md" "$tag" || fail "The release was not asked for as a draft of the tag, with the notes"
printf '%s\n' xrio-browser-150.0.7800.12-linux-x64.tar.xz SHA256SUMS >"$work/expected"
cmp -s "$work/expected" "$work/log/uploaded" || fail "The files were not uploaded under their names"
[[ $(wc -l <"$work/log/tag-reads") -eq 2 ]] || fail "The tag was not read before the draft and after the upload"
grep -qF 'publishes: https://github.com/o/r/releases/tag/untagged-1' "$work/stdout" || fail "The draft's address was not printed"

# An annotated tag is read through its object.
FAKE_TAG_ANNOTATED=1 passes "an annotated tag"

# A list of releases larger than any one argument may be, over pages: the
# first a hundred releases with 2 KB of notes each, over 128 KiB in all.
page "$work/pages/page-1.json" 100 2048
page "$work/pages/page-2.json" 3 10
(($(wc -c <"$work/pages/page-1.json") > 131072)) || fail "The first page is not over 128 KiB"
FAKE_RELEASES_DIR=$work/pages passes "a first page over 128 KiB"
grep -qF "page=2" "$work/log/calls" || fail "The second page was not read"

# A draft of the tag on the second page gets no second.
page "$work/pages/page-2.json" 3 10 "{\"tag_name\": \"$tag\", \"draft\": true}"
FAKE_RELEASES_DIR=$work/pages refused "has a release already" "a draft of the tag on the second page"
no_draft "a draft of the tag on the second page"
FAKE_RELEASES="[{\"tag_name\": \"$tag\", \"draft\": false}]" refused "has a release already" "a published release of the tag"

# Another tag's draft, not yet published or removed, stops the run, so
# that each list holds the builds before it.
FAKE_RELEASES='[{"tag_name": "browser-149.0.7700.1", "draft": true}]' refused \
  "browser-149.0.7700.1 has a draft release not yet published" "another tag's draft"
no_draft "another tag's draft"
FAKE_RELEASES='[{"tag_name": "notes-1", "draft": true}]' passes "a draft of a tag that is no browser build's"

# The list is written on the newest published release, which must still be
# the newest when the draft is made.
latest='{"tag_name": "browser-149.0.7700.1", "draft": false}'
FAKE_LATEST=$latest passes "a list written on the newest release" browser-149.0.7700.1
FAKE_LATEST=$latest refused "the newest published release is browser-149.0.7700.1, not none" "a release published since"
no_draft "a release published since"
refused "the newest published release is none, not browser-149.0.7700.1" "an earlier release no longer published" \
  browser-149.0.7700.1
FAKE_LATEST_STATUS=500 refused "answered with HTTP 500" "a server error"

# A tag moved before the draft is made, or during the upload.
FAKE_TAG_SHAS=$moved refused "$tag names $moved before the draft is made" "a tag moved before the draft"
no_draft "a tag moved before the draft"
FAKE_TAG_SHAS="$commit $moved" refused "$tag names $moved after the upload: remove the draft" "a tag moved during the upload"
FAKE_TAG_ANNOTATED=1 FAKE_TAG_SHAS=$moved refused "names $moved before the draft is made" "an annotated tag moved"

# A release GitHub made otherwise than as a draft is named.
FAKE_DRAFT=false refused "is not a draft" "a release that is not a draft"
[[ ! -e $work/log/uploaded ]] || fail "Files were uploaded to a release that is not a draft"

# A failed upload fails the script, and the token stays out of its output.
FAKE_FAILS=SHA256SUMS refused "SHA256SUMS was not uploaded" "a failed upload"
token_kept "a failed upload"

# No token; a commit that is no full SHA-1; a file name GitHub would change; a link.
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/upload-draft.sh" "${@:3}" 2>"$work/stderr"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/SHA256SUMS"
refused_args "is not a commit's full SHA-1" "a short commit" o/r "$tag" cccc "" "$work/notes.md" "$work/files/SHA256SUMS"
printf 'x' >"$work/files/a b.txt"
refused_args "is not named with letters" "a file name with a space" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/a b.txt"
ln -s "$work/files/SHA256SUMS" "$work/files/link"
refused_args "is not a regular file" "a link" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/link"

echo "upload-draft.sh: every case passed"
