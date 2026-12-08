#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-published-list.sh against fixtures/curl.sh, a stand-in for
# curl that answers as GitHub's REST API does and records each call. Nothing
# reaches the network. The script runs from a copy of this repository's
# layout whose published list check is this repository's, trusting a key
# made by this test, since no test holds a private half of the keys a
# release trusts.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
repository=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
tag=browser-150.0.7800.12
commit=cccccccccccccccccccccccccccccccccccccccc
moved=dddddddddddddddddddddddddddddddddddddddd
at=1111111111111111111111111111111111111111

fail() {
  echo "$*" >&2
  exit 1
}

# The repository's layout, as check-published-list.sh finds the list's check from its own folder.
mkdir -p "$work/repo/infra/release" "$work/repo/packages/engine/scripts" "$work/bin" "$work/assets"
ln -s "$here/check-published-list.sh" "$here/github-api.sh" "$here/nightly-date.sh" "$work/repo/infra/release/"
# The published list's check, as the script runs it from there: the same
# check, by this repository's code, trusting the test's key alone,
# FAKE_RELEASE_KEY, in place of the keys a release trusts.
cat >"$work/repo/packages/engine/scripts/check-published-list.ts" <<'EOF'
// SPDX-License-Identifier: AGPL-3.0-only
import { pathToFileURL } from "node:url"
const at = (path) => pathToFileURL(`${process.env.FAKE_REPOSITORY}/packages/engine/${path}`).href
const { main } = await import(at("scripts/PublishedListCheck.ts"))
const { trustedKey } = await import(at("src/ReleaseKeys.ts"))
const key = trustedKey(process.env.FAKE_RELEASE_KEY ?? "")
if (key._tag !== "Success") throw new Error(`FAKE_RELEASE_KEY: ${key.failure}`)
main([key.success])
EOF
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"

