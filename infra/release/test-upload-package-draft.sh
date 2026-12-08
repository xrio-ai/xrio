#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks upload-package-draft.sh against fixtures/curl.sh, a stand-in for
# curl that answers as GitHub's REST API does and records each call: a tag
# with no release gets a draft, no prerelease, of the notes, with each file
# uploaded, and its id printed; and it refuses, each saying why: a tag with
# a release, a draft or not, on any page of the releases; a tag that names
# another commit before the draft is made, or after the upload; a release
# GitHub makes as no draft; a failed upload; a tag that is not v<version>;
# a commit that is no full SHA-1; and a file named otherwise than with
# letters, digits, dots, dashes and underscores. The token reaches curl on
# its standard input alone, and nothing printed holds it. Nothing reaches
# the network.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
commit=cccccccccccccccccccccccccccccccccccccccc

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin" "$work/files"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
printf 'package' >"$work/files/xrio-dev-0.1.0.tgz"
printf 'sums' >"$work/files/SHA256SUMS"
printf '%064d\n' 0 >"$work/xrio-image.sha256"
printf 'Pins Xrio Browser 150.0.7800.12, of the release browser-150.0.7800.12.\n\n### Minor Changes\n\n- "The" first.\n\n' >"$work/notes.md"
files=("$work/files/xrio-dev-0.1.0.tgz" "$work/files/SHA256SUMS" "$work/xrio-image.sha256")
tag=v0.1.0
run() { # [<tag>] [<commit>] [<file>...]
  rm -rf "$work/log"
  mkdir "$work/log"
  local given=("${files[@]}")
  (($# <= 2)) || given=("${@:3}")
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-package-draft.sh" o/r "${1:-$tag}" "${2:-$commit}" "$work/notes.md" "${given[@]}" \
    >"$work/stdout" 2>"$work/stderr"
}

export FAKE_RELEASES='[{"tag_name": "browser-150.0.7800.12", "draft": false}, {"tag_name": "v0.0.9", "draft": false}]'
passes "a tag with no release"
[[ $(<"$work/stdout") == 7 ]] || fail "It printed $(<"$work/stdout"), not the draft's id"
node -e '
  const { deepStrictEqual } = require("node:assert")
  const { readFileSync } = require("node:fs")
  const [request, notes] = process.argv.slice(1)
  deepStrictEqual(JSON.parse(readFileSync(request, "utf8")), {
    tag_name: "v0.1.0", name: "v0.1.0", body: readFileSync(notes, "utf8").replace(/\n+$/u, ""), draft: true, prerelease: false
  })
' "$work/log/request" "$work/notes.md" || fail "The draft was asked for otherwise than as a draft of the notes"
[[ $(<"$work/log/uploaded") == $'xrio-dev-0.1.0.tgz\nSHA256SUMS\nxrio-image.sha256' ]] || fail "It uploaded $(<"$work/log/uploaded")"
[[ $(wc -l <"$work/log/tag-reads") == 2 ]] || fail "It read the tag otherwise than before the draft and after the upload"
token_kept "a tag with no release"
nightly=v0.1.1-next.20261208
FAKE_PRERELEASE=true passes "a nightly tag gets a draft prerelease" "$nightly"
node -e '
  const request = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  if (request.tag_name !== process.argv[2] || request.draft !== true || request.prerelease !== true) process.exit(1)
' "$work/log/request" "$nightly" || fail "The nightly release was not requested as a draft prerelease"
refused "is not marked as a prerelease" "a nightly draft whose prerelease flag was removed" "$nightly"
[[ ! -e $work/log/uploaded ]] || fail "A nightly draft without its prerelease flag received files"


FAKE_RELEASES='[{"tag_name": "v0.1.0", "draft": true}]' refused "v0.1.0 has a release already" "a tag with a draft"
[[ ! -e $work/log/request ]] || fail "A draft was made for a tag with a draft"
mkdir "$work/pages"
node -e '
  const pages = process.argv[1]
  const page = (from) => Array.from({ length: 100 }, (_, n) => ({ tag_name: "v0.0." + (from + n), draft: false }))
  require("node:fs").writeFileSync(pages + "/page-1.json", JSON.stringify(page(0)))
  require("node:fs").writeFileSync(pages + "/page-2.json", JSON.stringify([{ tag_name: "v0.1.0", draft: false }]))
' "$work/pages"
FAKE_RELEASES_DIR=$work/pages refused "v0.1.0 has a release already" "a tag with a published release on the second page"
FAKE_PAGE_FAILS=2 FAKE_RELEASES_DIR=$work/pages refused "the releases of o/r cannot be read" "a page that cannot be read"
FAKE_TAG_SHAS=dddddddddddddddddddddddddddddddddddddddd refused "v0.1.0 no longer names the commit" "a tag moved before the draft"
[[ ! -e $work/log/request ]] || fail "A draft was made for a tag that names another commit"
FAKE_TAG_SHAS="$commit dddddddddddddddddddddddddddddddddddddddd" refused "v0.1.0 was moved during the upload: remove the draft" \
  "a tag moved during the upload"
FAKE_DRAFT=false refused "is not a draft: unpublish it by hand" "a release GitHub makes as no draft"
[[ ! -e $work/log/uploaded ]] || fail "A file was uploaded to a release that is no draft"
FAKE_FAILS=SHA256SUMS refused "SHA256SUMS was not uploaded to the draft 7: remove the draft" "a failed upload"
refused "the tag browser-150.0.7800.12 is not v<version>" "a browser release's tag" browser-150.0.7800.12
refused "the tag v0.1 is not v<version>" "a tag of two numbers" v0.1
refused "is not a commit's full SHA-1" "a commit's short SHA-1" "$tag" cccccccc
printf 'x' >"$work/files/xrio dev.tgz"
refused "is not named with letters, digits" "a file whose name holds a space" "$tag" "$commit" "$work/files/xrio dev.tgz"
token_kept "the refusals"
echo "upload-package-draft.sh: every case passed"
