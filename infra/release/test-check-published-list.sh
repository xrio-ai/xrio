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
ln -s "$here/check-published-list.sh" "$here/github-api.sh" "$work/repo/infra/release/"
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
# is served into <out>, by the test's key or, with <signing> "other", by a
# key the check does not trust; its text, as the writer wrote it, into
# <out>.text.
list() { # <out> <version> <issued> [<signing>] [<tag>]
  node -e '
    const { createHash, createPrivateKey, generateKeyPairSync, sign } = require("node:crypto")
    const fs = require("node:fs")
    const [out, version, issued, signing, tag, keyFile] = process.argv.slice(1)
    const download = {
      url: "https://github.com/o/r/releases/download/" + (tag || "browser-" + version) + "/xrio-browser-" + version + "-linux-x64.tar.xz",
      sha256: "a".repeat(64), size: 1, executable: "chrome", build: "fedcba9876543210", personaSchema: 1
    }
    const text = JSON.stringify({
      issuedAt: Number(issued),
      builds: [{ version, security: false, downloads: { "linux-x64": download } }]
    })
    const privateKey = signing === "other" ? generateKeyPairSync("ed25519").privateKey : createPrivateKey(fs.readFileSync(keyFile))
    const publicKey = require("node:crypto").createPublicKey(privateKey).export({ format: "jwk" }).x
    const id = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16)
    const signature = sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64")
    fs.writeFileSync(out, JSON.stringify({ list: text, signatures: [{ key: id, signature }] }) + "\n")
    fs.writeFileSync(out + ".text", text)
  ' "$1" "$2" "$3" "${4:-}" "${5:-}" "$work/key.pem"
}
sha256_of() { # <file>
  local sum
  sum=$(sha256sum "$1")
  echo "${sum%% *}"
}

# The release 7 as GitHub gives it once published: of the tag, holding the
# list and its text as asset 3 and asset 2, each with the digest of the
# file of its id in $work/assets unless given, and any other asset given as
# JSON; each field given after as <name>=<JSON> replaces its own, or with
# <name>= alone is left out.
release() { # [<list's digest>] [<asset as JSON>] [<name>=<JSON>...]
  node -e '
    const [tag, listDigest, textDigest, other, ...fields] = process.argv.slice(1)
    const assets = [
      { name: "SHA256SUMS", id: 1, digest: "sha256:" + "1".repeat(64) },
      { name: "release-list.unsigned.json", id: 2, digest: textDigest },
      { name: "release-list.json", id: 3, digest: listDigest },
      ...(other ? [JSON.parse(other)] : [])
    ]
    const release = { id: 7, tag_name: tag, draft: false, published_at: "2026-12-05T09:00:00Z", assets }
    for (const field of fields) {
      const [name, value] = [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]
      if (value === "") delete release[name]
      else release[name] = JSON.parse(value)
    }
    console.log(JSON.stringify(release))
  ' "${TAG:-$tag}" "${1-sha256:$(sha256_of "$work/assets/3")}" "sha256:$(sha256_of "$work/assets/2")" "${2:-}" "${@:3}"
}
# The release workflow's runs on the push of the tag, each as <commit> or
# <commit>:<conclusion>, passed by default; with total_count given, GitHub
# counts that many.
runs() { # <run>...
  node -e '
    const tag = process.argv[1]
    const runs = process.argv.slice(2).map((run) => {
      const [sha, conclusion = "success"] = run.split(":")
      return { path: ".github/workflows/release.yml", event: "push", head_branch: tag, head_sha: sha, conclusion }
    })
    console.log(JSON.stringify({ total_count: Number(process.env.TOTAL ?? runs.length), workflow_runs: runs }))
  ' "${TAG:-$tag}" "$@"
}
refs_at() { # <commit>
  printf '[{"ref": "refs/heads/release-list", "object": {"type": "commit", "sha": "%s"}}]' "$1"
}
# The release's files: its list of <version>, issued at <issued>, in the folder of <tag>'s release, and its text.
release_files() { # [<version>] [<issued>] [<signing>] [<tag>]
  list "$work/assets/3" "${1:-150.0.7800.12}" "${2:-1764900000000}" "${3:-}" "${4:-}"
  mv "$work/assets/3.text" "$work/assets/2"
}
release_files
# The list the branch serves before this release's.
list "$work/branch.json" 150.0.7800.11 1764000000000

