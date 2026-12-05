#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks write-list-branch.sh against fixtures/curl.sh, a stand-in for curl
# that answers as GitHub's REST API does and records each call: its
# arguments, what it read from its standard input, and each write to the
# branch. Nothing reaches the network.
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
at=1111111111111111111111111111111111111111
other_commit=2222222222222222222222222222222222222222
reset=3333333333333333333333333333333333333333
# The tree and the commit the stand-in makes.
tree=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
written=ffffffffffffffffffffffffffffffffffffffff

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
# The release's list, as it is served; its signature is not read here.
list=$work/release-list.json
printf '{"list": "{\\"issuedAt\\":1,\\"builds\\":[]}", "signatures": []}\n' >"$list"
sha256=$(sha256sum "$list")
sha256=${sha256%% *}
other=$(printf 'another list\n' | sha256sum)
other=${other%% *}
printf 'another list\n' >"$work/other.json"
# Git's id of the list as a blob, as GitHub gives the branch's file.
list_blob=$(git hash-object "$list")

# The release 7 as GitHub gives it once published: of the tag, holding the
# list with the digest given, by default the list's, and any other asset
# given as JSON; each field given after as <name>=<JSON> replaces its own,
# or with <name>= alone is left out.
release() { # [<digest>] [<asset as JSON>] [<name>=<JSON>...]
  node -e '
    const [tag, digest, other, ...fields] = process.argv.slice(1)
    const assets = [
      { name: "release-list.unsigned.json", id: 2, digest: "sha256:" + "2".repeat(64) },
      { name: "release-list.json", id: 3, digest },
      ...(other ? [JSON.parse(other)] : [])
    ]
    const release = { id: 7, tag_name: tag, draft: false, published_at: "2026-12-05T09:00:00Z", assets }
    for (const field of fields) {
      const [name, value] = [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]
      if (value === "") delete release[name]
      else release[name] = JSON.parse(value)
    }
    console.log(JSON.stringify(release))
  ' "$tag" "${1-sha256:$sha256}" "${2:-}" "${@:3}"
}
# The refs GitHub lists for the branch at <commit>, beside one that starts as its name.
refs_at() { # <commit>
  printf '[{"ref": "refs/heads/release-list", "object": {"type": "commit", "sha": "%s"}}, {"ref": "refs/heads/release-list-old", "object": {"type": "commit", "sha": "%s"}}]' \
    "$1" "$other_commit"
}
# The SHA-256 of the files' records of the release <release> as JSON, as the check prints it.
digest_of() { # <release>
  # shellcheck disable=SC2016 # the inner shell's own expansions
  bash -c 'source "$1" && assets_digest' _ "$here/github-api.sh" <<<"$1"
}
# The script on the release FAKE_RELEASE, with the files' records ASSETS as
# checked, by default FAKE_RELEASE's own, and, unless FAKE_RELEASES gives
# others, FAKE_RELEASE as the one release listed.
run() { # [<branch>] [<sha256>] [<tag>]
  rm -rf "$work/log"
  mkdir "$work/log"
  local checked=${ASSETS:-$(digest_of "${FAKE_RELEASE:-{\}}")}
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSET=${FAKE_ASSET:-$list} GITHUB_TOKEN=$token \
    FAKE_RELEASES=${FAKE_RELEASES:-[${FAKE_RELEASE:-}]} GITHUB_API_URL=https://api.example \
    bash "$here/write-list-branch.sh" o/r 7 "${3:-$tag}" "$commit" "${2:-$sha256}" "$checked" "${1:-none}" \
    >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case> [<branch>] [<sha256>] [<tag>]
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
  token_kept "$1"
}
refused() { # <what the refusal says> <the case> [<branch>] [<sha256>] [<tag>]
  if run "${@:3}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  token_kept "$2"
}
# What was written to the branch, in turn, on one line.
writes() {
  if [[ -e $work/log/written ]]; then paste -sd ' ' "$work/log/written"; fi
}
nothing_written() { # <the case>
  [[ -z $(writes) ]] || fail "$(writes) written: $1"
}
token_kept() { # <the case>
  if grep -qF "$token" "$work/log/calls"; then fail "The token was an argument of curl: $1"; fi
  if grep -qF "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
  calls=$(grep -c '^--$' "$work/log/calls")
  [[ $(grep -c "^Authorization: Bearer $token\$" "$work/log/input") -eq $calls ]] ||
    fail "Not every call read the token's header from its standard input: $1"
}
# The address of the last call before the branch's move, the ref's creation
# or the GraphQL commit, which must be the read of the release by its id.
read_before_move() {
  awk '
    /^--$/ { if (n) urls[n] = last; n++; next }
    { last = $0 }
    END {
      urls[n] = last
      for (i = 2; i <= n; i++) if (urls[i] ~ /\/graphql$|\/git\/refs$/) { print urls[i - 1]; exit }
    }
  ' "$work/log/calls"
}
read_last() { # <the case>
  [[ $(read_before_move) == https://api.example/repos/o/r/releases/7 ]] ||
    fail "The release was not read by its id right before the branch moved, but $(read_before_move): $1"
}
# The field of the JSON written as <what>, as JSON.
written_field() { # <what> <field>
  node -e 'console.log(JSON.stringify(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]))' \
    "$work/log/$1.json" "$2"
}

# The first list: the branch made, its one file the list's bytes, on no parent.
FAKE_RELEASE=$(release) passes "the first list, with no branch"
[[ $(writes) == "blobs trees commits refs" ]] || fail "The first list was written as $(writes)"
node -e '
  const [request, list] = process.argv.slice(1).map((path) => require("node:fs").readFileSync(path))
  const { content, encoding } = JSON.parse(request)
  process.exit(encoding === "base64" && Buffer.from(content, "base64").equals(list) ? 0 : 1)
' "$work/log/blobs.json" "$list" || fail "The blob written is not the list's bytes"
[[ $(written_field trees tree) == '[{"path":"release-list.json","mode":"100644","type":"blob","sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]' ]] ||
  fail "The tree written does not hold release-list.json alone, as the blob written"
[[ $(written_field trees base_tree) == undefined ]] || fail "The tree was written on another tree"
[[ $(written_field commits tree) == "\"$tree\"" && $(written_field commits parents) == "[]" ]] ||
  fail "The first commit is not of the tree written, on no parent"
[[ $(written_field commits message) == "\"The release list of $tag\"" ]] || fail "The commit does not name the release"
[[ $(written_field refs ref) == '"refs/heads/release-list"' && $(written_field refs sha) == "\"$written\"" ]] ||
  fail "The branch was not made at the commit written"
grep -qF "The release-list branch serves the list of $tag, at $written" "$work/stdout" ||
  fail "The commit the branch is at was not printed"
grep -qx 'https://api.example/repos/o/r/releases/7' "$work/log/calls" || fail "The release was not read by its id"
read_last "the first list"

# A later list: a commit on the branch's that GitHub makes only where the branch is still there.
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "a later list" "$at"
[[ $(writes) == "graphql" ]] || fail "A later list was written as $(writes)"
node -e '
  const [request, list, branch, tag] = process.argv.slice(1)
  const fs = require("node:fs")
  const { query, variables } = JSON.parse(fs.readFileSync(request, "utf8"))
  const { input } = variables
  const [addition, ...more] = input.fileChanges.additions
  const ok = query.includes("createCommitOnBranch(input: \x24input)") && input.expectedHeadOid === branch
    && input.branch.repositoryNameWithOwner === "o/r" && input.branch.branchName === "release-list"
    && input.message.headline === "The release list of " + tag && more.length === 0
    && input.fileChanges.deletions === undefined && addition.path === "release-list.json"
    && Buffer.from(addition.contents, "base64").equals(fs.readFileSync(list))
  process.exit(ok ? 0 : 1)
' "$work/log/graphql.json" "$list" "$at" "$tag" ||
  fail "The commit asked for does not replace release-list.json with the list's bytes, expecting the branch at $at"
grep -qx 'https://api.example/graphql' "$work/log/calls" || fail "The commit was not asked of GitHub's GraphQL API"
grep -qF "The release-list branch serves the list of $tag, at $written" "$work/stdout" ||
  fail "The commit the branch is at was not printed"
read_last "a later list"
# An annotated tag, read in several requests, all before the release's last read.
FAKE_TAG_ANNOTATED=1 FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "an annotated tag" "$at"
read_last "an annotated tag"
FAKE_TAG_ANNOTATED=1 FAKE_RELEASE=$(release) passes "an annotated tag, for the first list"
read_last "an annotated tag, for the first list"

# A reset or a write between the read and the commit: GitHub refuses, and the branch stays where it was put.
FAKE_HEAD_NOW=$reset FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "the release-list branch cannot be moved from $at: it may have moved meanwhile" "a branch reset after the read" "$at"
nothing_written "a branch reset after the read"

# The release's files changed since the check, or the release withdrawn or changed during the write.
FAKE_RELEASE=$(release) ASSETS=$(digest_of "$(release "sha256:$sha256" '{"name": "SHA256SUMS", "id": 9}')") refused \
  "at the start: the files of $tag are not those checked: one was removed, added or replaced since" \
  "a file removed since the check"
nothing_written "a file removed since the check"
for later in gone "$(release "sha256:$sha256" "" draft=true)" \
  "$(release "sha256:$sha256" '{"name": "xrio-browser-150.0.7800.12-linux-x64.tar.xz", "id": 9}')"; do
  FAKE_RELEASE_LATER=$later FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused "right before the branch is moved" \
    "a release withdrawn or changed during the write of a later list: $later" "$at"
  nothing_written "a release withdrawn or changed during the write of a later list"
  FAKE_RELEASE_LATER=$later FAKE_RELEASE=$(release) refused "right before the branch is made" \
    "a release withdrawn or changed during the write of the first list: $later"
  [[ $(writes) == "blobs trees commits" ]] || fail "A release withdrawn during the first write went on to $(writes)"
done

# A newer release published: the newer release's own run writes the branch, and this one writes nothing and fails nothing.
newer=$(node -e '
  const release = JSON.parse(process.argv[1])
  console.log(JSON.stringify({ ...release, id: 8, tag_name: "browser-150.0.7800.13", published_at: "2026-12-05T10:00:00Z" }))
' "$(release)")
newer_says="browser-150.0.7800.13 is the newest published browser release, not $tag: its own run writes the release-list branch, and nothing was written"
FAKE_RELEASES="[$(release), $newer]" FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes \
  "a newer release published between the two jobs" "$at"
grep -qF "At the start, $newer_says" "$work/stdout" || fail "It did not say a newer release was published between the jobs"
nothing_written "a newer release published between the two jobs"
[[ ! -e $work/log/downloaded ]] || fail "A list was downloaded though a newer release was published"
FAKE_RELEASES_LATER="[$(release), $newer]" FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes \
  "a newer release published during the write of a later list" "$at"
grep -qF "Right before the branch is moved, $newer_says" "$work/stdout" ||
  fail "It did not say a newer release was published during the write"
nothing_written "a newer release published during the write of a later list"
FAKE_RELEASES_LATER="[$(release), $newer]" FAKE_RELEASE=$(release) passes "a newer release published during the first write"
grep -qF "Right before the branch is made, $newer_says" "$work/stdout" ||
  fail "It did not say a newer release was published during the first write"
[[ $(writes) == "blobs trees commits" ]] || fail "A newer release published during the first write let it go on to $(writes)"
# A newer release of another tag than the release workflow's two forms, whose own run refuses its tag, is no
# browser release: the release's run writes its list.
for other_tag in browser-150.0.7800.13-x browser-150.0.7800 browser-150.0.7800.13.1; do
  later=$(node -e '
    const release = JSON.parse(process.argv[1])
    console.log(JSON.stringify({ ...release, id: 8, tag_name: process.argv[2], published_at: "2026-12-05T10:00:00Z" }))
  ' "$(release)" "$other_tag")
  FAKE_RELEASES="[$(release), $later]" FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes \
    "a newer release of the tag $other_tag" "$at"
  [[ $(writes) == "graphql" ]] || fail "A newer release of the tag $other_tag stopped the write: $(writes)"
done
# The release no longer among the published ones, or the listing failed.
for listed in "[]" "[$(release "sha256:$sha256" "" draft=true)]" "[$(release "sha256:$sha256" "" id=8)]"; do
  FAKE_RELEASES=$listed FAKE_RELEASE=$(release) refused \
    "at the start: the release 7 is not a published release of $tag among the releases of o/r" \
    "a release not listed as published: $listed"
  nothing_written "a release not listed as published"
done
FAKE_RELEASES_LATER="[]" FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "right before the branch is moved: the release 7 is not a published release of $tag" \
  "a release withdrawn from the listing during the write" "$at"
nothing_written "a release withdrawn from the listing during the write"
FAKE_PAGES_FAIL=1 FAKE_RELEASE=$(release) refused "at the start: the releases of o/r cannot be read" "a failed listing"
FAKE_PAGES_FAIL=later FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "right before the branch is moved: the releases of o/r cannot be read" "a listing failed during the write" "$at"
nothing_written "a listing failed during the write"

# An answer with errors beside a commit, which GraphQL may give for part of a request, is no commit made.
FAKE_GRAPHQL_ANSWER='{"data": {"createCommitOnBranch": {"commit": {"oid": "'$written'"}}}, "errors": [{"message": "a"}]}' \
  FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused "the release-list branch cannot be moved from $at" \
  "an answer with errors" "$at"
FAKE_GIT_FAILS=graphql FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "the branch's commit cannot be made" "a failed request" "$at"

# The list the branch serves already, as when a release is published again: no commit.
FAKE_BRANCH_BLOB=$list_blob FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "the branch's own list" "$at"
nothing_written "the branch's own list"
grep -qF "serves the list of $tag already, at $at: nothing was written" "$work/stdout" ||
  fail "It did not say the branch serves the list already"

# A branch that holds another file than its list.
entry() { # <path> [<mode>]
  printf '{"path": "%s", "mode": "%s", "type": "blob", "sha": "%s"}' "$1" "${2:-100644}" "$list_blob"
}
for entries in "[$(entry release-list.json), $(entry README.md)]" "[$(entry other.json)]" \
  "[$(entry release-list.json 100755)]" "[]"; do
  FAKE_BRANCH_ENTRIES=$entries FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
    "the release-list branch holds another file than release-list.json at $at" "a branch holding $entries" "$at"
  nothing_written "a branch holding $entries"
done

# The release, read by its id: published, of a browser tag, the one asked for.
for case in 'draft=true' 'published_at=null' 'published_at=' 'id=8' 'tag_name="browser-150.0.7800.13"' \
  'tag_name="browser-150.0.7800.12-2"' 'tag_name=null'; do
  FAKE_RELEASES="[$(release)]" FAKE_RELEASE=$(release "sha256:$sha256" "" "$case") refused \
    "the release 7 is a draft, is not published, or is no longer of $tag" "a release with $case"
  nothing_written "a release with $case"
done
FAKE_RELEASES="[$(release)]" refused "the release 7 cannot be read" "a release removed"
FAKE_RELEASE=$(release "sha256:$sha256" "" 'tag_name="browser-150.0.7800.12-2"') FAKE_REFS=$(refs_at "$at") \
  passes "a later build of a version" "$at" "$sha256" browser-150.0.7800.12-2

# The tag moved since the release was published.
FAKE_TAG_SHAS=$moved FAKE_RELEASE=$(release) refused "$tag names $moved, not $commit" "a tag moved"
nothing_written "a tag moved"

# The list: the one checked, by GitHub's SHA-256 and as downloaded.
FAKE_RELEASE=$(release "sha256:$sha256") refused "holds no one release-list.json of the SHA-256" \
  "another list than the one checked" none "$other"
FAKE_RELEASE=$(release "") refused "holds no one release-list.json of the SHA-256" "a list with no SHA-256"
FAKE_RELEASE=$(release "sha256:$sha256" '{"name": "release-list.json", "id": 4, "digest": "sha256:'"$sha256"'"}') \
  refused "holds no one release-list.json of the SHA-256" "two lists"
FAKE_ASSET=$work/other.json FAKE_RELEASE=$(release) refused "as downloaded, is not the file GitHub keeps, by its SHA-256" \
  "a download of other bytes"
nothing_written "a download of other bytes"
FAKE_ASSET_FAILS=1 FAKE_RELEASE=$(release) refused "$tag: release-list.json of the release cannot be downloaded" "a failed download"

# The branch: where the check read it.
FAKE_REFS=$(refs_at "$moved") FAKE_RELEASE=$(release) refused \
  "the release-list branch is at $moved, not at $at, where the check read it" "a branch moved since the check" "$at"
nothing_written "a branch moved since the check"
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused "the release-list branch is at $at, not at none" \
  "a branch made since the check"
FAKE_RELEASE=$(release) refused "the release-list branch is at none, not at $at" "a branch removed since the check" "$at"
FAKE_REFS_FAIL=1 FAKE_RELEASE=$(release) refused "the release-list branch cannot be read" "a failed read of the branch"
FAKE_REFS='{"message": "Not Found"}' FAKE_RELEASE=$(release) refused "the release-list branch cannot be read" \
  "an answer that lists no refs"
nothing_written "an answer that lists no refs"

# GitHub refuses to make the branch: made meanwhile, after the read above.
FAKE_GIT_FAILS=refs FAKE_RELEASE=$(release) refused \
  "the release-list branch cannot be made: another run may have made it meanwhile" "a branch made during the write"
FAKE_GIT_FAILS=commits FAKE_RELEASE=$(release) refused "the branch's commit cannot be made" "a commit refused"
[[ $(writes) == "blobs trees" ]] || fail "A refused commit went on to $(writes)"

# Arguments refused before anything is read.
other_sha256=${sha256:0:63}
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/write-list-branch.sh" "${@:3}" 2>"$work/stderr"; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r 7 "$tag" "$commit" "$sha256" "$sha256" none
refused_args "usage:" "six arguments" o/r 7 "$tag" "$commit" "$sha256" none
refused_args "is not <owner>/<name>" "a repository with no owner" o 7 "$tag" "$commit" "$sha256" "$sha256" none
refused_args "is not a release's id" "a release named by its tag" o/r "$tag" "$tag" "$commit" "$sha256" "$sha256" none
refused_args "is not a browser release's tag" "another tag" o/r 7 v0.1.0 "$commit" "$sha256" "$sha256" none
refused_args "is not a commit's full SHA-1" "a short commit" o/r 7 "$tag" cccc "$sha256" "$sha256" none
refused_args "$other_sha256 is not a SHA-256 in hexadecimal" "a short SHA-256" o/r 7 "$tag" "$commit" "$other_sha256" "$sha256" none
refused_args "$other_sha256 is not a SHA-256 in hexadecimal" "a short SHA-256 of the files" o/r 7 "$tag" "$commit" "$sha256" "$other_sha256" none
refused_args "is not a commit's full SHA-1, or none" "a branch named by its name" o/r 7 "$tag" "$commit" "$sha256" "$sha256" release-list

echo "write-list-branch.sh: every case passed"
