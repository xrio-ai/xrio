#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks upload-signed-list.sh against fixtures/curl.sh, a stand-in for curl
# that answers as GitHub's REST API does and records each call: its
# arguments, and what it read from its standard input. Nothing reaches the
# network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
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
mkdir "$work/bin" "$work/signed"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
# The list's text, and the list signed as sign-list.mjs writes it: the
# signature's bytes are not read here.
text='{"issuedAt":1,"builds":[]}'
sha256=$(printf '%s' "$text" | sha256sum)
sha256=${sha256%% *}
list=$work/signed/release-list.json
node -e '
  const signature = { key: "0".repeat(16), signature: "A".repeat(86) + "==" }
  process.stdout.write(JSON.stringify({ list: process.argv[1], signatures: [signature] }) + "\n")
' "$text" >"$list"
# The draft of the tag as GitHub lists it, holding the files a release run
# uploads and release-list.unsigned.json with <digest>, and any other asset
# given as JSON.
draft() { # [<digest>] [<asset as JSON>]
  node -e '
    const [tag, digest, other] = process.argv.slice(1)
    const assets = [
      { name: "SHA256SUMS", id: 1, digest: "sha256:" + "1".repeat(64) },
      { name: "release-list.unsigned.json", id: 2, digest },
      ...(other ? [JSON.parse(other)] : [])
    ]
    console.log(JSON.stringify({
      tag_name: tag, draft: true, published_at: null, id: 7, assets,
      html_url: "https://github.com/o/r/releases/tag/untagged-1",
      upload_url: "https://uploads.example/repos/o/r/releases/7/assets{?name,label}"
    }))
  ' "$tag" "${1-sha256:$sha256}" "${2:-}"
}
run() { # [<sha256>] [<list>]
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-signed-list.sh" o/r "$tag" "$commit" "${1:-$sha256}" "${2:-$list}" \
    >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case> [<sha256>] [<list>]
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}
refused() { # <what the refusal says> <the case> [<sha256>] [<list>]
  if run "${@:3}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  [[ ! -e $work/log/uploaded ]] || fail "The list was uploaded: $2"
}
token_kept() {
  if grep -qF "$token" "$work/log/calls"; then fail "The token was an argument of curl: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
}

# The signed list uploaded to the tag's draft, under its name, once.
FAKE_RELEASES="[$(draft)]" passes "the draft of the run's text"
token_kept "a run that passed"
calls=$(grep -c '^--$' "$work/log/calls")
[[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq $calls ]] ||
  fail "Not every call read the token's header from its standard input"
[[ $(<"$work/log/uploaded") == release-list.json ]] || fail "The list was not uploaded once, as release-list.json"
grep -qF -- "--upload-file
$list" "$work/log/calls" || fail "Another file than the signed list was uploaded"
grep -qF 'of browser-150.0.7800.12: https://github.com/o/r/releases/tag/untagged-1' "$work/stdout" ||
  fail "The draft's address was not printed"
FAKE_TAG_ANNOTATED=1 FAKE_RELEASES="[$(draft)]" passes "an annotated tag"

# A list that signs another text than the run's, or is no signed list.
other=$(printf '%s' '{"issuedAt":2,"builds":[]}' | sha256sum)
FAKE_RELEASES="[$(draft "sha256:${other%% *}")]" refused "signs a text whose SHA-256 is $sha256, not ${other%% *}" \
  "a list of another text" "${other%% *}"
printf '{"list": 1, "signatures": []}\n' >"$work/release-list.json"
FAKE_RELEASES="[$(draft)]" refused "is no signed release list" "a list with no text" "" "$work/release-list.json"
printf 'not JSON\n' >"$work/release-list.json"
FAKE_RELEASES="[$(draft)]" refused "is no signed release list" "a list that is not JSON" "" "$work/release-list.json"

# The draft: one of the tag, a draft, of the run's text, with no signed list yet.
refused "has no draft release" "no release of the tag"
FAKE_RELEASES="[$(draft), $(draft)]" refused "or more than one release" "two releases of the tag"
FAKE_RELEASES="$(draft | node -e 'const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); r.draft = false; console.log(JSON.stringify([r]))')" \
  refused "or one published" "a published release of the tag"
FAKE_RELEASES="[$(draft "sha256:${other%% *}")]" refused "holds no release-list.unsigned.json of the text the run wrote" \
  "a draft of another text"
FAKE_RELEASES="[$(draft "")]" refused "holds no release-list.unsigned.json of the text the run wrote" \
  "a draft whose text has no SHA-256"
FAKE_RELEASES="[$(draft "sha256:$sha256" '{"name": "release-list.unsigned.json", "id": 3, "digest": "sha256:'"$sha256"'"}')]" \
  refused "holds no release-list.unsigned.json of the text the run wrote" "a draft with two texts"
FAKE_RELEASES="[$(draft "sha256:$sha256" '{"name": "release-list.json", "id": 3}')]" \
  refused "or holds a release-list.json already" "a draft signed already"
FAKE_PAGES_FAIL=1 refused "the releases of o/r cannot be read" "a page that cannot be read"

# A tag moved since the run.
FAKE_TAG_SHAS=$moved FAKE_RELEASES="[$(draft)]" refused "$tag names $moved, not $commit" "a tag moved"

# A failed upload fails the script, and the token stays out of its output.
FAKE_FAILS=release-list.json FAKE_RELEASES="[$(draft)]" refused "release-list.json was not uploaded" "a failed upload"
token_kept "a failed upload"

# No token; a commit that is no full SHA-1; a SHA-256 that is none; a list by another name; a link.
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/upload-signed-list.sh" "${@:3}" 2>"$work/stderr"; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r "$tag" "$commit" "$sha256" "$list"
refused_args "is not a commit's full SHA-1" "a short commit" o/r "$tag" cccc "$sha256" "$list"
refused_args "is not a SHA-256 in hexadecimal" "a short SHA-256" o/r "$tag" "$commit" "${sha256:0:63}" "$list"
cp "$list" "$work/list.json"
refused_args "is not a regular file named release-list.json" "another name" o/r "$tag" "$commit" "$sha256" "$work/list.json"
mkdir "$work/linked"
ln -s "$list" "$work/linked/release-list.json"
refused_args "is not a regular file named release-list.json" "a link" o/r "$tag" "$commit" "$sha256" \
  "$work/linked/release-list.json"

echo "upload-signed-list.sh: every case passed"
