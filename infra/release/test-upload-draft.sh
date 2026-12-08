#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks upload-draft.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does and records each call: its arguments,
# and what it read from its standard input; and stand-ins for awk and sort
# that fail where a case asks. Nothing reaches the network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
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
# awk and sort as the system's, each failing where FAKE_TOOL_FAILS names it.
bash "$here/fixtures/stand-ins.sh" "$work/bin" awk sort
printf 'archive' >"$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz"
printf 'sums' >"$work/files/SHA256SUMS"
printf 'The notes, with "quotes" and a\nsecond line.\n' >"$work/notes.md"
# A published browser release as GitHub lists it: browser-149.0.7700.<n>,
# published <n> minutes after a fixed time, with its list's id 1000 + <n>
# unless another is given.
published() { # <n> [<bytes of notes>] [<list's id>]
  node -e '
    const [n, bytes] = [Number(process.argv[1]), Number(process.argv[2])]
    const list = Number(process.argv[3] || 1000 + n)
    console.log(JSON.stringify({
      id: 1 + n, tag_name: "browser-149.0.7700." + n, draft: false,
      published_at: new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString().replace(".000", ""),
      body: "n".repeat(bytes), assets: [{ name: "SHA256SUMS", id: 2000 + n }, { name: "release-list.json", id: list }]
    }))
  ' "$1" "${2:-0}" "${3:-}"
}
# A page of the published releases <first> to <first> + <count> - 1, each
# with <bytes> of notes, and any releases given as JSON after them.
page() { # <file> <first> <count> <bytes> [<release as JSON>...]
  local file=$1 first=$2 count=$3 bytes=$4 n
  shift 4
  {
    for ((n = first; n < first + count; n++)); do published "$n" "$bytes"; done
    printf '%s\n' "$@"
  } | node -e '
    const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter(Boolean)
    console.log("[" + lines.join(",") + "]")
  ' >"$file"
}
run() { # [<earlier release, as "<tag> <list id>">] [<another file>...]
  local predecessor=${1:-}
  if (($#)); then shift; fi
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-draft.sh" o/r "$tag" "$commit" "$predecessor" "$work/notes.md" \
    "$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz" "$work/files/SHA256SUMS" "$@" >"$work/stdout" 2>"$work/stderr"
}
no_draft() { [[ ! -e $work/log/request ]] || fail "A draft was asked for: $1"; }

# A draft made of the tag, with the notes as its text, and each file
# uploaded; the tag read before the draft and after the upload.
passes "a first release"
token_kept "a run that passed"
authorization_read "a run that passed"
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
grep -qF 'publishes: https://github.com/o/r/releases/tag/untagged-1' "$work/stderr" || fail "The draft's address was not printed"
[[ $(<"$work/stdout") == 7 ]] || fail "The draft's id was not printed alone on standard output"

printf '{}' >"$work/files/release-list.unsigned.json"
nightly=$tag-next.20261207
stable_draft='{"id":6,"tag_name":"browser-150.0.7800.11","draft":true,"assets":[]}'
tag=$nightly FAKE_RELEASES="[$stable_draft]" FAKE_PRERELEASE=true \
  passes "a nightly draft beside a stable draft" "" "$work/files/release-list.unsigned.json"
node -e '
  const { draft, prerelease } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  if (draft !== true || prerelease !== true) process.exit(1)
' "$work/log/request" || fail "The draft was not requested as a prerelease"
grep -qxF release-list.next.unsigned.json "$work/log/uploaded" || fail "The nightly list used the stable asset name"
tag=${nightly%.*}.20261239 refused "is not a browser release tag" "an impossible nightly date"
no_draft "an impossible nightly date"
tag=$nightly refused "not marked as a prerelease" "GitHub returned a stable draft for a nightly tag"
[[ ! -e $work/log/uploaded ]] || fail "Files were uploaded to a nightly draft that was not marked as a prerelease"
mistyped_stable_draft='{"id":6,"tag_name":"brower-150.0.7800.11","draft":true,"assets":[{"name":"release-list.json"}]}'
FAKE_RELEASES="[$mistyped_stable_draft]" refused "brower-150.0.7800.11 has a draft release not yet published or removed" \
  "a stable draft retagged with a mistyped prefix"
no_draft "a stable draft retagged with a mistyped prefix"
stable_with_nightly_asset='{"id":6,"tag_name":"browser-150.0.7800.11","draft":true,"prerelease":false,"assets":[{"name":"release-list.next.unsigned.json"}]}'
FAKE_RELEASES="[$stable_with_nightly_asset]" refused "browser-150.0.7800.11 has a draft release not yet published or removed" \
  "a stable draft carrying only a nightly unsigned list"
no_draft "a stable draft carrying only a nightly unsigned list"
tag=$nightly FAKE_RELEASES="[$stable_with_nightly_asset]" FAKE_PRERELEASE=true \
  passes "a nightly draft beside a stable draft with a stray nightly list"

# An annotated tag is read through its object, and through each where it
# names another annotated tag, up to eight tag objects; nine are refused.
FAKE_TAG_ANNOTATED=1 passes "an annotated tag"
FAKE_TAG_ANNOTATED=2 passes "an annotated tag of an annotated tag"
FAKE_TAG_ANNOTATED=8 passes "a chain of eight annotated tags"
FAKE_TAG_ANNOTATED=9 refused "the commit $tag names cannot be read before the draft is made" \
  "a chain of nine annotated tags"
no_draft "a chain of nine annotated tags"

# A list of releases larger than any one argument may be, over pages: the
# first a hundred releases with 2 KB of notes each, over 128 KiB in all.
# The newest of them, on the second page, is the one the list was written on.
page "$work/pages/page-1.json" 0 100 2048
page "$work/pages/page-2.json" 100 3 10
(($(wc -c <"$work/pages/page-1.json") > 131072)) || fail "The first page is not over 128 KiB"
FAKE_RELEASES_DIR=$work/pages passes "a first page over 128 KiB" "browser-149.0.7700.102 1102"
grep -qF "page=2" "$work/log/calls" || fail "The second page was not read"

# A draft of the tag on the second page gets no second.
page "$work/pages/page-2.json" 100 3 10 "{\"tag_name\": \"$tag\", \"draft\": true}"
FAKE_RELEASES_DIR=$work/pages refused "has a release already" "a draft of the tag on the second page" \
  "browser-149.0.7700.102 1102"
no_draft "a draft of the tag on the second page"
# Nor does one on the first page, the second holding none.
page "$work/pages/page-1.json" 0 99 10 "{\"tag_name\": \"$tag\", \"draft\": true}"
page "$work/pages/page-2.json" 100 3 10
FAKE_RELEASES_DIR=$work/pages refused "has a release already" "a draft of the tag on the first of two pages" \
  "browser-149.0.7700.102 1102"
FAKE_RELEASES="[{\"tag_name\": \"$tag\", \"draft\": false}]" refused "has a release already" "a published release of the tag"

# Another tag's draft, not yet published or removed, stops the run, so
# that each list holds the builds before it.
FAKE_RELEASES='[{"tag_name": "browser-149.0.7700.1", "draft": true}]' refused \
  "browser-149.0.7700.1 has a draft release not yet published" "another tag's draft"
no_draft "another tag's draft"
FAKE_RELEASES='[{"tag_name": "browser-149.0.7700.1-2a", "draft": true}]' refused \
  "browser-149.0.7700.1-2a has a draft release not yet published" "a mistyped browser draft"
no_draft "a mistyped browser draft"
FAKE_RELEASES='[{"tag_name": "browser-notes", "draft": true}]' passes "a draft of a tag that is no browser build's"

# The list is written on the newest published browser release, by when it
# was published, which must still be the newest, with the same list, when
# the draft is made.
one=$(published 1)
two=$(published 2)
FAKE_RELEASES="[$two, $one]" passes "a list written on the newest release" "browser-149.0.7700.2 1002"
FAKE_RELEASES="[$one, $two]" passes "the newest found whatever the order" "browser-149.0.7700.2 1002"
# GitHub's own latest may stay the earlier one when the later is published:
# it is not read.
FAKE_RELEASES="[$two, $one]" refused "are browser-149.0.7700.2 1002, not browser-149.0.7700.1 1001" \
  "a later release published without being made latest" "browser-149.0.7700.1 1001"
no_draft "a later release published without being made latest"
FAKE_RELEASES="[$one]" refused "are browser-149.0.7700.1 1001, not none" "a release published since"
no_draft "a release published since"
refused "are none, not browser-149.0.7700.1 1001" "an earlier release no longer published" "browser-149.0.7700.1 1001"
# Its list replaced under the same tag is another file.
FAKE_RELEASES="[$two]" refused "are browser-149.0.7700.2 1002, not browser-149.0.7700.2 999" \
  "the newest release's list replaced" "browser-149.0.7700.2 999"
# Drafts, and releases of other tags, are never the newest.
FAKE_RELEASES="[$one, {\"tag_name\": \"notes-9\", \"draft\": false, \"published_at\": \"2027-01-01T00:00:00Z\"}]" \
  passes "a later release of another tag" "browser-149.0.7700.1 1001"
FAKE_PAGES_FAIL=1 refused "cannot be read" "a page that cannot be read"
no_draft "a page that cannot be read"
# A step that fails while the releases are read fails the run, rather than
# taking a failed read for no draft waiting or no release published: with
# another tag's draft waiting, and with a release published, each written
# as a first release's.
FAKE_TOOL_FAILS=awk FAKE_RELEASES='[{"tag_name": "browser-149.0.7700.1", "draft": true}]' \
  refused "the releases of o/r cannot be read" "an awk that fails while another tag's draft waits"
no_draft "an awk that fails while another tag's draft waits"
FAKE_TOOL_FAILS=sort FAKE_RELEASES="[$one]" refused "the releases of o/r cannot be read" \
  "a sort that fails while a release is published"
no_draft "a sort that fails while a release is published"

# The newest release is read again once the files are uploaded, when the
# releases list the draft too: a release published, or its list replaced,
# during the upload fails the run while the draft is still a draft.
draft="{\"tag_name\": \"$tag\", \"draft\": true, \"published_at\": null}"
FAKE_RELEASES="[$two]" FAKE_RELEASES_LATER="[$draft, $two]" \
  passes "the draft listed after the upload" "browser-149.0.7700.2 1002"
[[ $(grep -c "page=1\$" "$work/log/calls") -eq 2 ]] || fail "The releases were not read before the draft and after the upload"
after="which this list was written on: remove the draft https://github.com/o/r/releases/tag/untagged-1"
FAKE_RELEASES="[$two]" FAKE_RELEASES_LATER="[$draft, $(published 2 0 1099)]" \
  refused "are browser-149.0.7700.2 1099, not browser-149.0.7700.2 1002, $after" \
  "the newest release's list replaced during the upload" "browser-149.0.7700.2 1002"
FAKE_RELEASES="[$two]" FAKE_RELEASES_LATER="[$draft, $(published 3), $two]" \
  refused "are browser-149.0.7700.3 1003, not browser-149.0.7700.2 1002, $after" \
  "a release published during the upload" "browser-149.0.7700.2 1002"
FAKE_RELEASES="[$two]" FAKE_PAGES_FAIL=later \
  refused "cannot be read after the upload: remove the draft" "a page that cannot be read after the upload" \
  "browser-149.0.7700.2 1002"

# A tag moved before the draft is made, or during the upload.
FAKE_TAG_SHAS=$moved refused "$tag names $moved before the draft is made" "a tag moved before the draft"
no_draft "a tag moved before the draft"
FAKE_TAG_SHAS="$commit $moved" refused "$tag names $moved after the upload: remove the draft" "a tag moved during the upload"
FAKE_TAG_ANNOTATED=1 FAKE_TAG_SHAS=$moved refused "names $moved before the draft is made" "an annotated tag moved"
FAKE_TAG_ANNOTATED=2 FAKE_TAG_SHAS=$moved refused "names $moved before the draft is made" "a nested annotated tag moved"

# A release GitHub made otherwise than as a draft is named.
FAKE_DRAFT=false refused "is not a draft" "a release that is not a draft"
[[ ! -e $work/log/uploaded ]] || fail "Files were uploaded to a release that is not a draft"
# One whose id is not a number, which this script prints for the signed list's upload.
FAKE_DRAFT_ID='"seven"' refused "names the release seven, which is no release's id" "a release whose id is no number"
[[ ! -e $work/log/uploaded ]] || fail "Files were uploaded to a release whose id is no number"

# A failed upload fails the script, and the token stays out of its output.
FAKE_FAILS=SHA256SUMS refused "SHA256SUMS was not uploaded" "a failed upload"
token_kept "a failed upload"

# No token; a commit that is no full SHA-1; a file name GitHub would change; a link.
TOKEN='' refused_args "$here/upload-draft.sh" "GITHUB_TOKEN is not set" "no token" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/SHA256SUMS"
refused_args "$here/upload-draft.sh" "is not a commit's full SHA-1" "a short commit" o/r "$tag" cccc "" "$work/notes.md" "$work/files/SHA256SUMS"
printf 'x' >"$work/files/a b.txt"
refused_args "$here/upload-draft.sh" "is not named with letters" "a file name with a space" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/a b.txt"
ln -s "$work/files/SHA256SUMS" "$work/files/link"
refused_args "$here/upload-draft.sh" "is not a regular file" "a link" o/r "$tag" "$commit" "" "$work/notes.md" "$work/files/link"

echo "upload-draft.sh: every case passed"