# A key pair of the test's: the public half's 32 bytes in base64, and the private half.
key=$(node -e '
  const { generateKeyPairSync } = require("node:crypto")
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  require("node:fs").writeFileSync(process.argv[1], privateKey.export({ format: "pem", type: "pkcs8" }))
  console.log(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"))
' "$work/key.pem")

# A list of one build, <version>, issued at <issued>, its download in the
# folder of the release of <tag>, browser-<version> by default, signed as it
# is served into <out>, optionally keeping the builds of <earlier>, by the test's key or, with <signing> "other", by a
# key the check does not trust; its text, as the writer wrote it, into
# <out>.text.
list() { # <out> <version> <issued> [<signing>] [<tag>] [<earlier>]
  node -e '
    const { createHash, createPrivateKey, generateKeyPairSync, sign } = require("node:crypto")
    const fs = require("node:fs")
    const [out, version, issued, signing, tag, keyFile, earlier] = process.argv.slice(1)
    const download = {
      url: "https://github.com/o/r/releases/download/" + (tag || "browser-" + version) + "/xrio-browser-" + version + "-linux-x64.tar.xz",
      sha256: "a".repeat(64), size: 1, executable: "chrome", build: "fedcba9876543210", personaSchema: 1
    }
    const kept = earlier === "" ? [] : JSON.parse(JSON.parse(fs.readFileSync(earlier, "utf8")).list).builds
    const text = JSON.stringify({
      issuedAt: Number(issued),
      builds: [{ version, security: false, downloads: { "linux-x64": download } }, ...kept]
    })
    const privateKey = signing === "other" ? generateKeyPairSync("ed25519").privateKey : createPrivateKey(fs.readFileSync(keyFile))
    const publicKey = require("node:crypto").createPublicKey(privateKey).export({ format: "jwk" }).x
    const id = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16)
    const signature = sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64")
    fs.writeFileSync(out, JSON.stringify({ list: text, signatures: [{ key: id, signature }] }) + "\n")
    fs.writeFileSync(out + ".text", text)
  ' "$1" "$2" "$3" "${4:-}" "${5:-}" "$work/key.pem" "${6:-}"
}
sha256_of() { # <file>
  local sum
  sum=$(sha256sum "$1")
  echo "${sum%% *}"
}

archive=xrio-browser-150.0.7800.12-linux-x64.tar.xz
# The release <id> as GitHub gives it once published, at 09:00 by default:
# of the tag, holding its archive as the list gives it, and the list and its
# text as asset 3 and asset 2, each with the digest of the file of its id in
# $work/assets unless given, each uploaded by the workflow's token at 08:30,
# and any other asset given as JSON; each field given after as <name>=<JSON>
# replaces its own, or with <name>= alone is left out.
release() { # [<list's digest>] [<asset as JSON>] [<name>=<JSON>...]
  node -e '
    const [tag, archive, listDigest, textDigest, other, ...fields] = process.argv.slice(1)
    const uploaded = { uploader: { login: "github-actions[bot]" }, created_at: "2026-12-05T08:30:00Z" }
    const assets = [
      { name: "SHA256SUMS", id: 1, digest: "sha256:" + "1".repeat(64), size: 70, ...uploaded },
      { name: archive, id: 4, digest: "sha256:" + "a".repeat(64), size: 1, ...uploaded },
      { name: "release-list.unsigned.json", id: 2, digest: textDigest, size: 400, ...uploaded },
      { name: "release-list.json", id: 3, digest: listDigest, size: 500, ...uploaded },
      ...(other ? [{ ...uploaded, ...JSON.parse(other) }] : [])
    ]
    const release = { id: 7, tag_name: tag, draft: false, published_at: "2026-12-05T09:00:00Z", assets }
    for (const field of fields) {
      const [name, value] = [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]
      if (value === "") delete release[name]
      else release[name] = JSON.parse(value)
    }
    console.log(JSON.stringify(release))
  ' "${TAG:-$tag}" "$archive" "${1-sha256:$(sha256_of "$work/assets/3")}" "sha256:$(sha256_of "$work/assets/2")" \
    "${2:-}" "${@:3}"
}
# The release workflow's runs on the push of the tag, each as
# <commit>[/<conclusion>[/<start>-<end>]], passed by default, from 08:00 to
# 09:00 UTC by default; with TOTAL set, GitHub counts that many.
runs() { # <run>...
  node -e '
    const tag = process.argv[1]
    const runs = process.argv.slice(2).map((run) => {
      const [sha, conclusion = "success", window = "08:00:00-09:00:00"] = run.split("/")
      const [start, end] = window.split("-")
      return {
        path: ".github/workflows/release.yml", event: "push", head_branch: tag, head_sha: sha, conclusion,
        run_started_at: "2026-12-05T" + start + "Z", updated_at: "2026-12-05T" + end + "Z"
      }
    })
    console.log(JSON.stringify({ total_count: Number(process.env.TOTAL ?? runs.length), workflow_runs: runs }))
  ' "${TAG:-$tag}" "$@"
}
refs_at() { # <commit>
  printf '[{"ref": "refs/heads/release-list", "object": {"type": "commit", "sha": "%s"}}]' "$1"
}
# The SHA-256 of the files' records of the release <release> as JSON, as the check prints it.
digest_of() { # <release>
  # shellcheck disable=SC2016 # the inner shell's own expansions
  bash -c 'source "$1" && assets_digest' _ "$here/github-api.sh" <<<"$1"
}
# The release's files: its list of <version>, issued at <issued>, in the folder of <tag>'s release, and its text.
release_files() { # [<version>] [<issued>] [<signing>] [<tag>] [<earlier>]
  list "$work/assets/3" "${1:-150.0.7800.12}" "${2:-1764900000000}" "${3:-}" "${4:-}" "${5:-}"
  mv "$work/assets/3.text" "$work/assets/2"
}
release_files
# The list the branch serves before this release's.
list "$work/branch.json" 150.0.7800.11 1764000000000

# The script on the publishing of the release 7 of the tag, or RELEASE_ID
# of TAG, from a checkout of the commit of the run that made its files, or
# CHECKOUT; with FAKE_RELEASE as the release read by its id, and, unless
# FAKE_RELEASES gives others, as the one release listed.
run() {
  rm -rf "$work/log" "$work/out"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSETS_DIR=$work/assets FAKE_BRANCH_LIST=$work/branch.json \
    FAKE_RELEASES=${FAKE_RELEASES:-[${FAKE_RELEASE:-}]} FAKE_RUNS=${FAKE_RUNS:-$(runs "$commit")} \
    FAKE_REPOSITORY=$repository FAKE_RELEASE_KEY=$key GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$work/repo/infra/release/check-published-list.sh" o/r "${RELEASE_ID:-7}" "${TAG:-$tag}" \
    "${CHECKOUT:-$commit}" "$work/out" >"$work/stdout" 2>"$work/stderr"
}

passes_with_token() {
  passes "$@"
  token_kept "$1"
  authorization_read "$1"
}
refused_with_token() {
  refused "$@"
  token_kept "$2"
  authorization_read "$2"
}

# The first release, with no branch: its seven lines printed, the files downloaded.
FAKE_RELEASE=$(release) passes_with_token "the first release, with no branch"
expected=(write "$(sha256_of "$work/assets/3")" none 7 "$tag" "$commit" "$(digest_of "$(release)")")
[[ $(<"$work/stdout") == "$(printf '%s\n' "${expected[@]}")" ]] ||
  fail "It did not print write, the list's SHA-256, none, the release, its tag, its commit and its files' SHA-256: $(<"$work/stdout")"
cmp -s "$work/out/release-list.json" "$work/assets/3" || fail "The release's list was not downloaded"
cmp -s "$work/out/release-list.unsigned.json" "$work/assets/2" || fail "The list's text was not downloaded"
[[ ! -e $work/out/branch-list.json ]] || fail "A branch's list was downloaded with no branch"
grep -qF "passed: signed by" "$work/stderr" || fail "The list's check did not say what passed"
grep -qx "https://api.example/repos/o/r/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" \
  "$work/log/calls" || fail "The release workflow's runs on the tag's push were not read"
grep -qx 'https://api.example/repos/o/r/releases/7' "$work/log/calls" || fail "The release was not read again by its id"

# A later release, on the list the branch serves.
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused_with_token \
  "leaves out or changes a build already served by the release-list branch" "a later release that omits the served build"
release_files "" "" "" "" "$work/branch.json"
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes_with_token "a later release"
[[ $(sed -n 3p "$work/stdout") == "$at" ]] || fail "It did not print the commit the branch was read at"
cmp -s "$work/out/branch-list.json" "$work/branch.json" || fail "The branch's list was not downloaded"
grep -qx "https://api.example/repos/o/r/contents/release-list.json?ref=$at" "$work/log/calls" ||
  fail "The branch's list was not read at the commit the branch was read at"
grep -qx "Accept: application/vnd.github.raw+json" "$work/log/calls" || fail "The branch's list was not read as its bytes"
FAKE_TAG_ANNOTATED=1 FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes_with_token "an annotated tag"
# The branch's own list, as when the release is published again.
cp "$work/assets/3" "$work/branch.json"
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes_with_token "the list the branch serves"
list "$work/branch.json" 150.0.7800.11 1764000000000

# The release whose publishing started the run, where it is the newest published browser release.
older=$(TAG=browser-150.0.7800.11 release "" "" id=6 'published_at="2026-12-04T09:00:00Z"')
draft=$(TAG=browser-150.0.7800.13 release "" "" id=8 draft=true published_at=null)
other=$(TAG=v0.1.0 release "" "" id=9 'published_at="2026-12-05T10:00:00Z"' 'assets=[]')
FAKE_RELEASES="[$older, $(release), $draft, $other]" FAKE_RELEASE=$(release) passes_with_token \
  "the newest of several published, beside a draft and a release of no browser tag"
[[ $(sed -n 4,5p "$work/stdout") == "7"$'\n'"$tag" ]] || fail "Another release than the one published was checked"
# An older release's run, beside a newer release signed by a key the older one's commit does not trust:
# it checks nothing of the newer one, writes nothing and fails nothing. Each
# release is made before a command that sets TAG, which its expansion would read.
release_files 150.0.7800.12 1764900000000 other
newest=$(release)
newer_says="$tag is the newest published browser release, not browser-150.0.7800.11: its own run writes the release-list branch, and this run writes nothing"
RELEASE_ID=6 TAG=browser-150.0.7800.11 FAKE_RELEASES="[$older, $newest, $draft]" FAKE_RELEASE=$older passes_with_token \
  "an older release's run, beside a newer one signed by a key it does not trust"
release_files
[[ $(<"$work/stdout") == newer ]] || fail "An older release's run did not print newer alone: $(<"$work/stdout")"
grep -qF "$newer_says" "$work/stderr" || fail "An older release's run did not say the newer release's run writes the branch"
[[ ! -e $work/out && ! -e $work/log/downloaded ]] || fail "An older release's run downloaded a file"
if grep -q 'releases/[0-9]\|actions/workflows' "$work/log/calls"; then fail "An older release's run read more than the releases"; fi
# Two published at the same moment: the one of the greater id is the newest.
same_time=$(TAG=browser-150.0.7800.11 release "" "" id=6)
RELEASE_ID=6 TAG=browser-150.0.7800.11 FAKE_RELEASES="[$same_time, $newest]" FAKE_RELEASE=$same_time passes_with_token \
  "the run of the lesser id of two published at the same moment"
[[ $(<"$work/stdout") == newer ]] || fail "Of two published at the same moment, the lesser id's run was checked"
# An invalid tag still counts when it names a browser release.
for other_tag in browser-150.0.7800.12-x browser-150.0.7800 browser-150.0.7800.12.1; do
  later=$(TAG=$other_tag release "" "" id=8 'published_at="2026-12-05T10:00:00Z"')
  FAKE_RELEASES="[$(release), $later]" FAKE_RELEASE=$(release) refused_with_token \
    "$other_tag is not a valid browser release tag" "a newer release retagged to $other_tag"
  [[ ! -e $work/out ]] || fail "A folder was made though the check refuses the retagged release"
done
# The release not among the published ones.
for listed in "[$draft]" "[$older]" "[$(release "" "" draft=true)]" "[$(release "" "" id=8)]" \
  "[$(release "" "" 'tag_name="browser-150.0.7800.12-2"')]"; do
  FAKE_RELEASES=$listed FAKE_RELEASE=$(release) refused_with_token "the release 7 is not a published release of $tag among the releases of o/r" \
    "a release not listed as published: $listed"
  [[ ! -e $work/out ]] || fail "A folder was made for a release not listed as published: $listed"
done
FAKE_PAGES_FAIL=1 FAKE_RELEASE=$(release) refused_with_token "the releases of o/r cannot be read" "a failed listing"

# The release read again by its id: still published, of the tag.
for case in 'draft=true' 'published_at=null' 'id=8' 'tag_name="browser-150.0.7800.12-2"' 'tag_name=null'; do
  FAKE_RELEASES="[$(release)]" FAKE_RELEASE=$(release "sha256:$(sha256_of "$work/assets/3")" "" "$case") refused_with_token \
    "the release 7 is a draft, is not published, or is no longer of $tag" "a release read again with $case"
  [[ ! -e $work/out/release-list.json ]] || fail "A list was downloaded for a release with $case"
done
FAKE_RELEASES="[$(release)]" refused_with_token "the release 7 cannot be read" "a release removed"

# The run that made its files, and the tag since.
none_made="no passed run of the release workflow on the push of $tag uploaded every file of its release"
FAKE_RUNS=$(runs) FAKE_RELEASE=$(release) refused_with_token "$none_made" "no run passed"
FAKE_RUNS=$(runs "$commit/failure") FAKE_RELEASE=$(release) refused_with_token "$none_made" "a run that failed alone"
# A passed run, then the draft removed and the tag pushed again: the release a failed run made.
FAKE_RUNS=$(runs "$commit/success/07:00:00-07:20:00" "$commit/failure") FAKE_RELEASE=$(release) refused_with_token "$none_made" \
  "a release whose files a failed run uploaded, after an earlier run passed"
FAKE_RUNS=$(runs "$commit/success/08:40:00-09:00:00") FAKE_RELEASE=$(release) refused_with_token "$none_made" \
  "a file uploaded before the passed run started"
FAKE_RELEASE=$(release "sha256:$(sha256_of "$work/assets/3")" '{"name": "notes.txt", "id": 5, "uploader": {"login": "a-person"}}') refused_with_token "$none_made" \
  "a file a person uploaded"
FAKE_RELEASE=$(release "" "" 'assets=[]') refused_with_token "$none_made" "a release with no file"
# One copy of the release: a file replaced after the listing is judged by the read by id, which write is given.
FAKE_RELEASES="[$(release)]" FAKE_RELEASE=$(release "" "" "assets=$(release | node -e '
  const release = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
  console.log(JSON.stringify(release.assets.map((asset) =>
    asset.name.endsWith(".tar.xz") ? { ...asset, id: 5, uploader: { login: "a-person" }, created_at: "2026-12-05T09:30:00Z" } : asset
  )))
')") refused_with_token "$none_made" "an archive replaced by a person between the listing and the read by id"
FAKE_RUNS=$(runs "$moved" "$commit") FAKE_RELEASE=$(release) refused_with_token \
  "passed runs on the push of $tag at more than one commit uploaded its files" "runs on two commits"
FAKE_RUNS=$(TOTAL=101 runs "$commit") FAKE_RELEASE=$(release) refused_with_token "runs on the push of $tag cannot be read whole" \
  "more runs than one page holds"
FAKE_RUNS=$(runs "$commit/failure/07:00:00-07:20:00" "$commit") FAKE_RELEASE=$(release) passes_with_token \
  "a run that failed before the one that passed"
FAKE_RUNS=$(runs "$moved") FAKE_RELEASE=$(release) refused_with_token "$tag names $commit, not $moved" \
  "the tag moved since the run that made the files"
FAKE_TAG_SHAS=$moved FAKE_RELEASE=$(release) refused_with_token "$tag names $moved, not $commit" \
  "a tag moved after the release was published"
CHECKOUT=$moved FAKE_RELEASE=$(release) refused_with_token \
  "this run checked out $moved, not $commit, the commit of the run that made the release's files" \
  "a checkout of another commit than the run's"
# A rebuild of a version, browser-<version>-2: its list names its own release's files, not the first build's.
release_files 150.0.7800.12 1764900000000 "" browser-150.0.7800.12-2
TAG=browser-150.0.7800.12-2 FAKE_RUNS=$(TAG=browser-150.0.7800.12-2 runs "$commit") \
  FAKE_RELEASE=$(TAG=browser-150.0.7800.12-2 release) passes_with_token "a later build of a version, whose list is of the version"
release_files
TAG=browser-150.0.7800.12-2 FAKE_RUNS=$(TAG=browser-150.0.7800.12-2 runs "$commit") \
  FAKE_RELEASE=$(TAG=browser-150.0.7800.12-2 release) refused_with_token \
  "gives its download for linux-x64 at https://github.com/o/r/releases/download/browser-150.0.7800.12/$archive, not a file of https://github.com/o/r/releases/download/browser-150.0.7800.12-2/" \
  "the first build's list carried over to the release of its rebuild"

# Its files: the two lists, one each, as GitHub keeps them; the archive the list names, as it names it.
FAKE_RELEASE=$(release "sha256:$(printf '3%.0s' {1..64})") refused_with_token \
  "release-list.json of the release, as downloaded, is not the file GitHub keeps" "a list downloaded as other bytes"
FAKE_RELEASE=$(release "") refused_with_token "holds no one release-list.json of the SHA-256 GitHub keeps for it" "a list with no SHA-256"
FAKE_RELEASE=$(release "" '{"name": "release-list.json", "id": 6, "digest": "sha256:'"$(sha256_of "$work/assets/3")"'"}') \
  refused_with_token "holds no one release-list.json" "two lists"
FAKE_ASSET_FAILS=1 FAKE_RELEASE=$(release) refused_with_token "release-list.json of the release cannot be downloaded" "a failed download"
held_once="as $archive, of SHA-256 $(printf 'a%.0s' {1..64}) and 1 bytes, which the release does not hold once"
FAKE_RELEASE=$(release "" "" "assets=$(release | node -e '
  const release = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
  console.log(JSON.stringify(release.assets.filter((asset) => !asset.name.endsWith(".tar.xz"))))
')") refused_with_token "$held_once" "an archive removed since the release was checked"
FAKE_RELEASE=$(release "sha256:$(sha256_of "$work/assets/3")" '{"name": "'"$archive"'", "id": 6, "digest": "sha256:'"$(printf 'd%.0s' {1..64})"'", "size": 1}') \
  refused_with_token "$held_once" "a second archive of the same name"

# The list: as an Engine reads it, of the tag's version, its text the writer's, on the branch's.
release_files 150.0.7800.12 1764900000000 other
FAKE_RELEASE=$(release) refused_with_token "it is signed by no key this release of xrio trusts" "a list signed by another key"
release_files 150.0.7800.13
FAKE_RELEASE=$(release) refused_with_token "gives 150.0.7800.13 as its newest build, not 150.0.7800.12" "a list of another version"
release_files
printf '%s\n' "$(<"$work/assets/2")" >"$work/assets/2"
FAKE_RELEASE=$(release) refused_with_token "does not sign, byte for byte, the text the list's writer wrote in its run" \
  "a text that is not the one signed"
release_files 150.0.7800.12 1763000000000
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused_with_token \
  "An Engine that kept the list the branch serves now refuses it: it was issued at 2025-11-13" \
  "a list issued before the branch's"
release_files
list "$work/branch.json" 150.0.7800.11 1764000000000 other
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused_with_token \
  "a person sets the branch by hand or removes it, and runs the workflow again" "a branch's list signed by another key"
list "$work/branch.json" 150.0.7800.11 1764000000000
FAKE_REFS_FAIL=1 FAKE_RELEASE=$(release) refused_with_token "the release-list branch cannot be read" "a failed read of the branch"

# Arguments refused before anything is read.
TOKEN='' refused_args "$here/check-published-list.sh" "GITHUB_TOKEN is not set" "no token" o/r 7 "$tag" "$commit" "$work/new"
refused_args "$here/check-published-list.sh" "usage:" "four arguments" o/r 7 "$tag" "$work/new"
refused_args "$here/check-published-list.sh" "is not <owner>/<name>" "a repository with no owner" o 7 "$tag" "$commit" "$work/new"
refused_args "$here/check-published-list.sh" "is not a release's id" "a release named by its tag" o/r "$tag" "$tag" "$commit" "$work/new"
for other_tag in browser-150.0.7800.12-x browser-150.0.7800 v0.1.0; do
  refused_args "$here/check-published-list.sh" "$other_tag is not of a tag the release workflow starts on" "the tag $other_tag" o/r 7 "$other_tag" "$commit" "$work/new"
done
refused_args "$here/check-published-list.sh" "is not a commit's full SHA-1" "a short commit" o/r 7 "$tag" cccc "$work/new"
mkdir "$work/there"
refused_args "$here/check-published-list.sh" "exists already: name a new folder" "a folder that exists" o/r 7 "$tag" "$commit" "$work/there"

echo "check-published-list.sh: every case passed"
