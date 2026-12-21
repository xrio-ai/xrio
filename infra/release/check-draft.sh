#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a browser release's draft before a person publishes it. First run ancestry
# from current main. Run check from the exact commit it prints, then run
# ancestry again from current main immediately before publishing:
#
#   GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>
#   GITHUB_TOKEN=... bash infra/release/check-draft.sh check <owner/name> <tag> <run> <saved> <folder>
#   GITHUB_TOKEN=... bash infra/release/check-draft.sh ancestry <owner/name> <tag> <run>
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
#    and every job of it passed, the attestation's among them, but the jobs
#    of a platform, which are skipped when the release holds no archive of
#    it: the job that signs the macOS app, and the three of a Windows
#    archive, the one that signs its files, the one that bounds the wait for
#    that job's approval, and the one that checks the signed archive on
#    Windows; and <tag> names the commit it ran on.
# 3. <tag>'s release is a draft whose every file was uploaded by the
#    workflow's token during <run>, so that a draft made again under the
#    same tag and commit, by hand or by another run, is not taken for this
#    run's; it holds only the files a release run uploads and the signed
#    list, release-list.json. Each file is downloaded once and checked
#    against GitHub's SHA-256. The draft holds the location database's
#    credit and gives the credit's line in its text.
# 4. A macOS archive, of a platform darwin-<processor>, is in the draft
#    only if the job that signs the macOS app passed, and a Windows archive,
#    of a platform win32-<processor>, only if both of a Windows archive's
#    jobs passed, so that no draft holds an archive whose files are not
#    signed, or not checked on Windows once signed; and a draft of a run
#    whose Windows jobs ran holds a Windows archive. SHA256SUMS names each
#    browser archive, its notices and SPDX document, and the source parts.
#    The files match their checksums, the notices and SPDX match their
#    archives, and the parts assemble into a verified source archive.
# 5. GitHub's attestation of each browser archive and source part verifies, made by the release
#    workflow for <tag> at the run's commit: without the commit, an archive
#    attested at another commit under the same tag would pass.
# 6. release-list.json passes the draft list's check (check-draft-list.ts in
#    this repository's packages/engine/scripts): read as an Engine of this
#    repository reads it, signing release-list.unsigned.json, the text the
#    list's writer wrote in the run, byte for byte, so that every field the
#    writer wrote is the one signed; its newest build the one the list's
#    writer writes from the archives and the location database; and the rest
#    of it the list of the newest published release in <saved>, which is
#    downloaded and checked against GitHub's SHA-256, or nothing with none
#    published.
# 7. Each archive's Persona library passes this checkout's Engine, as it
#    loads the library of each build it starts (check-build-library.ts in
#    this repository's packages/engine/scripts): its xrio-build.json and
#    personas/, unpacked by tar given PATH alone, as xrio browser install
#    unpacks, into a folder of the check's own, never into <folder>. Nothing
#    else between packing and a user's update loads an archive's own library.
# 8. Read again, right before it ends, from one answer: the browser releases
#    are still <saved>'s with this draft; the draft is the same release, with
#    the same files by their ids, so that a draft made again with the same
#    bytes during the check is seen; its files, by the SHA-256 GitHub keeps
#    for each, are exactly the files checked; and its text is unchanged. Then
#    <tag> still names the run's commit, and the release-list branch still
#    serves the list checked in step 6.
#
# ancestry uses the same tag and run ID at both checks. It compares the
# run's commit with GitHub's main branch, checks the tag still names that
# commit, and prints the verified commit SHA. Using main's checker covers
# drafts made by older workflows. Private scratch rehearsals use the rehearsal
# checks and stay drafts.
# A change made after a check's last read and before publishing is not seen.
#
# Install the tagged checkout's packages (pnpm install) for the list's and
# the libraries' checks. The script needs curl, node, python3, sha256sum, tar,
# xz and gh. It gives gh the attestation token as GH_TOKEN, which gh takes first.
#
# The token for save and check must be able to push to the repository:
# GitHub lists draft releases only to those who can, so with any other
# token save would pass while another tag's draft waits, and check would
# find no draft. Save and check ask for the release notes of a tag
# (POST .../releases/generate-notes), which a fine-grained token gets only
# with the repository's Contents permission to write, and refuses a token
# GitHub answers 403 or 404. GitHub saves those notes nowhere and makes no
# tag for them, so the question makes nothing. A stated limit: for a classic
# token, GitHub's documentation does not say what that question needs. The
# case it would miss, a classic token of an account that can read the
# repository and not push to it, cannot publish a release, and the release
# run itself refuses while another tag's draft waits.
#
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
# shellcheck source=release-names.sh
source "$here/release-names.sh"

