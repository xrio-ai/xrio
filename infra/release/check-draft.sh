#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a browser release's draft before a person publishes it, and ends 0
# only where they may:
#
#   GITHUB_TOKEN=... check-draft.sh save <owner/name> <saved>
#   GITHUB_TOKEN=... check-draft.sh check <owner/name> <tag> <run> <saved> <folder>
#
# save, run before the tag is pushed, writes to <saved>, a new file, the
# repository's browser releases as they are, a line each (release_lines);
# it refuses while a browser tag's draft waits, as the release run does.
#
# check reads the release run <run> of <tag> and the tag's draft, and
# downloads the draft's files into <folder>, a new folder. In order, each of
# these must hold, or it says which does not and exits 1:
# 1. The browser releases are <saved>'s, and this tag's draft beside them:
#    none published, removed or with its list replaced since the save.
# 2. <run> is the release workflow's, run on the push of <tag>, completed,
#    and every job of it passed, the attestation's among them; and <tag>
#    names the commit it ran on.
# 3. <tag>'s release is a draft, holding only the files a release run
#    uploads and the signed list (allowed_name), release-list.json, which
#    are downloaded once.
# 4. SHA256SUMS names each archive and no other file, and each archive
#    matches it.
# 5. GitHub's attestation of each archive verifies, made by the release
#    workflow for <tag> at the run's commit: without the commit, an archive
#    attested at another commit under the same tag would pass.
# 6. release-list.json passes the list's check (check-release-list.ts in
#    this repository's packages/engine/scripts), as an Engine of this
#    repository reads it: its signature verified by a key that Engine
#    trusts; its newest build naming each archive and the location database,
#    by its whole URL under this tag's download folder and its SHA-256 and
#    length; and its build before the newest the newest published release's
#    in <saved>, or none with none published.
# 7. Read again, right before it ends: the browser releases are still
#    <saved>'s with this draft; the draft's files, by the SHA-256 GitHub
#    keeps for each, are exactly the files checked; and <tag> still names
#    the run's commit.
# A change made after its last read and before the publishing is not seen.
#
# It runs from a checkout of the repository with its packages installed
# (pnpm install), for the list's check; it needs curl, node, sha256sum and
# gh, which verifies the attestations and reads the token from GITHUB_TOKEN.
# It talks to GitHub's REST API through github-api.sh, which keeps the token
# out of curl's arguments; nothing printed holds it.
set -euo pipefail

die() {
  echo "check-draft.sh: $*" >&2
  exit 1
}

# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=github-api.sh
source "$here/github-api.sh"

workflow=.github/workflows/release.yml
# The display name of the release workflow's job that attests the archives.
attest_job="an attestation of each archive"

# Every page of the releases of <owner/name>, drafts among them, joined as
# one JSON array in <out>.
all_releases() { # <owner/name> <out>
  local page_file page count
  page_file=$(mktemp)
  echo '[]' >"$2"
  for ((page = 1; ; page++)); do
    github --fail-with-body --output "$page_file" "$api/repos/$1/releases?per_page=100&page=$page" || {
      rm -f "$page_file"
      return 1
    }
    count=$(json 'return Array.isArray(value) ? value.length : undefined' <"$page_file") || {
      rm -f "$page_file"
      return 1
    }
    json 'return JSON.stringify([...value, ...JSON.parse(require("node:fs").readFileSync(args[0], "utf8"))])' \
      "$page_file" <"$2" >"$2.next" && mv -- "$2.next" "$2"
    ((count == 100)) || break
  done
  rm -f "$page_file"
}

# The browser releases of <owner/name>, sorted, a line each, tab-separated:
# when it was published, or "draft"; its tag; and its release-list.json's id
# and last change, or nothing without one. A browser tag starts with
# browser- and a digit, as the release workflow's trigger has them.
release_lines() { # <owner/name>
  local releases
  releases=$(mktemp)
  all_releases "$1" "$releases" || {
    rm -f "$releases"
    return 1
  }
  json '
    const lines = value.filter((release) => /^browser-[0-9]/u.test(release.tag_name ?? "")).map((release) => {
      const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
      return [
        release.draft === true ? "draft" : release.published_at,
        release.tag_name,
        lists.map((asset) => asset.id + " " + asset.updated_at).join(",")
      ].join("\t")
    })
    return lines.length === 0 ? "" : lines.join("\n")
  ' <"$releases" | LC_ALL=C sort
  local status=${PIPESTATUS[0]}
  rm -f "$releases"
  return "$status"
}

