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
# Published pins and release-list writes agree on the release order. In a
# rehearsal the drafts have no publication time, so use their creation time.
if [[ $visibility == public ]]; then
  if ! browser_lines "$out/releases.json" "${!commits[@]}" >"$out/browser" || ! newest=$(newest_published "$out/browser"); then
    die "the releases of $repository cannot be read"
  fi
  [[ -n $newest ]] || die "no published release of ${!commits[*]} exists: release the browser first"
  read -r _ tag id _ <<<"$newest"
  rm -- "$out/browser"
else
  newest=$(json '
    const drafts = value.filter((release) =>
      args.includes(release.tag_name) && release.draft === true
      && Number.isSafeInteger(release.id) && typeof release.created_at === "string"
    )
    const newest = drafts.toSorted((a, b) => a.created_at === b.created_at
      ? a.id - b.id : a.created_at < b.created_at ? -1 : 1).at(-1)
    return newest === undefined ? "" : newest.id + " " + newest.tag_name
  ' "${!commits[@]}" <"$out/releases.json") || die "the releases of $repository cannot be read"
  [[ -n $newest ]] || die "no draft of ${!commits[*]} exists: release the browser first"
  read -r id tag <<<"$newest"
fi
release_by_id "$out/releases.json" "$id" >"$out/release.json" || die "the release $id cannot be read"
rm -- "$out/releases.json"
tag_names "$repository" "$tag" "${commits[$tag]}" || die "$tag was moved: make the release again"

run=$(github --fail-with-body \
  "$api/repos/$repository/actions/workflows/release.yml/runs?event=push&branch=$tag&status=success&per_page=100" |
  browser_runs_that_uploaded "$tag" "$out/release.json" |
  json '
    const [commit, release] = args
    const assets = JSON.parse(require("node:fs").readFileSync(release, "utf8")).assets
    if (!Array.isArray(assets) || !assets.every((asset) => asset.state === "uploaded")
      || !assets.some((asset) => asset.name === "release-list.json")) return undefined
    const made = value.find((run) => run.head_sha === commit && run.status === "completed")
    if (Number.isSafeInteger(made?.id) && Number.isSafeInteger(made?.run_attempt)) return made.id + " " + made.run_attempt
  ' "${commits[$tag]}" "$out/release.json") ||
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
release_asset "$repository" "$out/release.json" SHA256SUMS "$out/SHA256SUMS.browser" >/dev/null ||
  die "$tag's browser checksums cannot be downloaded"
json '
  const [version, sums] = args
  const prefix = "xrio-browser-" + version + ".source.tar.xz.part"
  const assets = value.assets.filter(({ name }) => name.startsWith(prefix))
  const partSums = require("node:fs").readFileSync(sums, "utf8").trimEnd().split("\n").flatMap((line) => {
    const match = /^([0-9a-f]{64}) [ *]([^\s]+)$/u.exec(line)
    return match?.[2].startsWith(prefix) ? [[match[2], match[1]]] : []
  })
  if (assets.length === 0 || assets.length !== partSums.length) return undefined
  const checksums = new Map(partSums)
  for (let index = 1; index <= partSums.length; index++) {
    const name = prefix + index
    const matches = assets.filter((asset) => asset.name === name)
    if (matches.length !== 1 || !checksums.has(name)) return undefined
    const [asset] = matches
    if (asset.digest !== "sha256:" + checksums.get(name) ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size >= 2147483648) return undefined
  }
  return ""
' "$version" "$out/SHA256SUMS.browser" <"$out/release.json" >/dev/null ||
  die "the source parts of $tag are missing or differ from its browser checksums"
rm -- "$out/SHA256SUMS.browser"
tag_names "$repository" "$tag" "${commits[$tag]}" || die "$tag was moved: make the release again"
echo "$tag"