workflow=.github/workflows/release.yml
# The display names of the release workflow's job that attests the archives,
# and of its jobs of a platform: the one that signs the macOS app, and the
# three of a Windows archive, which sign its files, bound the wait for that
# job's approval and check the signed archive on a Windows runner.
attest_job="an attestation of each archive"
macos_job="the macOS app, signed"
windows_job="the Windows files, signed"
windows_verify_job="the Windows archive, verified on Windows"
windows_approval_job="the approval of the Windows signing, waited for a bounded time"
# Who uploads a release run's files: the workflow's token.
uploader="github-actions[bot]"

# The browser releases of <releases>, as browser_lines gives them, sorted,
# into <out>.
release_lines() { # <releases> <out>
  browser_lines "$1" | awk 'NF' | LC_ALL=C sort >"$2"
}

# The one release of <tag> in <releases>, as all_releases joins them, which
# must be a stable draft, as JSON.
draft_of() { # <releases> <tag>
  json '
    const found = value.filter((release) => release.tag_name === args[0])
    return found.length === 1 && found[0].draft === true && found[0].prerelease !== true
      ? JSON.stringify(found[0]) : undefined
  ' "$2" <"$1"
}

# The release's id, then each file's id and name, of the release on
# standard input as draft_of gives it, a line each, so that a release made
# again, or a file uploaded again, is told from the one checked by its id.
identity() {
  json '
    const assets = (value.assets ?? []).map((asset) => asset.id + " " + asset.name).toSorted()
    return ["release " + value.id, ...assets].join("\n")
  '
}

# The name of the tag whose release notes needs_push asks for. Whether a tag
# of that name exists does not matter: GitHub writes notes for an existing
# tag, and for a new one from the default branch, and makes nothing.
notes_tag=check-draft-push-probe

# Refuses a token that cannot push to <owner/name>, to which GitHub lists no
# draft release: it asks for the release notes of notes_tag, which a
# fine-grained token gets only with the repository's Contents permission to
# write. GitHub answers 403 or 404 to a token that cannot, and 403 too when a
# rate limit is hit, so a refusal gives the status and GitHub's own message
# rather than naming one cause. <work> holds the answers.
needs_push() { # <owner/name> <work>
  local status reason
  github --fail-with-body --output "$2/repository.json" "$api/repos/$1" || die "$1 cannot be read with GITHUB_TOKEN"
  json 'return typeof value.default_branch === "string" ? JSON.stringify({ tag_name: args[0], target_commitish: value.default_branch }) : undefined' \
    "$notes_tag" <"$2/repository.json" >"$2/notes-request.json" || die "$1 gives no default branch"
  status=$(github --output "$2/notes.json" --write-out '%{http_code}' -X POST --data-binary "@$2/notes-request.json" \
    "$api/repos/$1/releases/generate-notes") || die "GitHub cannot be asked whether GITHUB_TOKEN can push to $1"
  [[ $status != 200 ]] || return 0
  reason=$(json 'return typeof value.message === "string" ? value.message : undefined' <"$2/notes.json" 2>/dev/null) ||
    reason="no message"
  case $status in
    403 | 404)
      die "GitHub answered $status ($reason) to a request it grants only a token that can push to $1: GITHUB_TOKEN cannot push to it, and GitHub lists draft releases only to those who can, or a rate limit was hit"
      ;;
    *) die "GitHub answered $status ($reason) when asked whether GITHUB_TOKEN can push to $1" ;;
  esac
}

read_run() {
  local ran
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
}

tag_on_run() { # <when>
  local named
  named=$(tag_commit "$repository" "$tag") || die "the commit $tag names cannot be read $1"
  [[ $named == "$commit" ]] || die "$tag names $named $1, not $commit, the commit the run $run ran on"
}
tag_on_main() {
  # Use the full branch ref so a tag named main cannot be the comparison head.
  github --fail-with-body --output "$work/ancestry.json" \
    "$api/repos/$repository/compare/$commit...refs%2Fheads%2Fmain?per_page=1" ||
    die "cannot compare $commit with main in $repository"
  json '
    const [commit] = args
    const onMain = value.base_commit?.sha === commit && value.merge_base_commit?.sha === commit
      && (value.status === "ahead" || value.status === "identical")
    return onMain ? "" : undefined
  ' "$commit" <"$work/ancestry.json" >/dev/null ||
    die "$tag names $commit, which is not on main's history. Run the release from a commit on main."
}