run() {
  rm -rf "$work/log" "$work/out"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSETS_DIR=$work/assets FAKE_BRANCH_LIST=$work/branch.json \
    FAKE_RUNS=${FAKE_RUNS:-$(runs "$commit")} FAKE_REPOSITORY=$repository FAKE_RELEASE_KEY=$key \
    GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    bash "$work/repo/infra/release/check-published-list.sh" o/r 7 "${TAG:-$tag}" "$commit" "$work/out" \
    >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case>
  run || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
  token_kept "$1"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  token_kept "$2"
}
token_kept() { # <the case>
  if grep -qF "$token" "$work/log/calls"; then fail "The token was an argument of curl: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
  calls=$(grep -c '^--$' "$work/log/calls")
  [[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq $calls ]] ||
    fail "Not every call read the token's header from its standard input: $1"
}

# The first release, with no branch: the list's SHA-256 and "none" printed, the files downloaded.
FAKE_RELEASE=$(release) passes "the first release, with no branch"
[[ $(<"$work/stdout") == "$(sha256_of "$work/assets/3")"$'\n'none ]] ||
  fail "It did not print the list's SHA-256 and none: $(<"$work/stdout")"
cmp -s "$work/out/release-list.json" "$work/assets/3" || fail "The release's list was not downloaded"
cmp -s "$work/out/release-list.unsigned.json" "$work/assets/2" || fail "The list's text was not downloaded"
[[ ! -e $work/out/branch-list.json ]] || fail "A branch's list was downloaded with no branch"
grep -qF "passed: signed by" "$work/stderr" || fail "The list's check did not say what passed"
grep -qx "https://api.example/repos/o/r/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" \
  "$work/log/calls" || fail "The release workflow's runs on the tag's push were not read"

# A later release, on the list the branch serves.
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "a later release"
[[ $(sed -n 2p "$work/stdout") == "$at" ]] || fail "It did not print the commit the branch was read at"
cmp -s "$work/out/branch-list.json" "$work/branch.json" || fail "The branch's list was not downloaded"
grep -qx "https://api.example/repos/o/r/contents/release-list.json?ref=$at" "$work/log/calls" ||
  fail "The branch's list was not read at the commit the branch was read at"
grep -qx "Accept: application/vnd.github.raw+json" "$work/log/calls" || fail "The branch's list was not read as its bytes"
FAKE_TAG_ANNOTATED=1 FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "an annotated tag"
# The branch's own list, as when the release is published again.
cp "$work/assets/3" "$work/branch.json"
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "the list the branch serves"
list "$work/branch.json" 150.0.7800.11 1764000000000

# The release: published, of a browser tag, the one asked for.
for case in 'draft=true' 'published_at=null' 'id=8' 'tag_name="browser-150.0.7800.12-2"' 'tag_name=null'; do
  FAKE_RELEASE=$(release "sha256:$(sha256_of "$work/assets/3")" "" "$case") refused \
    "the release 7 is a draft, is not published, or is no longer of $tag" \
    "a release with $case"
  [[ ! -e $work/out ]] || fail "Something was downloaded for a release with $case"
done
refused "the release 7 cannot be read" "a release removed"

# The run that made its files, and the tag since.
none_passed="no run of the release workflow on the push of $tag passed: no run made this release's files"
FAKE_RUNS=$(runs) FAKE_RELEASE=$(release) refused "$none_passed" "no run passed"
FAKE_RUNS=$(runs "$commit:failure") FAKE_RELEASE=$(release) refused "$none_passed" "a run that failed alone"
moved_since="passed at another commit than $commit: the tag was moved since the run that made its files"
FAKE_RUNS=$(runs "$moved") FAKE_RELEASE=$(release) refused "$moved_since" \
  "a run on another commit, the tag moved before the release was published"
FAKE_RUNS=$(runs "$moved" "$commit") FAKE_RELEASE=$(release) refused "$moved_since" "runs on two commits"
FAKE_RUNS=$(TOTAL=101 runs "$commit") FAKE_RELEASE=$(release) refused "runs on the push of $tag cannot be read whole" \
  "more runs than one page holds"
