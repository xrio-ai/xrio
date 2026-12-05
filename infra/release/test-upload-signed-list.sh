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
other=$(printf '%s' '{"issuedAt":2,"builds":[]}' | sha256sum)
other=${other%% *}
list=$work/signed/release-list.json
node -e '
  const signature = { key: "0".repeat(16), signature: "A".repeat(86) + "==" }
  process.stdout.write(JSON.stringify({ list: process.argv[1], signatures: [signature] }) + "\n")
' "$text" >"$list"
# The release 7 as GitHub gives it: a draft of the tag holding the files a
# release run uploads, release-list.unsigned.json with the digest given,
# by default the text's, and any other asset given as JSON; each field given
# after as <name>=<JSON> replaces its own, or with <name>= alone is left out.
release() { # [<digest>] [<asset as JSON>] [<name>=<JSON>...]
  node -e '
    const [tag, digest, other, ...fields] = process.argv.slice(1)
    const assets = [
      { name: "SHA256SUMS", id: 1, digest: "sha256:" + "1".repeat(64) },
      { name: "release-list.unsigned.json", id: 2, digest },
      ...(other ? [JSON.parse(other)] : [])
    ]
    const release = {
      id: 7, tag_name: tag, draft: true, published_at: null, assets,
      html_url: "https://github.com/o/r/releases/tag/untagged-1",
      upload_url: "https://uploads.example/repos/o/r/releases/7/assets{?name,label}"
    }
    for (const field of fields) {
      const [name, value] = [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]
      if (value === "") delete release[name]
      else release[name] = JSON.parse(value)
    }
    console.log(JSON.stringify(release))
  ' "$tag" "${1-sha256:$sha256}" "${2:-}" "${@:3}"
}
run() { # [<sha256>] [<list>]
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-signed-list.sh" o/r "$tag" "$commit" 7 "${1:-$sha256}" "${2:-$list}" \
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

# The signed list uploaded to the run's draft, read by its id, under its name, once.
FAKE_RELEASE=$(release) passes "the draft of the run's text"
token_kept "a run that passed"
calls=$(grep -c '^--$' "$work/log/calls")
[[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq $calls ]] ||
  fail "Not every call read the token's header from its standard input"
grep -qx 'https://api.example/repos/o/r/releases/7' "$work/log/calls" || fail "The draft was not read by its id"
if grep -q 'releases?per_page' "$work/log/calls"; then fail "The draft was looked for among the releases, not read by its id"; fi
[[ $(<"$work/log/uploaded") == release-list.json ]] || fail "The list was not uploaded once, as release-list.json"
grep -qF -- "--upload-file
$list" "$work/log/calls" || fail "Another file than the signed list was uploaded"
grep -qF 'of browser-150.0.7800.12: https://github.com/o/r/releases/tag/untagged-1' "$work/stdout" ||
  fail "The draft's address was not printed"
FAKE_TAG_ANNOTATED=1 FAKE_RELEASE=$(release) passes "an annotated tag"

# A list that carries another text than the run's, or no text.
FAKE_RELEASE=$(release "sha256:$other") refused "carries a text whose SHA-256 is $sha256, not $other" \
  "a list of another text" "$other"
printf '{"list": 1, "signatures": []}\n' >"$work/release-list.json"
FAKE_RELEASE=$(release) refused "carries no text" "a list with no text" "" "$work/release-list.json"
printf 'not JSON\n' >"$work/release-list.json"
FAKE_RELEASE=$(release) refused "carries no text" "a list that is not JSON" "" "$work/release-list.json"

# The draft: the run's own, of the tag, still a draft.
refused "the release 7, the draft this run made, cannot be read: it may have been removed" \
  "the draft removed, as before one is made again under the tag"
FAKE_RELEASE=$(release "sha256:$sha256" "" id=8) refused "the release 7 is not a draft of $tag" "another release than the one asked for"
FAKE_RELEASE=$(release "sha256:$sha256" "" draft=false) refused "the release 7 is not a draft of $tag" "the draft published"
FAKE_RELEASE=$(release "sha256:$sha256" "" 'tag_name="browser-150.0.7800.13"') refused "the release 7 is not a draft of $tag" \
  "a draft of another tag"

# Its files: the run's text, once, and no signed list yet.
FAKE_RELEASE=$(release "sha256:$other") refused "holds no release-list.unsigned.json of the text the run wrote" \
  "a draft of another text"
FAKE_RELEASE=$(release "") refused "holds no release-list.unsigned.json of the text the run wrote" \
  "a draft whose text has no SHA-256"
FAKE_RELEASE=$(release "sha256:$sha256" '{"name": "release-list.unsigned.json", "id": 3, "digest": "sha256:'"$sha256"'"}') \
  refused "holds no release-list.unsigned.json of the text the run wrote" "a draft with two texts"
FAKE_RELEASE=$(release "sha256:$sha256" '{"name": "release-list.json", "id": 3}') \
  refused "or holds a release-list.json already" "a draft signed already"
FAKE_RELEASE=$(release "sha256:$sha256" "" upload_url=) refused "the draft names no address for uploads" \
  "a draft with no address for uploads"

# A tag moved since the run.
FAKE_TAG_SHAS=$moved FAKE_RELEASE=$(release) refused "$tag names $moved, not $commit" "a tag moved"

# A failed upload fails the script, and the token stays out of its output.
FAKE_FAILS=release-list.json FAKE_RELEASE=$(release) refused "release-list.json was not uploaded" "a failed upload"
token_kept "a failed upload"

# Arguments refused before anything is read.
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/upload-signed-list.sh" "${@:3}" 2>"$work/stderr"; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r "$tag" "$commit" 7 "$sha256" "$list"
refused_args "usage:" "five arguments" o/r "$tag" "$commit" "$sha256" "$list"
refused_args "is not <owner>/<name>" "a repository with no owner" o "$tag" "$commit" 7 "$sha256" "$list"
refused_args "is not of letters, digits, dots, dashes and underscores" "a tag with a slash" \
  o/r "a/b" "$commit" 7 "$sha256" "$list"
refused_args "is not a commit's full SHA-1" "a short commit" o/r "$tag" cccc 7 "$sha256" "$list"
refused_args "is not a release's id" "a draft named by its tag" o/r "$tag" "$commit" "$tag" "$sha256" "$list"
refused_args "is not a SHA-256 in hexadecimal" "a short SHA-256" o/r "$tag" "$commit" 7 "${sha256:0:63}" "$list"
cp "$list" "$work/list.json"
refused_args "is not a regular file named release-list.json" "another name" o/r "$tag" "$commit" 7 "$sha256" \
  "$work/list.json"
mkdir "$work/linked"
ln -s "$list" "$work/linked/release-list.json"
refused_args "is not a regular file named release-list.json" "a link" o/r "$tag" "$commit" 7 "$sha256" \
  "$work/linked/release-list.json"

echo "upload-signed-list.sh: every case passed"
