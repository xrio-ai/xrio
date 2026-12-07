#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Writes a published browser release's list to the repository's release-list
# branch, as the branch's one file, release-list.json, the address the
# Engine's release check is to read the list from:
#
#   GITHUB_TOKEN=... bash infra/release/write-list-branch.sh <owner/name> <release> <tag> <commit> <sha256> <assets> <branch>
#
# Its arguments are the six lines after the first that check-published-list.sh
# printed once it had checked the list: <release> is the release's id, <tag>
# its tag and <commit> the commit of the run that made its files; <sha256> is
# the SHA-256 of its release-list.json, <assets> that of its files' records, and
# <branch> the commit the branch was read at, or "none" with no branch. It
# refuses, writing nothing:
# - a <release> that is a draft, is not published, or is no longer of <tag>,
#   by its id or among the releases;
# - a tag that no longer names <commit>;
# - a release whose files are not those checked, by their records, as when
#   one was removed, added or replaced since, or whose release-list.json is
#   not the one checked, by the SHA-256 GitHub keeps for it or as downloaded;
# - a branch that is not at <branch>, or that holds another file than
#   release-list.json: the check compared the list with what the branch held
#   then.
# A run writes its own release's list, and only while its release is the
# newest published browser release, as check-published-list.sh has it: where
# another release with a valid browser tag is the newest, it says that the
# newer release's own run writes the branch, writes nothing, and exits 0.
# An invalid tag on the newest browser release fails the run. Right before each move of
# the branch it reads the tag, then one listing of the releases, then the
# release by its id, last, so that a release withdrawn or superseded, or
# whose files changed, before that read is not written. Two limits are left:
# - Each release's runs are in a concurrency group of their own, so that no
#   run of one release cancels another's waiting run, and two releases' runs
#   may write at once. Where an older release's run read the listing before
#   a newer release was published, and moves the branch after the newer
#   release's check read it, the newer release's write is refused, since the
#   branch moved, and asks for its run again; it does not try again by
#   itself.
# - A release withdrawn, superseded or changed after that last read, during
#   the one request that moves the branch, or after the move, keeps its list
#   on the branch until a person puts the branch right, or a newer release's
#   run writes its own.
#
# The first list makes the branch, at a commit whose tree holds
# release-list.json alone, by a request GitHub refuses where the branch
# exists by then. A later list is a commit that replaces release-list.json on
# <branch>, by a request GitHub refuses unless the branch is at <branch> when
# it makes the commit, so that a write or a reset after the read above is
# never overwritten. Where the branch serves that list already, as when a
# release is published again, it writes nothing. It prints the commit the
# branch is at.
#
# It talks to GitHub's REST and GraphQL APIs through github-api.sh, which
# keeps the token out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "write-list-branch.sh: $*" >&2
  exit 1
}

(($# == 7)) ||
  die "usage: GITHUB_TOKEN=... bash infra/release/write-list-branch.sh <owner/name> <release> <tag> <commit> <sha256> <assets> <branch>"
repository=$1
release=$2
tag=$3
commit=$4
sha256=$5
assets=$6
branch=$7
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $release =~ ^[0-9]+$ ]] || die "$release is not a release's id"
browser_release_version "$tag" >/dev/null || die "$tag is not a browser release's tag"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "$sha256 is not a SHA-256 in hexadecimal"
[[ $assets =~ ^[0-9a-f]{64}$ ]] || die "$assets is not a SHA-256 in hexadecimal"
[[ $branch == none || $branch =~ ^[0-9a-f]{40}$ ]] || die "$branch is not a commit's full SHA-1, or none"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The release as checked, read in this order, the release by its id last: its
# tag still names <commit>; it is the newest published browser release, or
# the run ends here, writing nothing; and read by its id, it is published, of
# its tag, with the same files.
as_checked() { # <when>
  local standing
  tag_names "$repository" "$tag" "$commit" 2>"$work/error" || die "$1: $(<"$work/error")"
  standing=$(release_standing "$repository" "$release" "$tag" 2>"$work/error") || die "$1: $(<"$work/error")"
  if [[ $standing != newest ]]; then
    echo "${1^}, ${standing#newer } is the newest published browser release, not $tag: its own run writes the" \
      "release-list branch, and nothing was written"
    exit 0
  fi
  published_release "$repository" "$release" "$tag" "$work/release.json" 2>"$work/error" ||
    die "$1: $(<"$work/error")"
  [[ $(assets_digest <"$work/release.json") == "$assets" ]] ||
    die "$1: the files of $tag are not those checked: one was removed, added or replaced since"
}
as_checked "at the start"
release_asset "$repository" "$work/release.json" release-list.json "$work/release-list.json" "$sha256" \
  >/dev/null 2>"$work/error" || die "$tag: $(<"$work/error")"

now=$(list_branch "$repository") || die "the release-list branch cannot be read"
[[ $now == "$branch" ]] ||
  die "the release-list branch is at $now, not at $branch, where the check read it: run the workflow again to check the list against it"

