#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-draft.sh against fixtures/curl.sh and fixtures/gh.sh,
# stand-ins for curl and gh that answer as GitHub's REST API and
# `gh attestation verify` do and record each call. Nothing reaches the
# network. The script runs from a copy of this repository's layout whose
# list check is this repository's, trusting a key made by this test, since no
# test holds a private half of the keys a release trusts.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repository=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
tag=browser-150.0.7800.12
earlier=browser-150.0.7800.11
commit=cccccccccccccccccccccccccccccccccccccccc
moved=dddddddddddddddddddddddddddddddddddddddd
archive=xrio-browser-150.0.7800.12-linux-x64.tar.xz
database=dbip-city-lite-2026-12.mmdb.gz

fail() {
  echo "$*" >&2
  exit 1
}

# The repository's layout, as check-draft.sh finds the list's check from its own folder.
mkdir -p "$work/repo/infra/release" "$work/repo/packages/engine/scripts" "$work/bin"
ln -s "$here/check-draft.sh" "$here/github-api.sh" "$work/repo/infra/release/"
# The list's check, as the script runs it from there: the same check, by this
# repository's code, trusting the test's key alone, FAKE_RELEASE_KEY, in
# place of the keys a release trusts.
cat >"$work/repo/packages/engine/scripts/check-release-list.ts" <<'EOF'
// SPDX-License-Identifier: AGPL-3.0-only
import { pathToFileURL } from "node:url"
const at = (path) => pathToFileURL(`${process.env.FAKE_REPOSITORY}/packages/engine/${path}`).href
const { main } = await import(at("scripts/ReleaseListCheck.ts"))
const { trustedKey } = await import(at("src/ReleaseKeys.ts"))
const key = trustedKey(process.env.FAKE_RELEASE_KEY ?? "")
if (key._tag !== "Success") throw new Error(`FAKE_RELEASE_KEY: ${key.failure}`)
main([key.success])
EOF
cp "$here/fixtures/curl.sh" "$work/bin/curl"
cp "$here/fixtures/gh.sh" "$work/bin/gh"
chmod +x "$work/bin/curl" "$work/bin/gh"

