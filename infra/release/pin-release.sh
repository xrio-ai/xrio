#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Finds the browser release a release of xrio pins, and downloads its list:
#
#   GITHUB_TOKEN=... pin-release.sh <owner/name> <visibility> <out> <<<"<same-inputs.sh's lines>"
#
# Standard input gives the browser releases' tags whose commits have the
# browser inputs of the commit released, a line "<tag> <commit>" each, as
# same-inputs.sh prints them. Of those tags' releases, it takes the newest:
# while <visibility> is public, the newest published, by when it was
# published, so that a release of xrio pins only what users can download;
# otherwise, as in a rehearsal before the repository is public, the newest
# draft, by when it was made. Between two of one moment, the greater id is
# the newer. It refuses when there is none, so that a release of xrio is
# made only once the browser it pins has a release; and when that tag no
# longer names the commit given, as when it was moved since the checkout.
# Every asset must come from a completed, passed browser release run at
# that commit, including release-list.json, the last file uploaded.
#
# Into <out>, a new folder, it writes that release as GitHub gives it,
# release.json, and downloads from it release-list.unsigned.json, the list's
# text as its writer wrote it, from which the package's pin is written, and,
# while public, release-list.json, the list as it is served, signed, which
# check-published-list.ts holds to that text; each of the SHA-256 GitHub
# keeps for it. The text's first build must be the tag's version, with every
# file of it in the release's own folder of downloads, so that the pin is
# that release's build and no other. It prints the tag.
#
# The token must be able to push to the repository while it is private,
# since GitHub lists drafts only to those who can. It runs Node to read
# JSON, and installs nothing. It talks to GitHub's REST API through
# github-api.sh, which keeps the token out of curl's arguments; nothing
# printed holds it.
set -euo pipefail