# The files a release run uploads, and the signed list, by name: each
# platform's archive, SHA256SUMS, the list's text and its signed form, the
# location database and its credit.
allowed_name() { # <name>
  [[ $1 =~ ^xrio-browser-[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-[a-z0-9]+-[a-z0-9]+\.tar\.xz$ ||
    $1 =~ ^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mmdb\.gz$ ||
    $1 == SHA256SUMS || $1 == release-list.json || $1 == release-list.unsigned.json ||
    $1 == LOCATION_DATABASE_NOTICE.txt ]]
}

if [[ ${1-} == save ]]; then
  (($# == 3)) || die "usage: GITHUB_TOKEN=... check-draft.sh save <owner/name> <saved>"
  repository=$2
  saved=$3
  github_needs "$repository"
  [[ ! -e $saved && ! -L $saved ]] || die "$saved exists already: name a new file"
  lines=$(release_lines "$repository") || die "the releases of $repository cannot be read"
  pending=$(awk -F '\t' '$1 == "draft" { print $2; exit }' <<<"$lines")
  [[ -z $pending ]] || die "$pending has a draft release not yet published or removed: the release run refuses while it waits"
  if [[ -n $lines ]]; then printf '%s\n' "$lines"; fi >"$saved"
  echo "Saved the browser releases of $repository to $saved: push the tag next"
  exit 0
fi

[[ ${1-} == check && $# == 6 ]] ||
  die "usage: GITHUB_TOKEN=... check-draft.sh save <owner/name> <saved>, or check <owner/name> <tag> <run> <saved> <folder>"
repository=$2
tag=$3
run=$4
saved=$5
folder=$6
github_needs "$repository"
[[ $tag =~ ^browser-[0-9][A-Za-z0-9_.-]*$ ]] || die "$tag is not a browser release's tag"
[[ $run =~ ^[0-9]+$ ]] || die "$run is not a workflow run's id"
[[ -f $saved && ! -L $saved ]] || die "$saved is not a file that check-draft.sh save wrote"
[[ ! -e $folder && ! -L $folder ]] || die "$folder exists already: name a new folder"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# 1 and 7: the releases now are those saved, with this tag's draft.
releases_as_saved() { # <when>
  local now
  now=$(release_lines "$repository") || die "the releases of $repository cannot be read $1"
  awk -F '\t' -v tag="$tag" '$2 == tag && $1 == "draft" { found = 1; next } { print } END { exit !found }' \
    <<<"$now" >"$work/others" || die "$tag has no draft among the browser releases $1"
  cmp -s "$saved" "$work/others" ||
    die "the browser releases $1 are not those of $saved with this draft: one was published, removed or had its list replaced since the save. Remove the draft and its tag, and start again from the save"
}
releases_as_saved "at the start"

# 2: the run, and the commit it ran on.
github --fail-with-body --output "$work/run.json" "$api/repos/$repository/actions/runs/$run" ||
  die "the run $run of $repository cannot be read"
commit=$(json '
  const [path, tag] = args
  const ran = value.path === path && value.event === "push" && value.head_branch === tag
  if (!ran || value.status !== "completed" || value.conclusion !== "success") return undefined
  return /^[0-9a-f]{40}$/u.test(value.head_sha ?? "") ? value.head_sha : undefined
' "$workflow" "$tag" <"$work/run.json") ||
  die "the run $run is not a completed, passed run of $workflow on the push of $tag"
github --fail-with-body --output "$work/jobs.json" "$api/repos/$repository/actions/runs/$run/jobs?per_page=100" ||
  die "the jobs of the run $run cannot be read"
json '
  const jobs = value.jobs
  if (!Array.isArray(jobs) || jobs.length === 0 || value.total_count !== jobs.length) return undefined
  if (!jobs.every((job) => job.conclusion === "success")) return undefined
  return jobs.some((job) => job.name === args[0]) ? "" : undefined
' "$attest_job" <"$work/jobs.json" >/dev/null ||
  die "not every job of the run $run passed, \"$attest_job\" among them: a run whose attestation was skipped or failed is not published"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read"
[[ $named == "$commit" ]] || die "$tag names $named, not $commit, the commit the run $run ran on"

# 3: the draft and its files, each downloaded once.
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read"
json '
  const found = value.filter((release) => release.tag_name === args[0])
  if (found.length !== 1 || found[0].draft !== true) return undefined
  return (found[0].assets ?? []).map((asset) => asset.id + " " + asset.name).join("\n")
' "$tag" <"$work/releases.json" >"$work/assets" || die "$tag has no draft release, or more than one release"
mkdir -m 700 -- "$folder"
while read -r id name; do
  [[ -n ${id-} ]] || continue
  [[ $id =~ ^[0-9]+$ ]] || die "the draft names a file by an id that is no number"
  allowed_name "$name" || die "the draft holds $name, which a release run does not upload: remove the draft and its tag"
  [[ ! -e $folder/$name ]] || die "the draft holds two files named $name"
  github --fail --location --header "Accept: application/octet-stream" --output "$folder/$name" \
    "$api/repos/$repository/releases/assets/$id" || die "$name of the draft cannot be downloaded"
done <"$work/assets"
[[ -f $folder/release-list.json ]] || die "the draft holds no release-list.json, the signed list: it is not published unsigned"

# 4: SHA256SUMS and the archives.
shopt -s nullglob
archives=("$folder"/xrio-browser-*.tar.xz)
databases=("$folder"/*.mmdb.gz)
shopt -u nullglob
((${#archives[@]} > 0)) || die "the draft holds no archive"
((${#databases[@]} == 1)) || die "the draft holds ${#databases[@]} location databases (.mmdb.gz), not one"
[[ -f $folder/SHA256SUMS ]] || die "the draft holds no SHA256SUMS"
sed -E 's/^[0-9a-f]{64} [ *]//' "$folder/SHA256SUMS" | LC_ALL=C sort >"$work/summed"
printf '%s\n' "${archives[@]##*/}" | LC_ALL=C sort >"$work/archives"
cmp -s "$work/summed" "$work/archives" || die "SHA256SUMS does not name each archive of the draft and no other file"
(cd "$folder" && sha256sum --check --strict --quiet SHA256SUMS) || die "an archive does not match SHA256SUMS"

# 5: each archive's attestation.
for archive in "${archives[@]}"; do
  gh attestation verify "$archive" -R "$repository" --signer-workflow "$repository/$workflow" \
    --source-ref "refs/tags/$tag" --source-digest "$commit" >/dev/null ||
    die "${archive##*/} has no attestation of $workflow for $tag at $commit"
done

# 6: the signed list, as an Engine reads it.
earlier=$(awk -F '\t' '$1 != "draft" { print $1 "\t" $2 }' "$saved" | LC_ALL=C sort | tail -n 1 | cut -f 2)
earlier_at=()
[[ -z $earlier ]] || earlier_at=(--earlier-at "https://github.com/$repository/releases/download/$earlier/")
node "$root/packages/engine/scripts/check-release-list.ts" \
  --downloads-at "https://github.com/$repository/releases/download/$tag/" "${earlier_at[@]}" \
  "$folder/release-list.json" "${archives[@]}" "${databases[@]}" || die "release-list.json fails the list's check"

# 7: read again.
releases_as_saved "at the end"
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read at the end"
json '
  const found = value.filter((release) => release.tag_name === args[0])
  if (found.length !== 1 || found[0].draft !== true) return undefined
  return (found[0].assets ?? []).map((asset) => {
    const digest = typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(asset.digest) ? asset.digest.slice(7) : "none"
    return digest + "  " + asset.name
  }).join("\n")
' "$tag" <"$work/releases.json" | LC_ALL=C sort >"$work/kept" || die "$tag has no draft release at the end"
(cd "$folder" && sha256sum -- *) | LC_ALL=C sort >"$work/checked"
cmp -s "$work/kept" "$work/checked" ||
  die "the draft's files at the end, by the SHA-256 GitHub keeps for each, are not the files checked: one was replaced, added or removed"
named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read at the end"
[[ $named == "$commit" ]] || die "$tag names $named at the end, not $commit, the commit the run $run ran on"

echo "Every check passed. Publish the draft now, with nothing else first: gh release edit $tag -R $repository --draft=false"