# A key pair of the test's: the public half's 32 bytes in base64, and the private half.
key=$(node -e '
  const { generateKeyPairSync } = require("node:crypto")
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  require("node:fs").writeFileSync(process.argv[1], privateKey.export({ format: "pem", type: "pkcs8" }))
  console.log(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"))
' "$work/key.pem")

# The draft's files, as a release run uploads them, in $work/draft.
draft_files() {
  rm -rf "$work/draft"
  mkdir "$work/draft"
  printf 'the archive' >"$work/draft/$archive"
  printf 'the database' >"$work/draft/$database"
  printf 'the credit' >"$work/draft/LOCATION_DATABASE_NOTICE.txt"
  (cd "$work/draft" && sha256sum --binary -- "$archive" >SHA256SUMS)
}

# Writes the draft's release-list.json: a list whose newest build names the
# draft's archive and database under the folder of <at>, a tag, and whose
# build before it is <before>'s, a tag, or none when it is "". It is signed
# by the test's key, or as <signing> says: "unsigned", or "other", by a key
# the check does not trust. <change>, a JavaScript statement, may change the
# list first.
signed_list() { # <at> <before> [<signing>] [<change>]
  node -e '
    const { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign } = require("node:crypto")
    const fs = require("node:fs")
    const [folder, archive, database, at, before, signing, change, keyFile] = process.argv.slice(1)
    const base = (tag) => "https://github.com/o/r/releases/download/" + tag + "/"
    const file = (name) => {
      const bytes = fs.readFileSync(folder + "/" + name)
      return { url: base(at) + name, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }
    }
    const newest = {
      version: "150.0.7800.12", security: true,
      downloads: { "linux-x64": { ...file(archive), executable: "chrome", build: "0123456789abcdef" } },
      locationDatabase: { ...file(database), buildEpoch: 1764547200 }
    }
    const old = (tag) => ({
      version: "150.0.7800.11", security: false,
      downloads: { "linux-x64": {
        url: base(tag) + "xrio-browser-150.0.7800.11-linux-x64.tar.xz", sha256: "a".repeat(64), size: 1,
        executable: "chrome", build: "fedcba9876543210"
      } },
      locationDatabase: { url: base(tag) + "dbip-city-lite-2026-11.mmdb.gz", sha256: "b".repeat(64), size: 1, buildEpoch: 1761955200 }
    })
    const list = { issuedAt: 1764900000000, builds: before === "" ? [newest] : [newest, old(before)] }
    new Function("list", change)(list)
    const text = JSON.stringify(list)
    const privateKey = signing === "other" ? generateKeyPairSync("ed25519").privateKey : createPrivateKey(fs.readFileSync(keyFile))
    const raw = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url")
    const id = createHash("sha256").update(raw).digest("hex").slice(0, 16)
    const signatures = signing === "unsigned" ? [] : [{ key: id, signature: sign(null, Buffer.from(text), privateKey).toString("base64") }]
    fs.writeFileSync(folder + "/release-list.json", JSON.stringify({ list: text, signatures }) + "\n")
  ' "$work/draft" "$archive" "$database" "$1" "$2" "${3:-signed}" "${4:-}" "$work/key.pem"
}

# The releases as GitHub lists them: <earlier>, published, with its list,
# unless <published> is "none"; and, unless <draft> is "none", this tag's
# draft holding each file of $work/draft, by its SHA-256, or by <digest> for
# the file <replaced>.
releases() { # [<published>] [<draft>] [<replaced>] [<digest>]
  node -e '
    const { createHash } = require("node:crypto")
    const fs = require("node:fs")
    const [folder, tag, earlier, published, draft, replaced, digest] = process.argv.slice(1)
    const releases = []
    if (draft !== "none") {
      const names = fs.readdirSync(folder).sort()
      releases.push({
        tag_name: tag, draft: true, published_at: null,
        assets: names.map((name, i) => ({
          id: i + 1, name, updated_at: "2026-12-05T01:00:00Z",
          digest: "sha256:" + (name === replaced ? digest : createHash("sha256").update(fs.readFileSync(folder + "/" + name)).digest("hex"))
        }))
      })
    }
    if (published !== "none") {
      releases.push({
        tag_name: earlier, draft: false, published_at: "2026-11-30T00:00:00Z",
        assets: [{ id: 500, name: "release-list.json", updated_at: "2026-11-30T00:00:00Z" }]
      })
    }
    releases.push({ tag_name: "v0.1.0", draft: false, published_at: "2026-12-01T00:00:00Z", assets: [] })
    console.log(JSON.stringify(releases))
  ' "$work/draft" "$tag" "$earlier" "${1:-}" "${2:-}" "${3:-}" "${4:-}"
}

# The draft's files as the asset downloads give them, by their ids, as releases lists them.
assets() {
  rm -rf "$work/assets"
  mkdir "$work/assets"
  local i=0 name
  while read -r name; do
    i=$((i + 1))
    cp "$work/draft/$name" "$work/assets/$i"
  done < <(find "$work/draft" -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort)
}

run_json() { # <conclusion> [<head branch>] [<path>] [<event>]
  printf '{"path": "%s", "event": "%s", "head_branch": "%s", "status": "completed", "conclusion": "%s", "head_sha": "%s"}' \
    "${3:-.github/workflows/release.yml}" "${4:-push}" "${2:-$tag}" "$1" "$commit"
}
jobs_json() { # <attestation's conclusion> [<files job's conclusion>]
  printf '{"total_count": 2, "jobs": [{"name": "the release'"'"'s files, uploaded to a draft release", "conclusion": "%s"}, {"name": "an attestation of each archive", "conclusion": "%s"}]}' \
    "${2:-success}" "$1"
}

# The saved releases: <earlier> published, before the tag.
save() { # [<published>]
  rm -f "$work/saved"
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RELEASES=${FAKE_RELEASES:-$(releases "${1:-}" none)} bash "$work/repo/infra/release/check-draft.sh" save o/r "$work/saved" \
    >"$work/stdout" 2>"$work/stderr"
}
# The check, with the draft as $work/draft holds it, unless FAKE_RELEASES is set.
run() {
  rm -rf "$work/log" "$work/folder"
  mkdir "$work/log"
  assets
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RELEASES=${FAKE_RELEASES:-$(releases)} FAKE_ASSETS_DIR=$work/assets FAKE_RELEASE_KEY=$key FAKE_REPOSITORY=$repository \
    FAKE_RUN=${FAKE_RUN:-$(run_json success)} FAKE_JOBS=${FAKE_JOBS:-$(jobs_json success)} \
    bash "$work/repo/infra/release/check-draft.sh" check o/r "$tag" 4242 "$work/saved" "$work/folder" \
    >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case>
  run || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
  grep -qF "Every check passed. Publish the draft now, with nothing else first: gh release edit $tag -R o/r --draft=false" \
    "$work/stdout" || fail "Passed without saying how to publish: $1"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  if grep -qF "Every check passed" "$work/stdout"; then fail "Said every check passed: $2"; fi
}
token_kept() { # <the case>
  if grep -qF "$token" "$work/log/calls" "$work/log/gh"; then fail "The token was an argument: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
}

# The save: the browser releases, a line each, sorted; none for none.
save || fail "The save was refused: $(<"$work/stderr")"
printf '2026-11-30T00:00:00Z\t%s\t500 2026-11-30T00:00:00Z\n' "$earlier" | cmp -s - "$work/saved" ||
  fail "The save did not write the published browser release alone, with its list's id and last change"
save none || fail "The save of no release was refused"
[[ ! -s $work/saved ]] || fail "The save of no release wrote a line"
draft_files
if FAKE_RELEASES=$(releases) save; then fail "The save went on while a browser tag's draft waits"; fi
grep -qF "$tag has a draft release not yet published or removed" "$work/stderr" || fail "The save's refusal of a draft is not said"
[[ ! -e $work/saved ]] || fail "The save refused a draft and wrote its file all the same"
: >"$work/other" && if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/check-draft.sh" save o/r "$work/other" 2>"$work/stderr"; then
  fail "The save wrote over a file"
fi

# A draft whose list is signed, written on the newest published release,
# and names each of its files, passes; every attestation is asked for with
# the workflow, the tag and the run's commit.
draft_files
save
signed_list "$tag" "$earlier"
passes "a draft that holds what the run made"
token_kept "a draft that passed"
tr '\n' ' ' <"$work/log/gh" |
  grep -qF -- "$archive -R o/r --signer-workflow o/r/.github/workflows/release.yml --source-ref refs/tags/$tag --source-digest $commit" ||
  fail "The attestation was not asked for with the workflow, the tag and the run's commit"
[[ $(wc -l <"$work/log/tag-reads") -eq 2 ]] || fail "The tag was not read at the start and at the end"
[[ $(grep -c 'releases?per_page=100&page=1$' "$work/log/calls") -eq 4 ]] ||
  fail "The releases were not read at the start, for the draft, and twice at the end"
[[ -f $work/folder/release-list.json && -f $work/folder/$archive ]] || fail "The draft's files were not left in the folder"
# The first release: none published before it, and a list of its build alone.
save none
signed_list "$tag" ""
FAKE_RELEASES=$(releases none) passes "the first release"
signed_list "$tag" "$earlier"
FAKE_RELEASES=$(releases none) refused "It holds builds before its newest" "a first release whose list holds an earlier build"

# 1: the releases as saved, and this tag's draft beside them.
save
signed_list "$tag" "$earlier"
FAKE_RELEASES=$(releases none) refused "are not those of $work/saved with this draft" "the earlier release removed since the save"
FAKE_RELEASES=$(releases "" none) refused "$tag has no draft among the browser releases at the start" "no draft"
[[ ! -e $work/folder ]] || fail "A folder was made for a draft that failed its first check"
save none
FAKE_RELEASES=$(releases) refused "are not those of $work/saved with this draft" "a release published since the save"

# 2: the run, every job passed, and the tag on its commit.
save
FAKE_RUN=$(run_json failure) refused "is not a completed, passed run" "a failed run"
FAKE_RUN=$(run_json success browser-150.0.7800.12-2) refused "is not a completed, passed run" "a run of another tag"
FAKE_RUN=$(run_json success "$tag" .github/workflows/ci.yml) refused "is not a completed, passed run" "a run of another workflow"
FAKE_RUN=$(run_json success "$tag" "" workflow_dispatch) refused "is not a completed, passed run" "a run not of a tag's push"
FAKE_JOBS=$(jobs_json skipped) refused "a run whose attestation was skipped or failed is not published" "a skipped attestation"
FAKE_JOBS=$(jobs_json success failure) refused "not every job of the run 4242 passed" "a failed job"
FAKE_JOBS='{"total_count": 1, "jobs": [{"name": "the release'"'"'s files, uploaded to a draft release", "conclusion": "success"}]}' \
  refused "\"an attestation of each archive\" among them" "a run with no attestation job"
FAKE_TAG_SHAS=$moved refused "$tag names $moved, not $commit, the commit the run 4242 ran on" "a tag moved after the run"

# 3: the draft's files.
printf 'more' >"$work/draft/notes.sh"
refused "the draft holds notes.sh, which a release run does not upload" "a file a release run does not upload"
rm "$work/draft/notes.sh"
rm "$work/draft/release-list.json"
refused "the draft holds no release-list.json" "a draft without the signed list"
FAKE_RELEASES=$(releases | sed 's/"draft":true/"draft":false/') refused "$tag has no draft" "a release of the tag already published"

# 4: SHA256SUMS.
signed_list "$tag" "$earlier"
printf 'another archive' >"$work/draft/$archive"
refused "an archive does not match SHA256SUMS" "an archive SHA256SUMS does not match"
draft_files
printf 'x' >"$work/draft/xrio-browser-150.0.7800.12-linux-arm64.tar.xz"
signed_list "$tag" "$earlier"
refused "SHA256SUMS does not name each archive of the draft and no other file" "an archive SHA256SUMS does not name"
draft_files
signed_list "$tag" "$earlier"

# 5: each archive's attestation.
FAKE_ATTEST_FAILS=$archive refused "$archive has no attestation of .github/workflows/release.yml for $tag at $commit" \
  "an archive without its attestation"

# 6: the signed list, as an Engine reads it. A retry's draft holding the
# list of a discarded draft of another tag, of the same files, is refused
# by its URLs, whatever its SHA-256s.
signed_list "$tag" "$earlier" unsigned
refused "its signature is refused: it is not signed" "an unsigned list"
signed_list "$tag" "$earlier" other
refused "it is signed by no key this release of xrio trusts" "a list signed by another key"
signed_list browser-150.0.7800.12-1 "$earlier"
refused "names a file that is not one of this release's: https://github.com/o/r/releases/download/browser-150.0.7800.12-1/" \
  "the list of a discarded draft, under its tag"
signed_list "$tag" browser-150.0.7800.10
refused "is not the build of https://github.com/o/r/releases/download/$earlier/" "a list written on another release"
signed_list "$tag" "$earlier" signed 'list.builds[0].downloads["linux-x64"].sha256 = "e".repeat(64)'
refused "gives $archive a SHA-256 or length other than the file's" "a list naming another SHA-256"

# 7: read again at the end.
signed_list "$tag" "$earlier"
published_later=$(node -e '
  const releases = JSON.parse(process.argv[1])
  releases.push({ tag_name: "browser-150.0.7800.9", draft: false, published_at: "2026-12-04T00:00:00Z", assets: [] })
  console.log(JSON.stringify(releases))
' "$(releases)")
FAKE_RELEASES_LATER=$published_later refused "the browser releases at the end are not those of" "a release published during the check"
FAKE_RELEASES_LATER=$(releases "" "" release-list.json "$(printf 'f%.0s' {1..64})") \
  refused "the draft's files at the end, by the SHA-256 GitHub keeps for each, are not the files checked" \
  "the signed list replaced during the check"
FAKE_RELEASES_LATER=$(releases "" "" "$archive" none) refused "are not the files checked" "a file GitHub keeps no SHA-256 for"
FAKE_TAG_SHAS="$commit $moved" refused "$tag names $moved at the end, not $commit" "a tag moved during the check"
token_kept "a tag moved during the check"

# Arguments: a folder that exists, a run that is no id, no token.
rm -rf "$work/folder"
mkdir "$work/folder"
if PATH=$work/bin:$PATH GITHUB_TOKEN=$token bash "$here/check-draft.sh" check o/r "$tag" 4242 "$work/saved" "$work/folder" 2>"$work/stderr"; then
  fail "A folder that exists was used"
fi
grep -qF "exists already: name a new folder" "$work/stderr" || fail "A folder that exists was refused without saying so"
if GITHUB_TOKEN=$token bash "$here/check-draft.sh" check o/r "$tag" 42x "$work/saved" "$work/new" 2>"$work/stderr"; then
  fail "A run that is no id was used"
fi
grep -qF "42x is not a workflow run's id" "$work/stderr" || fail "A run that is no id was refused without saying so"
if GITHUB_TOKEN='' bash "$here/check-draft.sh" save o/r "$work/new" 2>"$work/stderr"; then fail "No token was used"; fi
grep -qF "GITHUB_TOKEN is not set" "$work/stderr" || fail "No token was refused without saying so"

echo "check-draft.sh: every case passed"
