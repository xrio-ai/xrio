#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks upload-draft.sh against a stand-in for curl that answers as
# GitHub's REST API does and records each call: its arguments, and what it
# read from its standard input. Nothing reaches the network.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
tag=browser-150.0.7800.12

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin" "$work/files"
# The stand-in. FAKE_RELEASES is the list of releases it gives, FAKE_DRAFT
# whether the release it makes is a draft, FAKE_FAILS a file whose upload
# fails. Each call's arguments go to calls, one per line, and its standard
# input to input, each call's after a line "--".
cat >"$work/bin/curl" <<'STANDIN'
#!/usr/bin/env bash
set -euo pipefail
{ echo "--"; printf '%s\n' "$@"; } >>"$FAKE_LOG/calls"
{ echo "--"; cat; } >>"$FAKE_LOG/input"
method=GET body=
for ((i = 1; i <= $#; i++)); do
  case ${!i} in
    -X) j=$((i + 1)); method=${!j} ;;
    --data-binary) j=$((i + 1)); body=${!j} ;;
  esac
done
url=${!#}
case "$method $url" in
  "GET "*/releases\?per_page=100) printf '%s\n' "${FAKE_RELEASES:-[]}" ;;
  "POST "*/releases)
    printf '%s\n' "$body" >"$FAKE_LOG/request"
    printf '{"id": 7, "draft": %s, "html_url": "https://github.com/o/r/releases/tag/untagged-1", "upload_url": "https://uploads.example/repos/o/r/releases/7/assets{?name,label}"}\n' "${FAKE_DRAFT:-true}"
    ;;
  "POST https://uploads.example/repos/o/r/releases/7/assets?name="*)
    name=${url##*name=}
    if [[ $name == "${FAKE_FAILS:-}" ]]; then
      echo '{"message": "Validation Failed"}'
      exit 22
    fi
    echo "$name" >>"$FAKE_LOG/uploaded"
    echo '{}'
    ;;
  *) echo "the stand-in has no answer for $method $url" >&2; exit 2 ;;
esac
STANDIN
chmod +x "$work/bin/curl"
printf 'archive' >"$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz"
printf 'sums' >"$work/files/SHA256SUMS"
printf 'The notes, with "quotes" and a\nsecond line.\n' >"$work/notes.md"

run() {
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$here/upload-draft.sh" o/r "$tag" "$work/notes.md" "$work/files/xrio-browser-150.0.7800.12-linux-x64.tar.xz" \
    "$work/files/SHA256SUMS" >"$work/stdout" 2>"$work/stderr"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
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

# A draft made of the tag, with the notes as its text, and each file uploaded.
FAKE_RELEASES='[{"tag_name": "browser-149.0.7700.1", "draft": false}]' run || {
  cat "$work/stderr" >&2
  fail "The upload failed"
}
token_kept "a run that passed"
[[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq 4 ]] ||
  fail "Not every call read the token's header from its standard input"
node -e '
  const request = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const notes = require("node:fs").readFileSync(process.argv[2], "utf8")
  if (request.tag_name !== process.argv[3] || request.draft !== true || request.prerelease !== false) process.exit(1)
  if (request.body !== notes.replace(/\n$/u, "")) process.exit(2)
' "$work/log/request" "$work/notes.md" "$tag" || fail "The release was not asked for as a draft of the tag, with the notes"
printf '%s\n' xrio-browser-150.0.7800.12-linux-x64.tar.xz SHA256SUMS >"$work/expected"
cmp -s "$work/expected" "$work/log/uploaded" || fail "The files were not uploaded under their names"
grep -qF 'publishes: https://github.com/o/r/releases/tag/untagged-1' "$work/stdout" || fail "The draft's address was not printed"

# A tag with a release already, a draft among them, gets no second.
FAKE_RELEASES="[{\"tag_name\": \"$tag\", \"draft\": true}]" refused "has a release already" "a tag with a draft"
[[ ! -e $work/log/request ]] || fail "A release was made for a tag that had one"

# A release GitHub made otherwise than as a draft is named.
FAKE_DRAFT=false refused "is not a draft" "a release that is not a draft"
[[ ! -e $work/log/uploaded ]] || fail "Files were uploaded to a release that is not a draft"

# A failed upload fails the script, and the token stays out of its output.
FAKE_FAILS=SHA256SUMS refused "SHA256SUMS was not uploaded" "a failed upload"
token_kept "a failed upload"

# No token; a file name GitHub would change; a link among the files.
if GITHUB_TOKEN='' bash "$here/upload-draft.sh" o/r "$tag" "$work/notes.md" "$work/files/SHA256SUMS" 2>"$work/stderr"; then
  fail "Not refused: no token"
fi
grep -qF "GITHUB_TOKEN is not set" "$work/stderr" || fail "No token was not named"
printf 'x' >"$work/files/a b.txt"
if GITHUB_TOKEN=$token bash "$here/upload-draft.sh" o/r "$tag" "$work/notes.md" "$work/files/a b.txt" 2>"$work/stderr"; then
  fail "Not refused: a file name with a space"
fi
grep -qF "is not named with letters" "$work/stderr" || fail "A file name with a space was not named"
ln -s "$work/files/SHA256SUMS" "$work/files/link"
if GITHUB_TOKEN=$token bash "$here/upload-draft.sh" o/r "$tag" "$work/notes.md" "$work/files/link" 2>"$work/stderr"; then
  fail "Not refused: a link"
fi
grep -qF "is not a regular file" "$work/stderr" || fail "A link was not named"

echo "upload-draft.sh: every case passed"
