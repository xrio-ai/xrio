#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Writes a published browser release's list to the repository's release-list
# branch, as the branch's one file, release-list.json, where every Engine
# reads it:
#
#   GITHUB_TOKEN=... bash infra/release/write-list-branch.sh <owner/name> <release> <commit> <sha256> <branch>
#
# <release> is the release's id and <commit> the commit its tag named when
# the release was published; <sha256> is the SHA-256 of the release's
# release-list.json and <branch> the commit the branch was read at, or
# "none" with no branch, as check-published-list.sh printed them once it
# had checked that list. It refuses, writing nothing:
# - a <release> that is a draft, is not published, or is of no browser tag;
# - a tag that no longer names <commit>;
# - a release whose release-list.json is not the one checked, by the SHA-256
#   GitHub keeps for it, or as downloaded;
# - a branch that was moved, made or removed since the check, which checked
#   the list against what the branch held then.
# The branch takes a commit whose tree holds release-list.json alone, on top
# of <branch>, by an update GitHub makes only where the branch is still at
# <branch>, so that a write after the read above is never overwritten; the
# first such commit makes the branch. Where the branch serves that list
# already, as when a release is published again, it writes nothing. It
# prints the commit the branch is at.
#
# It talks to GitHub's REST API through github-api.sh, which keeps the token
# out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "write-list-branch.sh: $*" >&2
  exit 1
}

(($# == 5)) ||
  die "usage: GITHUB_TOKEN=... bash infra/release/write-list-branch.sh <owner/name> <release> <commit> <sha256> <branch>"
repository=$1
release=$2
commit=$3
sha256=$4
branch=$5
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $release =~ ^[0-9]+$ ]] || die "$release is not a release's id"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "$sha256 is not a SHA-256 in hexadecimal"
[[ $branch == none || $branch =~ ^[0-9a-f]{40}$ ]] || die "$branch is not a commit's full SHA-1, or none"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The release, its tag, and the list checked.
github --fail-with-body --output "$work/release.json" "$api/repos/$repository/releases/$release" ||
  die "the release $release cannot be read"
tag=$(published_browser_tag "$release" <"$work/release.json") ||
  die "the release $release is a draft, is not published, or is of no browser tag"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read"
[[ $named == "$commit" ]] || die "$tag names $named, not $commit, the commit it named when the release was published"
id=$(json '
  const found = (value.assets ?? []).filter((asset) => asset.name === "release-list.json")
  return found.length === 1 && found[0].digest === "sha256:" + args[0] && Number.isSafeInteger(found[0].id) ? found[0].id : undefined
' "$sha256" <"$work/release.json") || die "the release-list.json of $tag is not the one checked, by the SHA-256 GitHub keeps for it"
github --fail --location --header "Accept: application/octet-stream" --output "$work/release-list.json" \
  "$api/repos/$repository/releases/assets/$id" || die "the release-list.json of $tag cannot be downloaded"
echo "$sha256  $work/release-list.json" | sha256sum --check --strict --status ||
  die "the release-list.json of $tag, as downloaded, is not the one checked, by its SHA-256"

now=$(list_branch "$repository") || die "the release-list branch cannot be read"
[[ $now == "$branch" ]] ||
  die "the release-list branch is at $now, not at $branch, where the check read it: run the workflow again to check the list against it"

# Each request goes in a file: curl's standard input carries the token. Each
# answer must name what it made by its SHA-1.
made() { # <what> <path> <request>
  local answer
  answer=$(github --fail-with-body -X POST --data-binary "@$3" "$api/repos/$repository/git/$2") || die "$1 cannot be made"
  json 'return /^[0-9a-f]{40}$/u.test(value.sha ?? "") ? value.sha : undefined' <<<"$answer" ||
    die "GitHub's answer names no $1"
}
node -e '
  const fs = require("node:fs")
  const content = fs.readFileSync(process.argv[1]).toString("base64")
  fs.writeFileSync(process.argv[2], JSON.stringify({ content, encoding: "base64" }))
' "$work/release-list.json" "$work/blob.json"
blob=$(made "the list's blob" blobs "$work/blob.json")
printf '{"tree": [{"path": "release-list.json", "mode": "100644", "type": "blob", "sha": "%s"}]}\n' "$blob" >"$work/tree.json"
tree=$(made "the branch's tree" trees "$work/tree.json")

parents=[]
if [[ $branch != none ]]; then
  answer=$(github --fail-with-body "$api/repos/$repository/git/commits/$branch") || die "the commit $branch cannot be read"
  held=$(json 'return value.tree?.sha' <<<"$answer") || die "the commit $branch names no tree"
  if [[ $held == "$tree" ]]; then
    echo "The release-list branch serves the list of $tag already, at $branch: nothing was written"
    exit 0
  fi
  parents="[\"$branch\"]"
fi
printf '{"message": "The release list of %s", "tree": "%s", "parents": %s}\n' "$tag" "$tree" "$parents" >"$work/commit.json"
written=$(made "the branch's commit" commits "$work/commit.json")

if [[ $branch == none ]]; then
  printf '{"ref": "refs/heads/release-list", "sha": "%s"}\n' "$written" >"$work/ref.json"
  github --fail-with-body -X POST --data-binary "@$work/ref.json" "$api/repos/$repository/git/refs" >/dev/null ||
    die "the release-list branch cannot be made: another run may have made it meanwhile, so run the workflow again"
else
  # force false: GitHub moves the branch only where the commit is on top of where it is now.
  printf '{"sha": "%s", "force": false}\n' "$written" >"$work/ref.json"
  github --fail-with-body -X PATCH --data-binary "@$work/ref.json" "$api/repos/$repository/git/refs/heads/release-list" \
    >/dev/null || die "the release-list branch cannot be moved from $branch: it may have moved meanwhile, so run the workflow again"
fi
echo "The release-list branch serves the list of $tag, at $written"
