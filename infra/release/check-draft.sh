#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a browser release's draft before a person publishes it, and ends 0
# only where they may:
#
#   GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>
#   GITHUB_TOKEN=... bash infra/release/check-draft.sh check <owner/name> <tag> <run> <saved> <folder>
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
# 3. <tag>'s release is a draft whose every file was uploaded by the
#    workflow's token during <run>, so that a draft made again under the
#    same tag and commit, by hand or by another run, is not taken for this
#    run's; it holds only the files a release run uploads and the signed
#    list, release-list.json, which are downloaded once, the location
#    database's credit among them, and its text gives the credit's line.
# 4. SHA256SUMS names each archive and no other file, and each archive
#    matches it.
# 5. GitHub's attestation of each archive verifies, made by the release
#    workflow for <tag> at the run's commit: without the commit, an archive
#    attested at another commit under the same tag would pass.
# 6. release-list.json passes the draft list's check (check-draft-list.ts in
#    this repository's packages/engine/scripts): read as an Engine of this
#    repository reads it, signing release-list.unsigned.json, the text the
#    list's writer wrote in the run, byte for byte, so that every field the
#    writer wrote is the one signed; its newest build the one the list's
#    writer writes from the archives and the location database; and the rest
#    of it the list of the newest published release in <saved>, which is
#    downloaded, or nothing with none published.
# 7. Read again, right before it ends, from one answer: the browser releases
#    are still <saved>'s with this draft; the draft is the same release, with
#    the same files by their ids, so that a draft made again with the same
#    bytes during the check is seen; its files, by the SHA-256 GitHub keeps
#    for each, are exactly the files checked; and its text is unchanged. Then
#    <tag> still names the run's commit.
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
# Who uploads a release run's files: the workflow's token.
uploader="github-actions[bot]"

# Every page of the releases of <owner/name>, drafts among them, joined as
# one JSON array in <out>. Any read or write that fails fails it.
all_releases() { # <owner/name> <out>
  local page_file page count
  page_file=$(mktemp) || return 1
  if ! echo '[]' >"$2"; then
    rm -f "$page_file"
    return 1
  fi
  for ((page = 1; ; page++)); do
    if ! github --fail-with-body --output "$page_file" "$api/repos/$1/releases?per_page=100&page=$page" ||
      ! count=$(json 'return Array.isArray(value) ? value.length : undefined' <"$page_file") ||
      ! json 'return JSON.stringify([...value, ...JSON.parse(require("node:fs").readFileSync(args[0], "utf8"))])' \
        "$page_file" <"$2" >"$2.next" ||
      ! mv -- "$2.next" "$2"; then
      rm -f "$page_file" "$2.next"
      return 1
    fi
    ((count == 100)) || break
  done
  rm -f "$page_file"
}

# The browser releases of <releases>, as all_releases joins them, sorted,
# into <out>, a line each, tab-separated: when it was published, or "draft";
# its tag; and its release-list.json's id and last change, or nothing
# without one. A browser tag starts with browser- and a digit, as the
# release workflow's trigger has them.
release_lines() { # <releases> <out>
  json '
    return value.filter((release) => /^browser-[0-9]/u.test(release.tag_name ?? "")).map((release) => {
      const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
      return [
        release.draft === true ? "draft" : release.published_at,
        release.tag_name,
        lists.map((asset) => asset.id + " " + asset.updated_at).join(",")
      ].join("\t")
    }).join("\n")
  ' <"$1" | awk 'NF' | LC_ALL=C sort >"$2"
}

# The one release of <tag> in <releases>, as all_releases joins them, which
# must be a draft, as JSON; it fails for none, more than one, or one
# published.
draft_of() { # <releases> <tag>
  json '
    const found = value.filter((release) => release.tag_name === args[0])
    return found.length === 1 && found[0].draft === true ? JSON.stringify(found[0]) : undefined
  ' "$2" <"$1"
}