if [[ ${1-} == ancestry ]]; then
  (($# == 4)) || die "usage: GITHUB_TOKEN=... bash infra/release/check-draft.sh ancestry <owner/name> <tag> <run>"
  repository=$2
  tag=$3
  run=$4
  github_needs "$repository"
  browser_release_version "$tag" >/dev/null || die "$tag is not a browser release's tag"
  [[ $run =~ ^[0-9]+$ ]] || die "$run is not a workflow run's id"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  read_run
  tag_on_main
  tag_on_run "after the ancestry check"
  echo "$tag still names $commit from run $run, and that commit is on main's history."
  exit 0
fi

if [[ ${1-} == save ]]; then
  (($# == 3)) || die "usage: GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>"
  repository=$2
  saved=$3
  github_needs "$repository"
  [[ ! -e $saved && ! -L $saved ]] || die "$saved exists already: name a new file"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  needs_push "$repository" "$work"
  if ! all_releases "$repository" "$work/releases.json" || ! release_lines "$work/releases.json" "$work/lines"; then
    die "the releases of $repository cannot be read"
  fi
  pending=$(pending_draft "$work/lines") || die "the releases of $repository cannot be read"
  [[ -z $pending ]] || die "$pending has a draft release not yet published or removed: the release run refuses while it waits"
  release_predecessor "$work/lines" >/dev/null || die "the previous browser release cannot be used"
  # The checker at an earlier release tag still expects this header.
  { printf '%s\n' 'channel stable' && cat "$work/lines"; } >"$saved" || die "$saved cannot be written"
  echo "Saved the browser releases of $repository to $saved: push the tag next"
  exit 0
fi

[[ ${1-} == check && $# == 6 ]] ||
  die "usage: GITHUB_TOKEN=... bash infra/release/check-draft.sh save <owner/name> <saved>, check <owner/name> <tag> <run> <saved> <folder>, or ancestry <owner/name> <tag> <run>"
repository=$2
tag=$3
run=$4
saved=$5
folder=$6
github_needs "$repository"
version=$(browser_release_version "$tag") || die "$tag is not a browser release's tag"
[[ $run =~ ^[0-9]+$ ]] || die "$run is not a workflow run's id"
[[ -f $saved && ! -L $saved ]] || die "$saved is not a file that check-draft.sh save wrote"
[[ ! -e $folder && ! -L $folder ]] || die "$folder exists already: name a new folder"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The earliest stable snapshots contained only the release lines.
sed '1{/^channel stable$/d;}' "$saved" >"$work/saved" || die "the snapshot $saved cannot be read"
needs_push "$repository" "$work"

# 1 and 8: the releases of one answer, <releases>, are those saved, with
# this tag's draft.
as_saved() { # <releases> <when>
  release_lines "$1" "$work/lines" || die "the releases of $repository cannot be read $2"
  awk -F '\t' -v tag="$tag" '$2 == tag && $1 == "draft" { found = 1; next } { print } END { exit !found }' \
    "$work/lines" >"$work/others" || die "$tag has no draft among the browser releases $2"
  cmp -s "$work/saved" "$work/others" ||
    die "the browser releases $2 are not those of $saved with this draft: one was published, removed or had its list replaced since the save. Remove the draft and its tag, and start again from the save"
}
all_releases "$repository" "$work/releases.json" || die "the releases of $repository cannot be read at the start"
as_saved "$work/releases.json" "at the start"

# 2: the run, the commit it ran on, and when it ran.
read_run
github --fail-with-body --output "$work/jobs.json" "$api/repos/$repository/actions/runs/$run/jobs?per_page=100" ||
  die "the jobs of the run $run cannot be read"
# Whether each job of a platform passed or was skipped, as step 4 reads them,
# in the order the arguments name them.
states=$(json '
  const [attest, ...platformed] = args
  const jobs = value.jobs
  if (!Array.isArray(jobs) || jobs.length === 0 || value.total_count !== jobs.length) return undefined
  const passed = (job) => job.conclusion === "success" || (platformed.includes(job.name) && job.conclusion === "skipped")
  if (!jobs.every(passed) || !jobs.some((job) => job.name === attest)) return undefined
  return platformed.map((name) => jobs.some((job) => job.name === name && job.conclusion === "success") ? "passed" : "skipped").join(" ")
' "$attest_job" "$macos_job" "$windows_job" "$windows_verify_job" "$windows_approval_job" <"$work/jobs.json") ||
  die "not every job of the run $run passed, \"$attest_job\" among them, but those of a platform, skipped when the release holds no archive of it (\"$macos_job\", \"$windows_job\", \"$windows_verify_job\" and \"$windows_approval_job\"): a run whose attestation was skipped or failed is not published"
read -r macos windows windows_verified _ <<<"$states"
tag_on_run "at the start"

# 3: the draft, each of its files uploaded by this run, and each downloaded once.
draft_of "$work/releases.json" "$tag" >"$work/draft.json" || die "$tag has no draft release, or more than one release"
json 'return value.body ?? ""' <"$work/draft.json" >"$work/body" || die "the draft's text cannot be read"
identity <"$work/draft.json" >"$work/identity" || die "the draft's ids cannot be read"
late=$(json '
  const [uploader, started, ended] = args
  const late = (value.assets ?? []).find((asset) => asset.uploader?.login !== uploader || !(asset.created_at >= started && asset.created_at <= ended))
  return late === undefined ? "" : late.name
' "$uploader" "$started" "$ended" <"$work/draft.json") || die "the draft's files cannot be read"
[[ -z $late ]] ||
  die "the draft's $late was not uploaded by the run $run, between $started and $ended, by $uploader: remove the draft and its tag"
mkdir -m 700 -- "$folder"
# Each file by its id and name, as identity lists them after the release's id.
{
  read -r _
  while read -r _ name; do
    allowed_name "$name" || die "the draft holds $name, which a release run does not upload: remove the draft and its tag"
    release_asset "$repository" "$work/draft.json" "$name" "$folder/$name" >/dev/null ||
      die "$name of the draft could not be verified and downloaded"
  done
} <"$work/identity"
[[ -f $folder/release-list.json ]] || die "the draft holds no release-list.json, the signed list: it is not published unsigned"
[[ -f $folder/release-list.unsigned.json ]] ||
  die "the draft holds no release-list.unsigned.json, the text the list's writer wrote in the run, which the signed list must sign"
notice=$folder/$notice_name
[[ -f $notice ]] || die "the draft holds no $notice_name, the location database's credit"
credit=$(grep -m1 '^IP Geolocation by DB-IP' "$notice") || die "$notice_name gives no line of DB-IP's credit"
grep -qF -- "$credit" "$work/body" || die "the draft's text does not give DB-IP's credit line: $credit"

# 4: SHA256SUMS and the archives, each with its platform, told by the names allowed_name let in.
archives=()
platformed=()
databases=()
for file in "$folder"/*; do
  if [[ ${file##*/} =~ $archive_name ]]; then
    archives+=("$file")
    platformed+=("${BASH_REMATCH[2]}=$file")
  elif [[ ${file##*/} =~ $database_name ]]; then
    databases+=("$file")
  fi
done
((${#archives[@]} > 0)) || die "the draft holds no archive"
for entry in "${platformed[@]}"; do
  [[ ${entry%%=*} != darwin-* || $macos == passed ]] ||
    die "the draft holds ${entry##*/}, a macOS archive, and the run's job \"$macos_job\" was skipped: its app is not signed"
  [[ ${entry%%=*} != win32-* || $windows == passed ]] ||
    die "the draft holds ${entry##*/}, a Windows archive, and the run's job \"$windows_job\" did not pass: its files are not signed"
  [[ ${entry%%=*} != win32-* || $windows_verified == passed ]] ||
    die "the draft holds ${entry##*/}, a Windows archive, and the run's job \"$windows_verify_job\" did not pass: the signed archive was not checked on Windows"
done
# A run whose Windows jobs ran signed a Windows archive and checked it on
# Windows, so its draft holds it: a draft without it lost the archive on the
# way, and its list and checksums, written without it, would agree with it.
[[ $windows != passed && $windows_verified != passed ]] || [[ " ${platformed[*]%%=*} " == *" win32-"* ]] ||
  die "at least one of the run's jobs \"$windows_job\" and \"$windows_verify_job\" passed for a Windows archive, and the draft holds none"
((${#databases[@]} == 1)) || die "the draft holds ${#databases[@]} location databases (.mmdb.gz), not one"
[[ -f $folder/SHA256SUMS ]] || die "the draft holds no SHA256SUMS"
bash "$here/check-release-compliance.sh" "$folder" "$version" || die "the draft's browser and compliance files fail their check"

# 5: an attestation of each browser archive and source part as the workflow gave it.
for file in "$folder"/*; do
  name=${file##*/}
  [[ $name =~ $archive_name || $name =~ $source_part_name ]] || continue
  # GH_TOKEN, which gh takes before GITHUB_TOKEN, as the token checked above,
  # so that one of the caller's own left in the shell is not the one used.
  GH_TOKEN=$GITHUB_TOKEN gh attestation verify "$file" -R "$repository" --signer-workflow "$repository/$workflow" \
    --source-ref "refs/tags/$tag" --source-digest "$commit" >/dev/null ||
    die "$name has no attestation of $workflow for $tag at $commit"
done

# 6: the signed list, based on the predecessor and keeping what the branch serves.
newest=$(release_predecessor "$work/saved") || die "the newest published release in $saved cannot be read"
earlier_list=()
if [[ -n $newest ]]; then
  read -r _ earlier earlier_id lists <<<"$newest"
  [[ $(list_asset_id "$lists") != none ]] ||
    die "$earlier, the newest published release, has no release-list.json: no list is written on it"
  release_by_id "$work/releases.json" "$earlier_id" >"$work/earlier.json" ||
    die "the release $earlier cannot be read"
  release_asset "$repository" "$work/earlier.json" release-list.json "$work/earlier-list.json" >/dev/null ||
    die "the release-list.json of $earlier could not be verified and downloaded"
  earlier_list=(--earlier "$work/earlier-list.json")
fi
branch=$(list_branch "$repository") || die "the release-list branch cannot be read"
if [[ $branch != none ]]; then
  branch_list_at "$repository" "$branch" "$work/branch-list.json" ||
    die "the list the release-list branch serves at $branch cannot be read"
  earlier_list+=(--branch "$work/branch-list.json")
fi
node "$root/packages/engine/scripts/check-draft-list.ts" \
  --downloads-at "https://github.com/$repository/releases/download/$tag/" \
  --location-database "${databases[0]}" --unsigned "$folder/release-list.unsigned.json" \
  ${earlier_list[@]+"${earlier_list[@]}"} \
  "$folder/release-list.json" "${platformed[@]}" || die "release-list.json fails the draft list's check"

# 7: each archive's library, loaded as this checkout's Engine loads it.
for archive in "${archives[@]}"; do
  # A template, which every mktemp takes, where -p is not in every one.
  unpacked=$(mktemp -d "$work/library.XXXXXX")
  # A path with a colon before its first slash, as a relative <folder>
  # named draft-05:00 gives, is a host's archive to GNU tar: from ./ on, no
  # colon comes before a slash.
  [[ $archive == /* ]] || archive=./$archive
  # PATH alone, so that no variable of the caller's, as TAR_OPTIONS, changes how it unpacks.
  env -i PATH="$PATH" tar -xf "$archive" -C "$unpacked" xrio-build.json personas 2>"$work/tar" ||
    die "${archive##*/} cannot be unpacked for its Persona library: $(<"$work/tar")"
  node "$root/packages/engine/scripts/check-build-library.ts" "$unpacked" >/dev/null 2>"$work/library" ||
    die "${archive##*/} carries a Persona library this checkout's Engine refuses: $(<"$work/library")"
  rm -rf -- "$unpacked"
done

# 8: read again, from one answer.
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
branch_now=$(list_branch "$repository") || die "the release-list branch cannot be read at the end"
[[ $branch_now == "$branch" ]] || die "the release-list branch changed during the check: run the check again"

# gh takes GH_TOKEN, then GITHUB_TOKEN, before its stored login, so a
# read-only token left in the shell would publish nothing: the command clears
# both and publishes with gh's stored login, and asks for no token on the
# command line, where a shell's history would keep it.
echo "The draft checks passed. From current main, run bash infra/release/check-draft.sh ancestry $repository $tag $run."
echo "After ancestry passes, publish the draft using gh's stored login: env -u GH_TOKEN -u GITHUB_TOKEN gh release edit $tag -R $repository --draft=false"
