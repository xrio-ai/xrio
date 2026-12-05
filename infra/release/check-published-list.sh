#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a browser release, once it is published, before the repository's
# release-list branch serves its list:
#
#   GITHUB_TOKEN=... bash infra/release/check-published-list.sh <owner/name> <release> <tag> <commit> <folder>
#
# <release> is the release's id, <tag> its tag, and <commit> the commit the
# tag named when the release was published, as the event that starts the run
# gives them. It
# downloads into <folder>, a new folder, the release's release-list.json and
# release-list.unsigned.json, and the list the branch serves now, where there
# is a branch, as branch-list.json. Each of these must hold, or it says which
# does not and exits 1:
# 1. <release> is published, no draft, and still of <tag>, a browser tag, as
#    the release workflow starts on;
# 2. a run of the release workflow on the push of that tag passed, every
#    such run ran on <commit>, and the tag still names it: a tag moved since
#    the run that made the release's files is refused;
# 3. the release holds one release-list.json and one
#    release-list.unsigned.json, each downloaded as the file GitHub keeps,
#    by its SHA-256;
# 4. the list passes the published list's check (check-published-list.ts in
#    this repository's packages/engine/scripts): read as an Engine of this
#    checkout reads it, signing release-list.unsigned.json byte for byte, its
#    newest build of the tag's version with each of its files in the folder
#    the tag names, and taken by an Engine that kept the list the branch
#    serves now.
# It prints two lines, which write-list-branch.sh takes: the SHA-256 of the
# list checked, and the commit the branch was read at, or "none" with no
# branch.
#
# It runs from a checkout of the repository with its packages installed
# (pnpm install), for the list's check. It talks to GitHub's REST API through
# github-api.sh, which keeps the token out of curl's arguments; nothing
# printed holds it.
set -euo pipefail

die() {
  echo "check-published-list.sh: $*" >&2
  exit 1
}

# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=github-api.sh
source "$here/github-api.sh"

(($# == 5)) ||
  die "usage: GITHUB_TOKEN=... bash infra/release/check-published-list.sh <owner/name> <release> <tag> <commit> <folder>"
repository=$1
release=$2
tag=$3
commit=$4
folder=$5
github_needs "$repository"
[[ $release =~ ^[0-9]+$ ]] || die "$release is not a release's id"
[[ $tag =~ ^browser-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)(-[0-9]+)?$ ]] || die "$tag is not a browser release's tag"
version=${BASH_REMATCH[1]}
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$commit is not a commit's full SHA-1"
[[ ! -e $folder && ! -L $folder ]] || die "$folder exists already: name a new folder"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# 1: the release.
github --fail-with-body --output "$work/release.json" "$api/repos/$repository/releases/$release" ||
  die "the release $release cannot be read"
published_browser_release "$release" "$tag" <"$work/release.json" ||
  die "the release $release is a draft, is not published, or is no longer of $tag"

# 2: the run that made its files, and the tag.
github --fail-with-body --output "$work/runs.json" \
  "$api/repos/$repository/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" ||
  die "the release workflow's runs on the push of $tag cannot be read"
# "none" with no passed run, "moved" with one at another commit, or nothing.
ran=$(json '
  const [tag, commit] = args
  const runs = value.workflow_runs
  if (!Array.isArray(runs) || value.total_count !== runs.length) return undefined
  const passed = runs.filter((run) =>
    run.path === ".github/workflows/release.yml" && run.event === "push" && run.head_branch === tag
    && run.conclusion === "success"
  )
  return passed.length === 0 ? "none" : passed.every((run) => run.head_sha === commit) ? "" : "moved"
' "$tag" "$commit" <"$work/runs.json") || die "the release workflow's runs on the push of $tag cannot be read whole"
[[ $ran != none ]] || die "no run of the release workflow on the push of $tag passed: no run made this release's files"
[[ $ran != moved ]] ||
  die "a run of the release workflow on the push of $tag passed at another commit than $commit: the tag was moved since the run that made its files"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read"
[[ $named == "$commit" ]] || die "$tag names $named, not $commit, the commit it named when the release was published"

# 3: its list and the text it signs, each as GitHub keeps it.
mkdir -m 700 -- "$folder"
for name in release-list.json release-list.unsigned.json; do
  asset=$(json '
    const found = (value.assets ?? []).filter((asset) => asset.name === args[0])
    if (found.length !== 1 || !Number.isSafeInteger(found[0].id)) return undefined
    const digest = found[0].digest
    return typeof digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(digest) ? found[0].id + " " + digest.slice(7) : undefined
  ' "$name" <"$work/release.json") || die "the release of $tag holds no one $name with the SHA-256 GitHub keeps for it"
  read -r id sha256 <<<"$asset"
  github --fail --location --header "Accept: application/octet-stream" --output "$folder/$name" \
    "$api/repos/$repository/releases/assets/$id" || die "$name of $tag cannot be downloaded"
  echo "$sha256  $folder/$name" | sha256sum --check --strict --status ||
    die "$name of $tag, as downloaded, is not the file GitHub keeps, by its SHA-256"
done

# 4: the list, read as an Engine reads it, on the list the branch serves now.
branch=$(list_branch "$repository") || die "the release-list branch cannot be read"
branch_list=()
if [[ $branch != none ]]; then
  github --fail --header "Accept: application/vnd.github.raw+json" --output "$folder/branch-list.json" \
    "$api/repos/$repository/contents/release-list.json?ref=$branch" ||
    die "the list the release-list branch serves at $branch cannot be read"
  branch_list=(--branch "$folder/branch-list.json")
fi
node "$root/packages/engine/scripts/check-published-list.ts" --unsigned "$folder/release-list.unsigned.json" \
  --version "$version" --downloads-at "https://github.com/$repository/releases/download/$tag/" \
  ${branch_list[@]+"${branch_list[@]}"} "$folder/release-list.json" >&2 ||
  die "the release-list.json of $tag fails the published list's check"

sum=$(sha256sum "$folder/release-list.json")
echo "${sum%% *}"
echo "$branch"