# Each request goes in a file: curl's standard input carries the token.
request() { # <out> <JavaScript body returning the request> [<argument>...]
  local out=$1
  shift
  echo '{}' | json "$@" >"$out"
}
# The SHA-1 GitHub's answer on standard input gives what it made, as <field>.
sha_of() { # <what> <field path>
  json "
    const sha = value$2
    return typeof sha === \"string\" && /^[0-9a-f]{40}$/u.test(sha) ? sha : undefined
  " || die "GitHub's answer names no $1"
}

if [[ $branch == none ]]; then
  request "$work/blob.json" '
    const content = require("node:fs").readFileSync(args[0]).toString("base64")
    return JSON.stringify({ content, encoding: "base64" })
  ' "$work/release-list.json"
  answer=$(github --fail-with-body -X POST --data-binary "@$work/blob.json" "$api/repos/$repository/git/blobs") ||
    die "the list's blob cannot be made"
  blob=$(sha_of "blob" ".sha" <<<"$answer")
  request "$work/tree.json" '
    return JSON.stringify({ tree: [{ path: "release-list.json", mode: "100644", type: "blob", sha: args[0] }] })
  ' "$blob"
  answer=$(github --fail-with-body -X POST --data-binary "@$work/tree.json" "$api/repos/$repository/git/trees") ||
    die "the branch's tree cannot be made"
  tree=$(sha_of "tree" ".sha" <<<"$answer")
  request "$work/commit.json" '
    return JSON.stringify({ message: "The release list of " + args[0], tree: args[1], parents: [] })
  ' "$tag" "$tree"
  answer=$(github --fail-with-body -X POST --data-binary "@$work/commit.json" "$api/repos/$repository/git/commits") ||
    die "the branch's commit cannot be made"
  written=$(sha_of "commit" ".sha" <<<"$answer")
  request "$work/ref.json" 'return JSON.stringify({ ref: "refs/heads/release-list", sha: args[0] })' "$written"
  as_checked "right before the branch is made"
  github --fail-with-body -X POST --data-binary "@$work/ref.json" "$api/repos/$repository/git/refs" >/dev/null ||
    die "the release-list branch cannot be made: another run may have made it meanwhile, so run the workflow again"
  echo "The release-list branch serves the list of $tag, at $written"
  exit 0
fi

# The branch's tree at <branch>: release-list.json alone, and that list already, or another.
answer=$(github --fail-with-body "$api/repos/$repository/git/commits/$branch") || die "the commit $branch cannot be read"
tree=$(sha_of "tree" ".tree?.sha" <<<"$answer")
answer=$(github --fail-with-body "$api/repos/$repository/git/trees/$tree") || die "the tree of $branch cannot be read"
held=$(json '
  const entries = value.tree
  if (!Array.isArray(entries) || value.truncated !== false || entries.length !== 1) return undefined
  const [entry] = entries
  return entry.path === "release-list.json" && entry.mode === "100644" && entry.type === "blob" ? entry.sha : undefined
' <<<"$answer") || die "the release-list branch holds another file than release-list.json at $branch: a person sets it right first"
# Git's id of the list's bytes as a blob, as GitHub gives the file's.
ours=$(json '
  const bytes = require("node:fs").readFileSync(args[0])
  const header = Buffer.from("blob " + bytes.length + "\0")
  return require("node:crypto").createHash("sha1").update(header).update(bytes).digest("hex")
' "$work/release-list.json" <<<'{}')
if [[ $held == "$ours" ]]; then
  echo "The release-list branch serves the list of $tag already, at $branch: nothing was written"
  exit 0
fi

# expectedHeadOid: GitHub makes the commit only where the branch is still at <branch>.
request "$work/graphql.json" '
  const [repository, tag, branch, list] = args
  // \x24 is the dollar sign of a GraphQL variable, written so that the shell
  // reads nothing of it.
  const mutation = "mutation (\x24input: CreateCommitOnBranchInput!) " +
    "{ createCommitOnBranch(input: \x24input) { commit { oid } } }"
  return JSON.stringify({
    query: mutation,
    variables: {
      input: {
        branch: { repositoryNameWithOwner: repository, branchName: "release-list" },
        expectedHeadOid: branch,
        message: { headline: "The release list of " + tag },
        fileChanges: {
          additions: [{ path: "release-list.json", contents: require("node:fs").readFileSync(list).toString("base64") }]
        }
      }
    }
  })
' "$repository" "$tag" "$branch" "$work/release-list.json"
as_checked "right before the branch is moved"
answer=$(github --fail-with-body -X POST --data-binary "@$work/graphql.json" "$api/graphql") ||
  die "the branch's commit cannot be made"
# A GraphQL refusal comes with status 200, as errors beside no commit.
written=$(json '
  const oid = value.data?.createCommitOnBranch?.commit?.oid
  return value.errors === undefined && typeof oid === "string" && /^[0-9a-f]{40}$/u.test(oid) ? oid : undefined
' <<<"$answer") ||
  die "the release-list branch cannot be moved from $branch: it may have moved meanwhile, so run the workflow again"
echo "The release-list branch serves the list of $tag, at $written"