FAKE_RUNS=$(runs "$commit:failure" "$commit") FAKE_RELEASE=$(release) passes "a run that failed beside the one that passed"
FAKE_TAG_SHAS=$moved FAKE_RELEASE=$(release) refused "$tag names $moved, not $commit" \
  "a tag moved after the release was published"
# A rebuild of a version, browser-<version>-2: its list names its own release's files, not the first build's.
release_files 150.0.7800.12 1764900000000 "" browser-150.0.7800.12-2
TAG=browser-150.0.7800.12-2 FAKE_RUNS=$(TAG=browser-150.0.7800.12-2 runs "$commit") \
  FAKE_RELEASE=$(TAG=browser-150.0.7800.12-2 release) passes "a later build of a version, whose list is of the version"
release_files
TAG=browser-150.0.7800.12-2 FAKE_RUNS=$(TAG=browser-150.0.7800.12-2 runs "$commit") \
  FAKE_RELEASE=$(TAG=browser-150.0.7800.12-2 release) refused \
  "https://github.com/o/r/releases/download/browser-150.0.7800.12/xrio-browser-150.0.7800.12-linux-x64.tar.xz, not a file of https://github.com/o/r/releases/download/browser-150.0.7800.12-2/" \
  "the first build's list carried over to the release of its rebuild"

# Its files: one each, as GitHub keeps them.
FAKE_RELEASE=$(release "sha256:$(printf '3%.0s' {1..64})") refused \
  "release-list.json of $tag, as downloaded, is not the file GitHub keeps" "a list downloaded as other bytes"
FAKE_RELEASE=$(release "") refused "holds no one release-list.json with the SHA-256 GitHub keeps for it" "a list with no SHA-256"
FAKE_RELEASE=$(release "" '{"name": "release-list.json", "id": 4, "digest": "sha256:'"$(sha256_of "$work/assets/3")"'"}') \
  refused "holds no one release-list.json" "two lists"
FAKE_RELEASE=$(release "" "" 'assets=[]') refused "holds no one release-list.json" "no list"
FAKE_ASSET_FAILS=1 FAKE_RELEASE=$(release) refused "release-list.json of $tag cannot be downloaded" "a failed download"

# The list: as an Engine reads it, of the tag's version, its text the writer's, on the branch's.
release_files 150.0.7800.12 1764900000000 other
FAKE_RELEASE=$(release) refused "it is signed by no key this release of xrio trusts" "a list signed by another key"
release_files 150.0.7800.13
FAKE_RELEASE=$(release) refused "gives 150.0.7800.13 as its newest build, not 150.0.7800.12" "a list of another version"
release_files
printf '%s\n' "$(<"$work/assets/2")" >"$work/assets/2"
FAKE_RELEASE=$(release) refused "does not sign, byte for byte, the text the list's writer wrote in its run" \
  "a text that is not the one signed"
release_files 150.0.7800.12 1763000000000
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "An Engine that kept the list the branch serves now refuses it: it was issued at 2025-11-13" \
  "a list issued before the branch's"
release_files
list "$work/branch.json" 150.0.7800.11 1764000000000 other
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "a person sets the branch by hand or removes it, and runs the workflow again" "a branch's list signed by another key"
list "$work/branch.json" 150.0.7800.11 1764000000000
FAKE_REFS_FAIL=1 FAKE_RELEASE=$(release) refused "the release-list branch cannot be read" "a failed read of the branch"

# Arguments refused before anything is read.
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/check-published-list.sh" "${@:3}" 2>"$work/stderr"; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r 7 "$tag" "$commit" "$work/new"
refused_args "usage:" "four arguments" o/r 7 "$commit" "$work/new"
refused_args "is not <owner>/<name>" "a repository with no owner" o 7 "$tag" "$commit" "$work/new"
refused_args "is not a release's id" "a release named by its tag" o/r "$tag" "$tag" "$commit" "$work/new"
for other in v0.1.0 browser-150.0.7800 browser-150.0.7800.12-x; do
  refused_args "$other is not a browser release's tag" "the tag $other" o/r 7 "$other" "$commit" "$work/new"
done
refused_args "is not a commit's full SHA-1" "a short commit" o/r 7 "$tag" cccc "$work/new"
mkdir "$work/there"
refused_args "exists already: name a new folder" "a folder that exists" o/r 7 "$tag" "$commit" "$work/there"

echo "check-published-list.sh: every case passed"
