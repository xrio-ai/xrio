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
run() { # [<branch>] [<sha256>]
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSET=${FAKE_ASSET:-$list} GITHUB_TOKEN=$token \
    GITHUB_API_URL=https://api.example \
    bash "$here/write-list-branch.sh" o/r 7 "$commit" "${2:-$sha256}" "${1:-none}" >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case> [<branch>] [<sha256>]
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
  token_kept "$1"
}
refused() { # <what the refusal says> <the case> [<branch>] [<sha256>]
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
if grep -q 'releases?per_page' "$work/log/calls"; then fail "The release was looked for among the releases"; fi

# A later list: on top of the branch's commit, which GitHub moves only forward.
FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "a later list" "$at"
[[ $(writes) == "blobs trees commits moved" ]] || fail "A later list was written as $(writes)"
[[ $(written_field commits parents) == "[\"$at\"]" ]] || fail "The commit is not on top of the branch's"
[[ $(written_field moved sha) == "\"$written\"" && $(written_field moved force) == false ]] ||
  fail "The branch was not moved to the commit written, by an update that is not forced"
grep -qx 'https://api.example/repos/o/r/git/refs/heads/release-list' "$work/log/calls" ||
  fail "Another ref than the branch was moved"
FAKE_TAG_ANNOTATED=1 FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "an annotated tag" "$at"

# The list the branch serves already, as when a release is published again: no commit.
FAKE_BRANCH_TREE=$tree FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) passes "the branch's own list" "$at"
[[ $(writes) == "blobs trees" ]] || fail "The branch's own list was written as $(writes)"
grep -qF "serves the list of $tag already, at $at: nothing was written" "$work/stdout" ||
  fail "It did not say the branch serves the list already"

# The release: published, of a browser tag, the one asked for.
for case in 'draft=true' 'published_at=null' 'published_at=' 'id=8' 'tag_name="v0.1.0"' \
  'tag_name="browser-150.0.7800.12-typo"' 'tag_name="browser-150.0.7800"'; do
  FAKE_RELEASE=$(release "sha256:$sha256" "" "$case") refused \
    "the release 7 is a draft, is not published, or is of no browser tag" "a release with $case"
  nothing_written "a release with $case"
done
refused "the release 7 cannot be read" "a release removed"
FAKE_RELEASE=$(release "sha256:$sha256" "" 'tag_name="browser-150.0.7800.12-2"') FAKE_REFS=$(refs_at "$at") \
  passes "a later build of a version" "$at"

# The tag moved since the release was published.
FAKE_TAG_SHAS=$moved FAKE_RELEASE=$(release) refused "$tag names $moved, not $commit" "a tag moved"
nothing_written "a tag moved"

# The list: the one checked, by GitHub's SHA-256 and as downloaded.
FAKE_RELEASE=$(release "sha256:$sha256") refused "is not the one checked, by the SHA-256 GitHub keeps for it" \
  "another list than the one checked" none "$other"
FAKE_RELEASE=$(release "") refused "is not the one checked, by the SHA-256 GitHub keeps for it" "a list with no SHA-256"
FAKE_RELEASE=$(release "sha256:$sha256" '{"name": "release-list.json", "id": 4, "digest": "sha256:'"$sha256"'"}') \
  refused "is not the one checked, by the SHA-256 GitHub keeps for it" "two lists"
FAKE_ASSET=$work/other.json FAKE_RELEASE=$(release) refused "as downloaded, is not the one checked, by its SHA-256" \
  "a download of other bytes"
nothing_written "a download of other bytes"
FAKE_ASSET_FAILS=1 FAKE_RELEASE=$(release) refused "the release-list.json of $tag cannot be downloaded" "a failed download"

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

# GitHub refuses the update: the branch made or moved meanwhile, after the read above.
FAKE_GIT_FAILS=moved FAKE_REFS=$(refs_at "$at") FAKE_RELEASE=$(release) refused \
  "the release-list branch cannot be moved from $at: it may have moved meanwhile" "a branch moved during the write" "$at"
FAKE_GIT_FAILS=refs FAKE_RELEASE=$(release) refused \
  "the release-list branch cannot be made: another run may have made it meanwhile" "a branch made during the write"
FAKE_GIT_FAILS=commits FAKE_RELEASE=$(release) refused "the branch's commit cannot be made" "a commit refused"
[[ $(writes) == "blobs trees" ]] || fail "A refused commit went on to $(writes)"

# Arguments refused before anything is read.
refused_args() { # <what the refusal says> <the case> <argument>...
  if GITHUB_TOKEN=${TOKEN-$token} bash "$here/write-list-branch.sh" "${@:3}" 2>"$work/stderr"; then
    fail "Not refused: $2"
  fi
  grep -qF -- "$1" "$work/stderr" || fail "Refused without saying \"$1\": $2"
}
TOKEN='' refused_args "GITHUB_TOKEN is not set" "no token" o/r 7 "$commit" "$sha256" none
refused_args "usage:" "four arguments" o/r 7 "$commit" "$sha256"
refused_args "is not <owner>/<name>" "a repository with no owner" o 7 "$commit" "$sha256" none
refused_args "is not a release's id" "a release named by its tag" o/r "$tag" "$commit" "$sha256" none
refused_args "is not a commit's full SHA-1" "a short commit" o/r 7 cccc "$sha256" none
refused_args "is not a SHA-256 in hexadecimal" "a short SHA-256" o/r 7 "$commit" "${sha256:0:63}" none
refused_args "is not a commit's full SHA-1, or none" "a branch named by its name" o/r 7 "$commit" "$sha256" release-list

echo "write-list-branch.sh: every case passed"
