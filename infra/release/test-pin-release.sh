#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks pin-release.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does and records each call. Of the tags
# given, while private it takes the newest draft by when it was made, and,
# between two made at once, the greater id, downloading its list's text
# alone; while public the newest published release, by when it was
# published, downloading the signed list too; each time it writes that
# release, prints its tag, and passes over the releases of tags not given.
# It refuses, each saying why: no tag given; a line that is not a browser
# release's tag and a commit; no release of the kind it takes; a tag that
# names another commit; a list whose first build is another version, or
# has a file outside the release's folder of downloads, or below it; a list
# whose file is not of the SHA-256 GitHub keeps; and an <out> that exists.
# The token reaches curl on its standard input alone, and nothing printed
# holds it. Nothing reaches the network.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
commit=cccccccccccccccccccccccccccccccccccccccc

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin" "$work/assets"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"

# The list's text and the signed list of <tag>'s release, as the files <id>
# and <id + 1> under assets, the first build <version> unless another is
# given, its files at <folder>, by default the tag's own folder of downloads.
lists() { # <id> <tag> [<version>] [<folder>]
  node -e '
    const { writeFileSync } = require("node:fs")
    const [assets, id, tag, version, folder] = process.argv.slice(1)
    const at = folder || "https://github.com/o/r/releases/download/" + tag + "/"
    const download = { url: at + "xrio-browser-" + version + "-linux-x64.tar.xz", sha256: "a".repeat(64), size: 10,
      executable: "chrome", build: "0123456789abcdef", personaSchema: 1 }
    const database = { url: at + "dbip-city-lite.mmdb.gz", sha256: "c".repeat(64), size: 20, buildEpoch: 1764547200 }
    const channel = tag.includes("-next.") ? "next" : undefined
    const text = JSON.stringify({ issuedAt: 1, builds: [{ version, security: true, channel, downloads: { "linux-x64": download },
      locationDatabase: database }] })
    writeFileSync(assets + "/" + id, text)
    writeFileSync(assets + "/" + (Number(id) + 1), JSON.stringify({ list: text, signatures: [] }))
  ' "$work/assets" "$1" "$2" "${3:-150.0.7800.12}" "${4:-}"
}
# The release <id> of <tag> as GitHub lists it, its two lists the files <id>
# * 10 + 1 and + 2 under assets, each with the SHA-256 GitHub keeps.
release() { # <id> <tag> <draft> <made> [<published>]
  node -e '
    const { createHash } = require("node:crypto")
    const { readFileSync, writeFileSync } = require("node:fs")
    const [assets, id, tag, draft, made, published] = process.argv.slice(1)
    const uploaded = { state: "uploaded", created_at: "2026-12-01T00:15:00Z", uploader: { login: "github-actions[bot]" } }
    const asset = (name, number) => ({ ...uploaded, name, id: number,
      digest: "sha256:" + createHash("sha256").update(readFileSync(assets + "/" + number)).digest("hex") })
    const unsigned = id * 10 + 1
    const first = JSON.parse(readFileSync(assets + "/" + unsigned, "utf8")).builds[0]
    const downloads = [...Object.values(first.downloads), first.locationDatabase].map(({ url, sha256, size }, index) => ({
      ...uploaded, name: url.split("/").at(-1), digest: "sha256:" + sha256, size, id: unsigned + index + 2
    }))
    const parts = [1, 2].map((part) => ({
      ...uploaded, name: "xrio-browser-" + first.version + ".source.tar.xz.part" + part, size: 10,
      digest: "sha256:" + String(part).repeat(64), id: unsigned + 5 + part
    }))
    const sums = parts.map(({ name, digest }) => digest.slice(7) + " *" + name).join("\n") + "\n"
    writeFileSync(assets + "/" + (unsigned + 5), sums)
    const prerelease = tag.includes("-next.")
    const list = prerelease ? "release-list.next" : "release-list"
    console.log(JSON.stringify({ id: Number(id), tag_name: tag, draft: draft === "true", created_at: made, prerelease,
      published_at: published || null, assets: [asset(list + ".unsigned.json", unsigned),
        asset(list + ".json", unsigned + 1), ...downloads.slice(0, -1),
        asset("SHA256SUMS", unsigned + 5), ...parts, downloads.at(-1)] }))
  ' "$work/assets" "$@"
}
# The fixture's lists, each its tag's: two drafts' and two published
# releases', of 150's tags and 149's.
all_lists() {
  lists 111 browser-150.0.7800.12
  lists 121 browser-150.0.7800.12-2
  lists 131 browser-150.0.7800.12-3
  lists 91 browser-149.0.7700.5 149.0.7700.5
}
# The fixture's releases, with the lists under assets as they are now, and
# a release of xrio.
releases() {
  local entries=()
  entries+=("$(release 11 browser-150.0.7800.12 true 2026-12-01T00:00:00Z)")
  entries+=("$(release 12 browser-150.0.7800.12-2 true 2026-12-02T00:00:00Z)")
  entries+=("$(release 13 browser-150.0.7800.12-3 false 2026-11-28T00:00:00Z 2026-12-03T00:00:00Z)")
  entries+=("$(release 9 browser-149.0.7700.5 false 2026-12-04T00:00:00Z 2026-12-04T00:00:00Z)")
  entries+=('{"id": 20, "tag_name": "v0.1.0", "draft": true, "created_at": "2026-12-05T00:00:00Z", "assets": []}')
  local IFS=,
  FAKE_RELEASES="[${entries[*]}]"
  export FAKE_RELEASES
}
given="browser-150.0.7800.12 $commit
browser-150.0.7800.12-2 $commit
browser-150.0.7800.12-3 $commit"
run() { # <visibility> [<standard input>] [<nightly date>]
  rm -rf "$work/log" "$work/out"
  mkdir "$work/log"
  local runs jobs
  runs=$(node -e '
    const [head_sha, conclusion, nightly] = process.argv.slice(1)
    const tags = ["browser-150.0.7800.12", "browser-150.0.7800.12-2", "browser-150.0.7800.12-3"]
    if (nightly) tags.push(nightly)
    const workflow_runs = tags.map((head_branch) => ({ id: 1, run_attempt: 1, path: ".github/workflows/release.yml",
      head_branch, head_sha, conclusion, status: "completed", event: "push",
      run_started_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:30:00Z" }))
    console.log(JSON.stringify({ total_count: workflow_runs.length, workflow_runs }))
  ' "${RUN_COMMIT:-$commit}" "${RUN_CONCLUSION:-success}" "${NIGHTLY_TAG-}")
  jobs=$(node -e '
    const [attestation, upload] = process.argv.slice(1)
    console.log(JSON.stringify({ total_count: 3, jobs: [
      { name: "the signed list, uploaded to the draft release", conclusion: upload },
      { name: "the macOS app, signed", conclusion: "skipped" },
      { name: "an attestation of each archive", conclusion: attestation }
    ] }))
  ' "$([[ $1 == public ]] && echo success || echo skipped)" "${UPLOAD_CONCLUSION:-success}")
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSETS_DIR=$work/assets GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RUNS=$runs FAKE_JOBS=$jobs bash "$here/pin-release.sh" o/r "$1" "$work/out" "${@:3}" <<<"${2-$given}" >"$work/stdout" 2>"$work/stderr"
}
took() { # <the case> <tag> <release's id> <the files downloaded, by id>
  [[ $(<"$work/stdout") == "$2" ]] || fail "It printed $(<"$work/stdout"), not $2: $1"
  [[ $(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).id' "$work/out/release.json") == "$3" ]] ||
    fail "release.json is not the release $3: $1"
  [[ $(tr '\n' ' ' <"$work/log/downloaded") == "$4" ]] || fail "It downloaded $(tr '\n' ' ' <"$work/log/downloaded"), not $4: $1"
  cmp -s "$work/out/release-list.unsigned.json" "$work/assets/${4%% *}" || fail "The list's text is not the release's: $1"
}

all_lists
releases
passes "a private repository" private
took "a private repository" browser-150.0.7800.12-2 12 "121 126 "
[[ ! -e $work/out/release-list.json ]] || fail "The signed list was downloaded while private"
token_kept "a private repository"
passes "a public repository" public
took "a public repository" browser-150.0.7800.12-3 13 "131 132 136 "
cmp -s "$work/out/release-list.json" "$work/assets/132" || fail "The signed list is not the release's"
token_kept "a public repository"
passes "a draft of one tag alone" private "browser-150.0.7800.12 $commit"
took "a draft of one tag alone" browser-150.0.7800.12 11 "111 116 "
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[0].created_at = releases[1].created_at
  releases[0].id = 14; console.log(JSON.stringify(releases))' "$FAKE_RELEASES") passes "two drafts made at once" private
took "two drafts made at once" browser-150.0.7800.12 14 "111 116 "

refused "no browser release's commit has the browser inputs" "no tag given" private ""
refused "is not a browser release's tag and the commit" "a release of xrio's tag" private "v0.1.0 $commit"
refused "is not a browser release's tag and the commit" "a short commit" private "browser-150.0.7800.12 cccccccc"
refused "no published release of browser-150.0.7800.12" "a public repository with drafts alone" public "browser-150.0.7800.12 $commit"
refused "no draft of browser-149.0.7700.5" "a private repository with published releases alone" private "browser-149.0.7700.5 $commit"
FAKE_TAG_SHAS=dddddddddddddddddddddddddddddddddddddddd refused "browser-150.0.7800.12-2 was moved" "a tag moved" private
FAKE_TAG_SHAS="$commit dddddddddddddddddddddddddddddddddddddddd" refused "browser-150.0.7800.12-2 was moved" "a tag moved during the check" private
RUN_COMMIT=dddddddddddddddddddddddddddddddddddddddd refused "no completed, passed browser release run" "a moved tag whose run was at another commit" private
RUN_CONCLUSION=failure refused "no completed, passed browser release run" "a failed run" private
UPLOAD_CONCLUSION=skipped refused "not every required job" "the signed list upload was skipped" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets.splice(1, 1)
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "including release-list.json" "a draft without a signed list" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets.pop()
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "at the listed sizes and SHA-256s" "a draft missing the database" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets = releases[1].assets.filter(
  ({ name }) => !name.endsWith(".source.tar.xz.part2"))
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "source parts of" "a draft missing the last source part" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets[2].size += 1
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "at the listed sizes and SHA-256s" "an archive of a different size" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets[2].digest = "sha256:" + "b".repeat(64)
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "at the listed sizes and SHA-256s" "an archive of another digest" private
FAKE_RELEASES=$(node -e 'const releases = JSON.parse(process.argv[1]); releases[1].assets[0].created_at = "2026-12-02T00:00:00Z"
  console.log(JSON.stringify(releases))' "$FAKE_RELEASES") refused "uploaded all its files" "an asset replaced after the run" private

lists 121 browser-150.0.7800.12-2 150.0.7800.11
releases
refused "is not 150.0.7800.12 with its files" "a list of another version" private
lists 121 browser-150.0.7800.12-2 150.0.7800.12 https://github.com/o/r/releases/download/browser-150.0.7800.12/
releases
refused "with its files in that release's downloads" "a list whose files are in another release's folder" private
lists 121 browser-150.0.7800.12-2 150.0.7800.12 https://github.com/o/r/releases/download/browser-150.0.7800.12-2/below/
releases
refused "with its files in that release's downloads" "a list whose files are below the release's folder" private
all_lists
releases
printf 'x' >>"$work/assets/121"
refused "the list's text of browser-150.0.7800.12-2 cannot be downloaded" "a list of another SHA-256 than GitHub keeps" private
all_lists
rm -rf "$work/out" && mkdir "$work/out"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSETS_DIR=$work/assets GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
  bash "$here/pin-release.sh" o/r private "$work/out" <<<"$given" 2>"$work/stderr"; then
  fail "Not refused: an <out> that exists"
fi
grep -qF "cannot be made: name a new folder" "$work/stderr" || fail "Refused without saying why: an <out> that exists"
token_kept "the refusals"
night=20261208
nightly_tag=browser-150.0.7800.12-next.$night
lists 151 "$nightly_tag"
nightly=$(release 15 "$nightly_tag" false 2026-12-01T00:00:00Z 2026-12-02T00:00:00Z)
original=$FAKE_RELEASES
FAKE_RELEASES="[${original:1:-1},$nightly]" NIGHTLY_TAG=$nightly_tag \
  passes "a nightly package selects the published nightly list" public "$nightly_tag $commit" "$night"
took "a public nightly list" "$nightly_tag" 15 "151 152 156 "
NIGHTLY_TAG=$nightly_tag refused "is not a browser tag for 20261209" "a browser tag from the previous day" \
  public "$nightly_tag $commit" 20261209
FAKE_RELEASES="[${original:1:-1},$nightly]" refused "is not a browser release's tag and the commit it names" \
  "a stable package offered a nightly list" public "$nightly_tag $commit"
echo "pin-release.sh: every case passed"
