#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks the newest published browser release before the repository's
# release-list branch serves its list:
#
#   GITHUB_TOKEN=... bash infra/release/check-published-list.sh <owner/name> <folder>
#
# The newest is by when it was published, of the browser tags' releases,
# drafts never among them, as the release workflow writes each list on it.
# Whichever release's publishing starts the run, the run checks that one, so
# that a run replaced in its queue, or an older release's run started again,
# leaves the branch on the newest list all the same. It downloads into
# <folder>, a new folder, the release's release-list.json and
# release-list.unsigned.json, its files' records as GitHub gives them as
# assets.json, and the list the branch serves now, where there is a branch,
# as branch-list.json. Each of these must hold, or it says which does not and
# exits 1:
# 1. a browser release is published, and its tag is one of the two forms the
#    release workflow starts on;
# 2. a passed run of the release workflow on the push of that tag made every
#    file of the release: each uploaded by the workflow's token while that
#    run ran, so that a release a failed run made is not taken for one an
#    earlier run made under the same tag; every such run ran on one commit,
#    and the tag still names it, so that a tag moved since is refused;
# 3. read again by its id, the release is still published and of that tag;
#    it holds one release-list.json and one release-list.unsigned.json, each
#    downloaded as the file GitHub keeps, by its SHA-256;
# 4. the list passes the published list's check (check-published-list.ts in
#    this repository's packages/engine/scripts): read as an Engine of this
#    checkout reads it, signing release-list.unsigned.json byte for byte, its
#    newest build of the tag's version with each of its files one the
#    release holds in the folder the tag names, of the SHA-256 and size the
#    list gives, and taken by an Engine that kept the list the branch serves
#    now.
# It prints six lines, which write-list-branch.sh takes: the SHA-256 of the
# list checked; the commit the branch was read at, or "none" with no branch;
# the release's id, its tag and the commit of the run that made its files;
# and the SHA-256 of the release's files' records, so that a file changed
# afterwards is seen.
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

(($# == 2)) || die "usage: GITHUB_TOKEN=... bash infra/release/check-published-list.sh <owner/name> <folder>"
repository=$1
folder=$2
github_needs "$repository"
[[ ! -e $folder && ! -L $folder ]] || die "$folder exists already: name a new folder"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# 1: the newest published browser release.
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read"
browser_lines "$work/releases.json" >"$work/lines" || die "the releases of $repository cannot be read"
newest=$(newest_published "$work/lines") || die "the releases of $repository cannot be read"
[[ -n $newest ]] || die "no browser release of $repository is published"
tag=${newest%% *}
[[ $tag =~ ^browser-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)(-[0-9]+)?$ ]] ||
  die "$tag, the newest published browser release, is not of a tag the release workflow starts on"
version=${BASH_REMATCH[1]}
json '
  const found = value.filter((release) => release.tag_name === args[0] && release.draft === false)
  return found.length === 1 && Number.isSafeInteger(found[0].id) ? JSON.stringify(found[0]) : undefined
' "$tag" <"$work/releases.json" >"$work/listed.json" || die "$tag has no one published release"
release=$(field id <"$work/listed.json") || die "the release of $tag has no id"

# 2: the passed run that made its files, and the commit it ran on.
github --fail-with-body --output "$work/runs.json" \
  "$api/repos/$repository/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" ||
  die "the release workflow's runs on the push of $tag cannot be read"
commit=$(json '
  const [tag, listed] = args
  const runs = value.workflow_runs
  if (!Array.isArray(runs) || value.total_count !== runs.length) return undefined
  const assets = JSON.parse(require("node:fs").readFileSync(listed, "utf8")).assets ?? []
  // The passed runs in whose time the workflow token uploaded every file of the release.
  const made = runs.filter((run) =>
    run.path === ".github/workflows/release.yml" && run.event === "push" && run.head_branch === tag
    && run.conclusion === "success" && typeof run.run_started_at === "string" && typeof run.updated_at === "string"
    && assets.length > 0 && assets.every((asset) =>
      asset.uploader?.login === "github-actions[bot]" && typeof asset.created_at === "string"
      && asset.created_at >= run.run_started_at && asset.created_at <= run.updated_at
    )
  )
  const commits = [...new Set(made.map((run) => run.head_sha))]
  if (commits.length === 0) return "none"
  return commits.length === 1 && /^[0-9a-f]{40}$/u.test(commits[0]) ? commits[0] : "several"
' "$tag" "$work/listed.json" <"$work/runs.json") ||
  die "the release workflow's runs on the push of $tag cannot be read whole"
[[ $commit != none ]] ||
  die "no passed run of the release workflow on the push of $tag uploaded every file of its release: a run that failed, or a person, made it"
[[ $commit != several ]] || die "passed runs on the push of $tag at more than one commit uploaded its files"

# 3: the release read again by its id, and its two lists.
mkdir -m 700 -- "$folder"
published_release "$repository" "$release" "$tag" "$commit" "$work/release.json" 2>"$work/error" ||
  die "$(<"$work/error")"
for name in release-list.json release-list.unsigned.json; do
  release_asset "$repository" "$work/release.json" "$name" "$folder/$name" >/dev/null 2>"$work/error" ||
    die "$tag: $(<"$work/error")"
done
json 'return JSON.stringify(value.assets ?? [])' <"$work/release.json" >"$folder/assets.json" ||
  die "the files of $tag cannot be read"
assets=$(assets_digest <"$work/release.json") || die "the files of $tag cannot be read"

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
  --assets "$folder/assets.json" ${branch_list[@]+"${branch_list[@]}"} "$folder/release-list.json" >&2 ||
  die "the release-list.json of $tag fails the published list's check"

sum=$(sha256sum "$folder/release-list.json")
printf '%s\n' "${sum%% *}" "$branch" "$release" "$tag" "$commit" "$assets"