die() {
  echo "pin-release.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: GITHUB_TOKEN=... pin-release.sh <owner/name> <visibility> <out> <<<\"<tag> <commit>...\""
repository=$1
visibility=$2
out=$3
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"
github_needs "$repository"
[[ $visibility =~ ^[a-z]+$ ]] || die "the visibility '$visibility' is not a word"
mkdir -- "$out" || die "$out cannot be made: name a new folder"

declare -A commits=()
while read -r tag commit rest; do
  [[ -n $tag ]] || continue
  browser_release_version "$tag" >/dev/null && [[ $commit =~ ^[0-9a-f]{40}$ && -z $rest ]] ||
    die "'$tag $commit $rest' is not a browser release's tag and the commit it names"
  commits[$tag]=$commit
done
((${#commits[@]} > 0)) || die "no browser release's commit has the browser inputs of the commit released: release its browser first"

all_releases "$repository" "$out/releases.json" || die "the releases of $repository cannot be read"
# The newest release of the tags given, as one line: its id and tag.
newest=$(json '
  const [public_, ...tags] = args
  const time = public_ === "public" ? "published_at" : "created_at"
  const taken = value.filter((release) =>
    tags.includes(release.tag_name) && Number.isSafeInteger(release.id) && typeof release[time] === "string"
    && (public_ === "public" ? release.draft === false : release.draft === true)
  )
  const newest = taken.toSorted((a, b) => a[time] === b[time] ? a.id - b.id : a[time] < b[time] ? -1 : 1).at(-1)
  return newest === undefined ? "" : newest.id + " " + newest.tag_name
' "$visibility" "${!commits[@]}" <"$out/releases.json") || die "the releases of $repository cannot be read"
kind=draft
[[ $visibility != public ]] || kind="published release"
[[ -n $newest ]] || die "no $kind of ${!commits[*]} exists: release the browser first"
read -r id tag <<<"$newest"
json 'return JSON.stringify(value.find((release) => release.id === Number(args[0])))' "$id" \
  <"$out/releases.json" >"$out/release.json" || die "the release $id cannot be read"
rm -- "$out/releases.json"
tag_names "$repository" "$tag" "${commits[$tag]}" || die "$tag was moved: make the release again"

run=$(github --fail-with-body \
  "$api/repos/$repository/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" |
  json '
    const [tag, commit, release] = args
    const runs = value.workflow_runs
    const assets = JSON.parse(require("node:fs").readFileSync(release, "utf8")).assets
    if (!Array.isArray(runs) || runs.length !== value.total_count || !Array.isArray(assets)
      || !assets.some((asset) => asset.name === "release-list.json" && asset.state === "uploaded")) return undefined
    const made = runs.find((run) => run.path === ".github/workflows/release.yml"
      && run.event === "push" && run.head_branch === tag && run.head_sha === commit
      && run.status === "completed" && run.conclusion === "success"
      && typeof run.run_started_at === "string" && typeof run.updated_at === "string"
      && assets.every((asset) => asset.state === "uploaded" && asset.uploader?.login === "github-actions[bot]"
        && typeof asset.created_at === "string" && asset.created_at >= run.run_started_at && asset.created_at <= run.updated_at))
    if (Number.isSafeInteger(made?.id) && Number.isSafeInteger(made?.run_attempt)) return made.id + " " + made.run_attempt
  ' "$tag" "${commits[$tag]}" "$out/release.json") ||
  die "$tag has no completed, passed browser release run at its tagged commit that uploaded all its files, including release-list.json"
read -r run_id run_attempt <<<"$run"
github --fail-with-body "$api/repos/$repository/actions/runs/$run_id/attempts/$run_attempt/jobs?per_page=100" |
  json '
    const [visibility] = args
    const jobs = value.jobs
    if (!Array.isArray(jobs) || jobs.length !== value.total_count) return undefined
    const attestation = "an attestation of each archive"
    const upload = "the signed list, uploaded to the draft release"
    const maySkip = (name) => name === "the macOS app, signed" || (name === attestation && visibility !== "public")
    if (jobs.some((job) => job.name === upload && job.conclusion === "success")
      && jobs.some((job) => job.name === attestation)
      && jobs.every((job) => job.conclusion === "success" || (job.conclusion === "skipped" && maySkip(job.name)))) return ""
  ' "$visibility" >/dev/null ||
  die "not every required job of the browser release run for $tag passed"

release_asset "$repository" "$out/release.json" release-list.unsigned.json "$out/release-list.unsigned.json" >/dev/null ||
  die "the list's text of $tag cannot be downloaded"
if [[ $visibility == public ]]; then
  release_asset "$repository" "$out/release.json" release-list.json "$out/release-list.json" >/dev/null ||
    die "the signed list of $tag cannot be downloaded"
fi
version=$(browser_release_version "$tag")
json '
  const [version, folder, release] = args
  const first = value.builds?.[0]
  if (first?.version !== version || !first.downloads || !first.locationDatabase) return undefined
  const downloads = Object.values(first.downloads)
  const assets = JSON.parse(require("node:fs").readFileSync(release, "utf8")).assets
  const present = (file) => {
    if (typeof file?.url !== "string" || !file.url.startsWith(folder)
      || !/^[a-f0-9]{64}$/u.test(file.sha256 ?? "") || !Number.isSafeInteger(file.size) || file.size <= 0) return false
    const name = file.url.slice(folder.length)
    if (!/^[A-Za-z0-9_.-]+$/u.test(name)) return false
    const matches = assets.filter((asset) => asset.name === name)
    return matches.length === 1 && matches[0].digest === "sha256:" + file.sha256 && matches[0].size === file.size
  }
  if (downloads.length > 0 && [...downloads, first.locationDatabase].every(present)) return ""
' "$version" "https://github.com/$repository/releases/download/$tag/" "$out/release.json" <"$out/release-list.unsigned.json" >/dev/null ||
  die "the first build of $tag's list is not $version with its files in that release's downloads at the listed sizes and SHA-256s"
tag_names "$repository" "$tag" "${commits[$tag]}" || die "$tag was moved: make the release again"
echo "$tag"