# The release's id and each file's id and name, of the release on standard
# input as draft_of gives it, a line each, so that a release made again,
# or a file uploaded again, is told from the one checked by its id.
identity() {
  json '
    const assets = (value.assets ?? []).map((asset) => asset.id + " " + asset.name).toSorted()
    return ["release " + value.id, ...assets].join("\n")
  '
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
  (($# == 3)) || die "usage: GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>"
  repository=$2
  saved=$3
  github_needs "$repository"
  [[ ! -e $saved && ! -L $saved ]] || die "$saved exists already: name a new file"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  if ! all_releases "$repository" "$work/releases.json" || ! release_lines "$work/releases.json" "$work/lines"; then
    die "the releases of $repository cannot be read"
  fi
  pending=$(awk -F '\t' '$1 == "draft" { print $2; exit }' "$work/lines")
  [[ -z $pending ]] || die "$pending has a draft release not yet published or removed: the release run refuses while it waits"
  cp -- "$work/lines" "$saved" || die "$saved cannot be written"
  echo "Saved the browser releases of $repository to $saved: push the tag next"
  exit 0
fi

[[ ${1-} == check && $# == 6 ]] ||
  die "usage: GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>, or check <owner/name> <tag> <run> <saved> <folder>"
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

# 1 and 7: the releases of one answer, <releases>, are those saved, with
# this tag's draft.
as_saved() { # <releases> <when>
  release_lines "$1" "$work/lines" || die "the releases of $repository cannot be read $2"
  awk -F '\t' -v tag="$tag" '$2 == tag && $1 == "draft" { found = 1; next } { print } END { exit !found }' \
    "$work/lines" >"$work/others" || die "$tag has no draft among the browser releases $2"
  cmp -s "$saved" "$work/others" ||
    die "the browser releases $2 are not those of $saved with this draft: one was published, removed or had its list replaced since the save. Remove the draft and its tag, and start again from the save"
}
tag_on_run() { # <when>
  local named
  named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read $1"
  [[ $named == "$commit" ]] || die "$tag names $named $1, not $commit, the commit the run $run ran on"
}

all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read at the start"
as_saved "$work/releases.json" "at the start"

# 2: the run, the commit it ran on, and when it ran.
github --fail-with-body --output "$work/run.json" "$api/repos/$repository/actions/runs/$run" ||
  die "the run $run of $repository cannot be read"
ran=$(json '
  const [path, tag] = args
  const ran = value.path === path && value.event === "push" && value.head_branch === tag
  if (!ran || value.status !== "completed" || value.conclusion !== "success") return undefined
  const times = [value.run_started_at, value.updated_at]
  if (!/^[0-9a-f]{40}$/u.test(value.head_sha ?? "") || !times.every((time) => typeof time === "string")) return undefined
  return [value.head_sha, ...times].join(" ")
' "$workflow" "$tag" <"$work/run.json") ||
  die "the run $run is not a completed, passed run of $workflow on the push of $tag"
read -r commit started ended <<<"$ran"
github --fail-with-body --output "$work/jobs.json" "$api/repos/$repository/actions/runs/$run/jobs?per_page=100" ||
  die "the jobs of the run $run cannot be read"
json '
  const jobs = value.jobs
  if (!Array.isArray(jobs) || jobs.length === 0 || value.total_count !== jobs.length) return undefined
  if (!jobs.every((job) => job.conclusion === "success")) return undefined
  return jobs.some((job) => job.name === args[0]) ? "" : undefined
' "$attest_job" <"$work/jobs.json" >/dev/null ||
  die "not every job of the run $run passed, \"$attest_job\" among them: a run whose attestation was skipped or failed is not published"
tag_on_run "at the start"

# 3: the draft, each of its files uploaded by this run, and each downloaded once.
draft_of "$work/releases.json" "$tag" >"$work/draft.json" || die "$tag has no draft release, or more than one release"
json 'return value.body ?? ""' <"$work/draft.json" >"$work/body" || die "the draft's text cannot be read"
identity <"$work/draft.json" >"$work/identity" || die "the draft's ids cannot be read"
json '
  const [uploader, started, ended] = args
  const assets = value.assets ?? []
  const late = assets.find((asset) => asset.uploader?.login !== uploader || !(asset.created_at >= started && asset.created_at <= ended))
  if (late !== undefined) return "late " + late.name
  return assets.map((asset) => asset.id + " " + asset.name).join("\n")
' "$uploader" "$started" "$ended" <"$work/draft.json" >"$work/assets" || die "the draft's files cannot be read"
if [[ $(head -n 1 "$work/assets") == late\ * ]]; then
  die "the draft's $(sed 's/^late //' "$work/assets") was not uploaded by the run $run, between $started and $ended, by $uploader: remove the draft and its tag"
fi
mkdir -m 700 -- "$folder"
while read -r id name; do
  [[ -n ${id-} ]] || continue
  allowed_name "$name" || die "the draft holds $name, which a release run does not upload: remove the draft and its tag"
  github --fail --location --header "Accept: application/octet-stream" --output "$folder/$name" \
    "$api/repos/$repository/releases/assets/$id" || die "$name of the draft cannot be downloaded"
done <"$work/assets"
[[ -f $folder/release-list.json ]] || die "the draft holds no release-list.json, the signed list: it is not published unsigned"
[[ -f $folder/release-list.unsigned.json ]] ||
  die "the draft holds no release-list.unsigned.json, the text the list's writer wrote in the run, which the signed list must sign"
notice=$folder/LOCATION_DATABASE_NOTICE.txt
[[ -f $notice ]] || die "the draft holds no LOCATION_DATABASE_NOTICE.txt, the location database's credit"
credit=$(grep -m1 '^IP Geolocation by DB-IP' "$notice") || die "LOCATION_DATABASE_NOTICE.txt gives no line of DB-IP's credit"
grep -qF -- "$credit" "$work/body" || die "the draft's text does not give DB-IP's credit line: $credit"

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

# 6: the signed list, read as an Engine reads it, on the newest published release's list.
# <saved> is sorted, as as_saved held it at the start, so the last published line is the newest.
newest_line=$(awk -F '\t' '$1 != "draft" { line = $0 } END { print line }' "$saved") ||
  die "the newest published release in $saved cannot be read"
IFS=$'\t' read -r _ earlier list <<<"$newest_line" || true
earlier_list=()
if [[ -n ${earlier-} ]]; then
  [[ ${list-} =~ ^([0-9]+)\  ]] || die "$earlier, the newest published release, has no release-list.json: no list is written on it"
  github --fail --location --header "Accept: application/octet-stream" --output "$work/earlier-list.json" \
    "$api/repos/$repository/releases/assets/${BASH_REMATCH[1]}" || die "the release-list.json of $earlier cannot be downloaded"
  earlier_list=(--earlier "$work/earlier-list.json")
fi
platformed=()
for archive in "${archives[@]}"; do
  # allowed_name let in xrio-browser-<version>-<platform>.tar.xz alone, its version without a dash.
  name=${archive##*/}
  name=${name%.tar.xz}
  platformed+=("${name#xrio-browser-*-}=$archive")
done
node "$root/packages/engine/scripts/check-draft-list.ts" \
  --downloads-at "https://github.com/$repository/releases/download/$tag/" \
  --location-database "${databases[0]}" --unsigned "$folder/release-list.unsigned.json" \
  ${earlier_list[@]+"${earlier_list[@]}"} \
  "$folder/release-list.json" "${platformed[@]}" || die "release-list.json fails the draft list's check"

# 7: read again, from one answer.
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read at the end"
as_saved "$work/releases.json" "at the end"
draft_of "$work/releases.json" "$tag" >"$work/draft.json" || die "$tag has no draft release at the end"
identity <"$work/draft.json" | cmp -s - "$work/identity" ||
  die "the draft at the end is not the release checked, with the same files by their ids: it was made again, or a file uploaded again, during the check"
json '
  return (value.assets ?? []).map((asset) => {
    const digest = typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(asset.digest) ? asset.digest.slice(7) : "none"
    return digest + "  " + asset.name
  }).join("\n")
' <"$work/draft.json" | LC_ALL=C sort >"$work/kept" || die "the draft's files cannot be read at the end"
(cd "$folder" && sha256sum -- *) | LC_ALL=C sort >"$work/checked"
cmp -s "$work/kept" "$work/checked" ||
  die "the draft's files at the end, by the SHA-256 GitHub keeps for each, are not the files checked: one was replaced, added or removed"
json 'return value.body ?? ""' <"$work/draft.json" | cmp -s - "$work/body" || die "the draft's text changed during the check"
tag_on_run "at the end"

echo "Every check passed. Publish the draft now, with nothing else first: gh release edit $tag -R $repository --draft=false"
