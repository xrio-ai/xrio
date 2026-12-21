#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-draft.sh against fixtures/curl.sh and fixtures/gh.sh,
# stand-ins for curl and gh that answer as GitHub's REST API and
# `gh attestation verify` do and record each call, and stand-ins for mv,
# sort and awk that fail where a case asks. Nothing reaches the network.
# The script runs from a copy of this repository's layout whose draft list
# check is this repository's, trusting a key made by this test, since no
# test holds a private half of the keys a release trusts, and whose library
# check is this repository's own.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
# shellcheck source=fixtures/release-source.sh
source "$here/fixtures/release-source.sh"
repository=$(cd "$here/../.." && pwd)
# The names of a release's files, as check-draft.sh allows them.
# shellcheck source=release-names.sh
source "$here/release-names.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
tag=browser-150.0.7800.12
version=${tag#browser-}
earlier=browser-150.0.7800.11
commit=cccccccccccccccccccccccccccccccccccccccc
moved=dddddddddddddddddddddddddddddddddddddddd
archive=xrio-browser-150.0.7800.12-linux-x64.tar.xz
arm64=xrio-browser-150.0.7800.12-linux-arm64.tar.xz
database=dbip-city-lite-2026-12.mmdb.gz
credit="IP Geolocation by DB-IP (https://db-ip.com)"

fail() {
  echo "$*" >&2
  exit 1
}

# The repository's layout, as check-draft.sh finds the list's check from its own folder.
mkdir -p "$work/repo/infra/release" "$work/repo/packages/engine/scripts" "$work/bin"
ln -s "$here/check-draft.sh" "$here/check-release-compliance.sh" "$here/read-browser-archive.py" \
  "$here/earlier-list.sh" "$here/github-api.sh" "$here/release-names.sh" "$work/repo/infra/release/"
ln -s "$repository/browser" "$work/repo/"
# The draft list's check, as the script runs it from there: the same check,
# by this repository's code, trusting the test's key alone, FAKE_RELEASE_KEY,
# in place of the keys a release trusts.
cat >"$work/repo/packages/engine/scripts/check-draft-list.ts" <<'EOF'
// SPDX-License-Identifier: AGPL-3.0-only
import { pathToFileURL } from "node:url"
const at = (path) => pathToFileURL(`${process.env.FAKE_REPOSITORY}/packages/engine/${path}`).href
const { main } = await import(at("scripts/DraftListCheck.ts"))
const { trustedKey } = await import(at("src/ReleaseKeys.ts"))
const key = trustedKey(process.env.FAKE_RELEASE_KEY ?? "")
if (key._tag !== "Success") throw new Error(`FAKE_RELEASE_KEY: ${key.failure}`)
main([key.success])
EOF
sed 's|scripts/DraftListCheck.ts|scripts/check-predecessor-list.ts|' \
  "$work/repo/packages/engine/scripts/check-draft-list.ts" >"$work/repo/packages/engine/scripts/check-predecessor-list.ts"
ln -s "$repository/packages/engine/scripts/check-build-library.ts" "$work/repo/packages/engine/scripts/"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
cp "$here/fixtures/gh.sh" "$work/bin/gh"
chmod +x "$work/bin/curl" "$work/bin/gh"
# mv, sort and awk as the system's, each failing where FAKE_TOOL_FAILS names it.
bash "$here/fixtures/stand-ins.sh" "$work/bin" mv sort awk
# mktemp as one without -p or --tmpdir, which not every mktemp has, for every
# case, so that the check makes its temporary files with the forms every
# mktemp takes; any other call runs the system's, resolved here, before
# $work/bin is on PATH.
real_mktemp=$(command -v mktemp) || fail "no mktemp on PATH"
[[ $real_mktemp == /* && $real_mktemp != "$work/bin"/* ]] || fail "mktemp resolves to $real_mktemp"
# shellcheck disable=SC2016 # the stand-in's own expansions, not this shell's
printf '#!/usr/bin/env bash
for argument in "$@"; do
  if [[ $argument =~ ^-[A-Za-z]*p || $argument == --tmpdir* ]]; then
    echo "mktemp: illegal option -- p" >&2
    exit 1
  fi
done
exec %q "$@"
' \
  "$real_mktemp" >"$work/bin/mktemp"
chmod +x "$work/bin/mktemp"

# A key pair of the test's: the public half's 32 bytes in base64, and the private half.
key=$(node -e '
  const { generateKeyPairSync } = require("node:crypto")
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  require("node:fs").writeFileSync(process.argv[1], privateKey.export({ format: "pem", type: "pkcs8" }))
  console.log(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"))
' "$work/key.pem")

# The Persona schema the Engine's own library is in, which this
# repository's library check reads.
schema=$(node --input-type=module -e '
  const { pathToFileURL } = await import("node:url")
  const { ownPersonaSchema } = await import(pathToFileURL(process.argv[1] + "/packages/engine/test/BuildFolder.ts").href)
  console.log(await ownPersonaSchema())
' "$repository")

# The draft's files, as a release run uploads them, in $work/draft: the
# archive carries the Engine's own Persona library for its version, each
# entry as <library>, a JavaScript statement, changes it, or none where it
# is "none"; its xrio-build.json gives the library's Persona schema as
# <schema>, the Engine's own by default. With ALSO_ARM64 set, a second
# archive, $arm64, beside it, carries the Engine's library as that
# statement changes it.
draft_files() { # [<library>] [<schema>]
  rm -rf "$work/draft"
  mkdir "$work/draft"
  # As the packing tool and DB-IP make them, since the check reads each as the list's writer does.
  node --input-type=module -e '
    const { pathToFileURL } = await import("node:url")
    const [folder, archive, arm64, database, repository, change, personaSchema] = process.argv.slice(1)
    const files = await import(pathToFileURL(repository + "/packages/engine/test/ReleaseFiles.ts").href)
    const changed = (statement) => (entry) => {
      new Function("entry", statement)(entry)
      return entry
    }
    const version = "150.0.7800.12"
    const carried = change === "none" ? undefined : changed(change)
    files.archiveIn(folder, archive, { version, carried, personaSchema: Number(personaSchema), licenses: true })
    if (process.env.ALSO_ARM64 !== undefined) {
      files.archiveIn(folder, arm64, {
        version,
        carried: changed(process.env.ALSO_ARM64),
        machine: files.arm64, licenses: true,
        personaSchema: Number(personaSchema)
      })
    }
    files.databaseIn(folder, database)
  ' "$work/draft" "$archive" "$arm64" "$database" "$repository" "${1:-}" "${2:-$schema}"
  rm -rf "$work/draft"/*.tree
  printf 'The credit.\n%s.\n' "$credit" >"$work/draft/LOCATION_DATABASE_NOTICE.txt"
  (
    cd "$work/draft"
    for packed in xrio-browser-*.tar.xz; do
      tar -xOf "$packed" THIRD_PARTY_NOTICES.html >"${packed%.tar.xz}.notices.html"
      tar -xOf "$packed" xrio-browser.spdx.json >"${packed%.tar.xz}.spdx.json"
    done
    fixture_source_parts . "$version"
    sha256sum --binary -- xrio-browser-* >SHA256SUMS
  )
}

# Signs the list whose JSON is on standard input, and writes it as it is
# served to <out>: by the test's key, or as <signing> says, "unsigned", or
# "other", by a key the check does not trust.
sign() { # <out> [<signing>]
  node -e '
    const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } = require("node:crypto")
    const fs = require("node:fs")
    const [out, signing, keyFile] = process.argv.slice(1)
    const text = fs.readFileSync(0, "utf8")
    const privateKey = signing === "other" ? generateKeyPairSync("ed25519").privateKey : createPrivateKey(fs.readFileSync(keyFile))
    const raw = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url")
    const id = createHash("sha256").update(raw).digest("hex").slice(0, 16)
    const signatures = signing === "unsigned" ? [] : [{ key: id, signature: sign(null, Buffer.from(text), privateKey).toString("base64") }]
    fs.writeFileSync(out, JSON.stringify({ list: text, signatures }) + "\n")
  ' "$1" "${2:-signed}" "$work/key.pem"
}

# The list of the release published before, $work/earlier-list.json, as
# <change>, a JavaScript statement, leaves it.
earlier_list() { # [<change>]
  node -e '
    const base = "https://github.com/o/r/releases/download/" + process.argv[1] + "/"
    const list = {
      issuedAt: 1764000000000, note: "a field the Engine does not read",
      builds: [{
        version: "150.0.7800.11", security: false,
        downloads: { "linux-x64": {
          url: base + "xrio-browser-150.0.7800.11-linux-x64.tar.xz", sha256: "a".repeat(64), size: 1,
          executable: "chrome", build: "fedcba9876543210", personaSchema: 1
        } },
        locationDatabase: { url: base + "dbip-city-lite-2026-11.mmdb.gz", sha256: "b".repeat(64), size: 1, buildEpoch: 1761955200 }
      }]
    }
    new Function("list", process.argv[2])(list)
    console.log(JSON.stringify(list))
  ' "$earlier" "${1:-}" | sign "$work/earlier-list.json"
}

# Writes the draft's release-list.json, and release-list.unsigned.json, the
# text it signs: the earlier list, or none when <on>
# is "none", with a build added first that names each of the draft's
# archives, in the Engine's own Persona schema, and its database under the
# folder of <at>, a tag, issued later; signed as <signing>
# says (sign), after <change>, a JavaScript statement, changes it.
signed_list() { # <at> [<on>] [<signing>] [<change>]
  node -e '
    const { createHash } = require("node:crypto")
    const fs = require("node:fs")
    const [folder, database, at, on, change, earlierFile, schema, archiveName] = process.argv.slice(1)
    const base = "https://github.com/o/r/releases/download/" + at + "/"
    const file = (name) => {
      const bytes = fs.readFileSync(folder + "/" + name)
      return { url: base + name, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }
    }
    const downloads = Object.fromEntries(fs.readdirSync(folder).flatMap((name) => {
      // The name of an archive as check-draft.sh allows it, its platform the second capture.
      const platform = new RegExp(archiveName, "u").exec(name)?.[2]
      const record = { ...file(name), executable: "chrome", build: "0123456789abcdef", personaSchema: Number(schema) }
      return platform === undefined ? [] : [[platform, record]]
    }))
    const newest = {
      version: "150.0.7800.12", security: true, downloads,
      locationDatabase: { ...file(database), buildEpoch: 1759536000 }
    }
    const earlier = on === "none" ? { builds: [] } : JSON.parse(JSON.parse(fs.readFileSync(earlierFile, "utf8")).list)
    const list = { ...earlier, issuedAt: 1764900000000, builds: [newest, ...earlier.builds] }
    new Function("list", change)(list)
    console.log(JSON.stringify(list))
  ' "$work/draft" "$database" "$1" "${2:-earlier}" "${4:-}" "$work/earlier-list.json" "$schema" "$archive_name" >"$work/text"
  # The writer's text, as the run uploads it beside the signed list.
  head -c -1 "$work/text" >"$work/draft/release-list.unsigned.json"
  sign "$work/draft/release-list.json" "${3:-signed}" <"$work/draft/release-list.unsigned.json"
}

# The releases as GitHub lists them: <earlier>, published, with its list,
# unless R_PUBLISHED is "none", its list last changed at R_EARLIER_CHANGED;
# and, unless R_DRAFT is "none", this tag's draft, or R_DRAFT_TAG's, with the credit in its
# text, or R_BODY, holding each file of $work/draft, uploaded by the
# workflow's token during the run, by its SHA-256. R_REPLACED names a file
# whose SHA-256 is R_DIGEST instead; R_BY a file uploaded by someone else;
# R_LATE a file uploaded after the run ended; R_RELEASE_ID the release's
# id, 7 by default, and R_FIRST_ASSET its first file's, 1 by default.
releases() {
  node -e '
    const { createHash } = require("node:crypto")
    const fs = require("node:fs")
    const [folder, tag, earlier, credit] = process.argv.slice(1)
    const env = process.env
    const releases = []
    if (env.R_DRAFT !== "none") {
      const names = fs.readdirSync(folder).sort()
      releases.push({
        id: Number(env.R_RELEASE_ID ?? 7), tag_name: env.R_DRAFT_TAG ?? tag, draft: true, published_at: null,
        body: env.R_BODY ?? "The notes.\n" + credit + ".",
        assets: names.map((name, i) => ({
          id: i + Number(env.R_FIRST_ASSET ?? 1), name, updated_at: "2026-12-05T01:00:00Z",
          created_at: name === env.R_LATE ? "2026-12-05T03:00:00Z" : "2026-12-05T01:00:00Z",
          uploader: { login: name === env.R_BY ? "someone" : "github-actions[bot]" },
          digest: "sha256:" + (name === env.R_REPLACED ? env.R_DIGEST : createHash("sha256").update(fs.readFileSync(folder + "/" + name)).digest("hex"))
        }))
      })
    }
    if (env.R_PUBLISHED !== "none") {
      releases.push({
        id: 6, tag_name: env.R_EARLIER_TAG ?? earlier, draft: false, published_at: "2026-11-30T00:00:00Z",
        assets: [{
          id: 500, name: "release-list.json", updated_at: env.R_EARLIER_CHANGED ?? "2026-11-30T00:00:00Z",
          digest: "sha256:" + (fs.existsSync(folder + "/../earlier-list.json")
            ? createHash("sha256").update(fs.readFileSync(folder + "/../earlier-list.json")).digest("hex")
            : "0".repeat(64))
        }]
      })
    }
    releases.push({ tag_name: "v0.1.0", draft: false, published_at: "2026-12-01T00:00:00Z", assets: [] })
    console.log(JSON.stringify(releases))
  ' "$work/draft" "$tag" "$earlier" "$credit"
}

# The draft's files as the asset downloads give them, by their ids, as
# releases lists them, and the earlier list as its id, 500.
assets() {
  rm -rf "$work/assets"
  mkdir "$work/assets"
  local i=0 name
  while read -r name; do
    i=$((i + 1))
    cp "$work/draft/$name" "$work/assets/$i"
  done < <(find "$work/draft" -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort)
  if [[ -f $work/earlier-list.json ]]; then
    cp "$work/earlier-list.json" "$work/assets/500"
    if [[ ${TAMPER_EARLIER:-} == yes ]]; then printf ' \n' >>"$work/assets/500"; fi
  fi
}

run_json() { # <conclusion> [<head branch>] [<path>] [<event>]
  printf '{"path": "%s", "event": "%s", "head_branch": "%s", "status": "completed", "conclusion": "%s", "head_sha": "%s", "run_started_at": "2026-12-05T00:00:00Z", "updated_at": "2026-12-05T02:00:00Z"}' \
    "${3:-.github/workflows/release.yml}" "${4:-push}" "${2:-$tag}" "$1" "$commit"
}
draft_job='{"name": "the release'"'"'s files, uploaded to a draft release", "conclusion": "success"}'
jobs_json() { # <attestation's conclusion> [<draft job's conclusion>] [<total count>]
  printf '{"total_count": %s, "jobs": [{"name": "the release'"'"'s files, uploaded to a draft release", "conclusion": "%s"}, {"name": "an attestation of each archive", "conclusion": "%s"}]}' \
    "${3:-2}" "${2:-success}" "$1"
}
# The jobs of a run that held the job signing the macOS app, which ended <conclusion>.
macos_jobs_json() { # <conclusion>
  printf '{"total_count": 3, "jobs": [%s, {"name": "the macOS app, signed", "conclusion": "%s"}, {"name": "an attestation of each archive", "conclusion": "success"}]}' \
    "$draft_job" "$1"
}
# The jobs of a run that held the three jobs of a Windows archive: the one
# that signs its files, which ended <signing>, the one that checks the
# signed archive on Windows, which ended <check>, and the one that bounds the
# wait for the signing's approval, which ended <approval>, or as the signing
# did.
windows_jobs_json() { # <signing> <check> [<approval>]
  printf '{"total_count": 5, "jobs": [%s, {"name": "the Windows files, signed", "conclusion": "%s"}, {"name": "the Windows archive, verified on Windows", "conclusion": "%s"}, {"name": "the approval of the Windows signing, waited for a bounded time", "conclusion": "%s"}, {"name": "an attestation of each archive", "conclusion": "success"}]}' \
    "$draft_job" "$1" "$2" "${3:-$1}"
}

# The saved releases: <earlier> published, unless R_PUBLISHED is "none", before the tag.
save() {
  rm -f "$work/saved"
  rm -rf "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RELEASES=${FAKE_RELEASES:-$(R_DRAFT=none releases)} bash "$work/repo/infra/release/check-draft.sh" save o/r "$work/saved" \
    >"$work/stdout" 2>"$work/stderr"
}
# The check, with the draft as $work/draft holds it, unless FAKE_RELEASES is set.
# The download folder is $work/folder, or CHECK_FOLDER, a folder named
# relative to $work, where the check then runs.
run() {
  rm -rf "$work/log"
  mkdir "$work/log"
  if [[ ${1-} == ancestry ]]; then
    PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
      FAKE_RUN=${FAKE_RUN:-$(run_json success)} \
      bash "$work/repo/infra/release/check-draft.sh" ancestry o/r "$tag" 4242 >"$work/stdout" 2>"$work/stderr"
    return
  fi
  rm -rf "$work/folder"
  if [[ -n ${CHECK_FOLDER-} ]]; then rm -rf "${work:?}/$CHECK_FOLDER"; fi
  assets
  (cd "$work" && PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RELEASES=${FAKE_RELEASES:-$(releases)} FAKE_ASSETS_DIR=$work/assets FAKE_RELEASE_KEY=$key FAKE_REPOSITORY=$repository \
    FAKE_RUN=${FAKE_RUN:-$(run_json success)} FAKE_JOBS=${FAKE_JOBS:-$(jobs_json success)} \
    bash "$work/repo/infra/release/check-draft.sh" check o/r "$tag" 4242 "$work/saved" "${CHECK_FOLDER:-$work/folder}") \
    >"$work/stdout" 2>"$work/stderr"
}

draft_passes() {
  passes "$@"
  grep -qF "From current main, run bash infra/release/check-draft.sh ancestry o/r $tag 4242." "$work/stdout" ||
    fail "Passed without requiring the ancestry check: $1"
  grep -qF "After ancestry passes, publish the draft using gh's stored login: env -u GH_TOKEN -u GITHUB_TOKEN gh release edit $tag -R o/r --draft=false" \
    "$work/stdout" || fail "Passed without saying how to publish: $1"
}
draft_refused() {
  refused "$@"
  if grep -qF "The draft checks passed" "$work/stdout"; then fail "Said the draft checks passed: $2"; fi
}
# Run preparation on the same signed history that the draft check reads.
fetch_predecessor() {
  rm -f "$work/fetched.json"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token GITHUB_API_URL=https://api.example \
    FAKE_RELEASES=$(R_DRAFT=none releases) FAKE_ASSETS_DIR=$work/assets FAKE_RELEASE_KEY=$key FAKE_REPOSITORY=$repository \
    bash "$work/repo/infra/release/earlier-list.sh" o/r "$work/fetched.json" >"$work/stdout" 2>"$work/stderr"
}
# The releases as releases gives them, with <release>, JSON, added.
with_release() { # <release>
  node -e 'const releases = JSON.parse(process.argv[1]); releases.push(JSON.parse(process.argv[2])); console.log(JSON.stringify(releases))' \
    "$(releases)" "$1"
}

# The save: the browser releases, a line each, sorted; none for none.
draft_files
save || fail "The save was refused: $(<"$work/stderr")"
printf 'channel stable\n2026-11-30T00:00:00Z\t%s\t6\t500 2026-11-30T00:00:00Z\n' "$earlier" | cmp -s - "$work/saved" ||
  fail "The save did not write the published browser release alone, with its list's id and last change"
R_PUBLISHED=none save || fail "The save of no release was refused"
[[ $(<"$work/saved") == "channel stable" ]] || fail "The save of no release wrote release lines"
if FAKE_RELEASES=$(releases) save; then fail "The save went on while a browser tag's draft waits"; fi
grep -qF "$tag has a draft release not yet published or removed" "$work/stderr" || fail "The save's refusal of a draft is not said"
[[ ! -e $work/saved ]] || fail "The save refused a draft and wrote its file all the same"
if FAKE_RELEASES=$(R_DRAFT_TAG="$tag-2a" releases) save; then
  fail "The save went on while a mistyped browser draft waited"
fi
grep -qF "$tag-2a has a draft release not yet published or removed" "$work/stderr" ||
  fail "The mistyped draft was not named"
if R_EARLIER_TAG="$earlier-2a" save; then
  fail "The save went on after the published predecessor was retagged"
fi
grep -qF "$earlier-2a is not a valid browser release tag" "$work/stderr" ||
  fail "The retagged predecessor was not named"
[[ ! -e $work/saved ]] || fail "The save wrote a listing after refusing the retagged predecessor"
# A page that cannot be read, after a full first page, leaves no file.
hundred=$(node -e 'console.log(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ tag_name: "notes-" + i, draft: false }))))')
if FAKE_RELEASES=$hundred FAKE_PAGE_FAILS=2 save; then fail "The save went on without its second page"; fi
grep -qF "the releases of o/r cannot be read" "$work/stderr" || fail "A page that cannot be read was not said"
[[ ! -e $work/saved ]] || fail "A save without its second page wrote its file"
if FAKE_RELEASES='{"message": "not a list"}' save; then fail "The save went on with a page that is no list"; fi
[[ ! -e $work/saved ]] || fail "A save of a page that is no list wrote its file"
# A page that cannot be joined to those before it, or lines that cannot be
# sorted, leave no file.
for tool in mv sort; do
  if FAKE_TOOL_FAILS=$tool save; then fail "The save went on with a $tool that failed"; fi
  grep -qF "the releases of o/r cannot be read" "$work/stderr" || fail "A $tool that failed was not said"
  [[ ! -e $work/saved ]] || fail "A save with a $tool that failed wrote its file"
done
# A token that cannot push, to which GitHub lists no draft, so that the
# releases read as if none waited, is refused before they are read: GitHub
# answers its request for a tag's release notes 403 or 404.
for status in 403 404; do
  if FAKE_NOTES_STATUS=$status FAKE_RELEASES=$(R_DRAFT=none releases) save; then
    fail "The save went on with a token that cannot push ($status)"
  fi
  grep -qF "GitHub answered $status (Resource not accessible by personal access token) to a request it grants only a token that can push to o/r" \
    "$work/stderr" || fail "The save's refusal of a token that cannot push is not said, with GitHub's reason ($status)"
  [[ ! -e $work/saved ]] || fail "The save refused a token that cannot push and wrote its file all the same ($status)"
  [[ $(grep -c '^https://' "$work/log/calls") -eq 2 ]] || fail "The save read more than whether its token can push ($status)"
done
# Any other answer is no answer to whether the token can push; nor is no
# answer, nor a repository that gives no branch to ask on.
if FAKE_NOTES_STATUS=500 save; then fail "The save went on when GitHub answered 500"; fi
grep -qF "GitHub answered 500 (no message) when asked whether GITHUB_TOKEN can push to o/r" "$work/stderr" ||
  fail "The save's refusal of a 500 is not said"
if FAKE_NOTES_STATUS=fail save; then fail "The save went on when GitHub could not be asked"; fi
grep -qF "GitHub cannot be asked whether GITHUB_TOKEN can push to o/r" "$work/stderr" ||
  fail "The save's refusal when GitHub cannot be asked is not said"
if FAKE_NO_DEFAULT_BRANCH=1 save; then fail "The save went on with no default branch to ask on"; fi
grep -qF "o/r gives no default branch" "$work/stderr" || fail "The save's refusal of no default branch is not said"
[[ $(grep -c '^https://' "$work/log/calls") -eq 1 ]] || fail "The notes were asked for with no default branch"
: >"$work/other"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/check-draft.sh" save o/r "$work/other" 2>"$work/stderr"; then
  fail "The save wrote over a file"
fi

# A draft whose list is signed, written on the newest published release's,
# and names each of its files, passes; every attestation is asked for with
# the workflow, the tag and the run's commit.
save
# The tagged checker in older releases reads and requires this exact header.
IFS= read -r saved_channel <"$work/saved"
[[ $saved_channel == "channel stable" ]] || fail "An earlier checker would refuse the new snapshot"
earlier_list
signed_list "$tag"
# The initial ancestry check establishes which tagged commit can be run.
off_main="{\"status\":\"behind\",\"base_commit\":{\"sha\":\"$commit\"},\"merge_base_commit\":{\"sha\":\"$moved\"}}"
FAKE_MAIN_COMPARISON=$off_main refused "which is not on main's history" "a stable draft off main" ancestry
FAKE_MAIN_COMPARISON='{"status":"ahead"}' refused "which is not on main's history" "an incomplete comparison" ancestry
FAKE_MAIN_COMPARISON=unavailable refused "cannot compare $commit with main" "main's history cannot be read" ancestry
FAKE_RUN=$(run_json success "$tag-2") refused "is not a completed, passed run" "an ancestry check for another tag's run" ancestry
passes "a stable draft on an ancestor of main" ancestry
grep -qxF "https://api.example/repos/o/r/compare/$commit...refs%2Fheads%2Fmain?per_page=1" "$work/log/calls" ||
  fail "The run's commit was not compared with the main branch"
token_kept "an ancestry check that passed"
grep -qF "$tag still names $commit from run 4242" "$work/stdout" ||
  fail "The first ancestry check did not print the verified commit"

draft_passes "a draft that holds what the run made"
token_kept "a draft that passed" "$work/log/gh"
grep -qF -- "$archive -R o/r --signer-workflow o/r/.github/workflows/release.yml --source-ref refs/tags/$tag --source-digest $commit" \
  <<<"$(tr '\n' ' ' <"$work/log/gh")" ||
  fail "The attestation was not asked for with the workflow, the tag and the run's commit"
[[ $(wc -l <"$work/log/tag-reads") -eq 2 ]] || fail "The tag was not read at the start and at the end"
[[ $(grep -c 'releases?per_page=100&page=1$' "$work/log/calls") -eq 2 ]] ||
  fail "The releases were not read once at the start and once at the end"
grep -qF "releases/assets/500" "$work/log/calls" || fail "The earlier release's list was not downloaded"
[[ -f $work/folder/release-list.json && -f $work/folder/$archive ]] || fail "The draft's files were not left in the folder"
grep -qx 'https://api.example/repos/o/r/releases/generate-notes' "$work/log/calls" ||
  fail "The check did not ask whether its token can push"
node -e '
  const request = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  if (JSON.stringify(request) !== JSON.stringify({ tag_name: "check-draft-push-probe", target_commitish: "main" })) process.exit(1)
' "$work/log/notes-request.json" || fail "The notes were not asked for the probe's tag on the default branch"
[[ ! -e $work/folder/personas && ! -e $work/folder/xrio-build.json ]] || fail "The archive's library was unpacked into the folder"

tail -n +2 "$work/saved" >"$work/earliest-save"
mv "$work/earliest-save" "$work/saved"
draft_passes "a stable snapshot saved before the header was introduced"

# The final invocation uses the same tag and run after the files were
# checked. A moved tag must fail even while that run's commit is on main.
FAKE_TAG_SHAS=$moved refused "$tag names $moved after the ancestry check, not $commit" "a tag moved between ancestry checks" ancestry

# The served list remains evidence when GitHub's release listing no longer is.
branch_commit=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch_refs='[{"ref":"refs/heads/release-list","object":{"type":"commit","sha":"'$branch_commit'"}}]'
earlier_list 'list.builds[0].version = "150.0.7800.10"'
cp "$work/earlier-list.json" "$work/branch-list.json"
earlier_list
FAKE_REFS=$branch_refs FAKE_BRANCH_LIST=$work/branch-list.json draft_refused \
  "leaves out or changes a build already served by the release-list branch" \
  "a draft written on an older release after the latest release lost its identifying tag and assets"
if FAKE_REFS=$branch_refs FAKE_BRANCH_LIST=$work/branch-list.json fetch_predecessor; then
  fail "Preparation fetched an earlier list that leaves out a served build"
fi
grep -qF "leaves out or changes a build already served by the release-list branch" "$work/stderr" ||
  fail "Preparation did not say which list it could not use: $(<"$work/stderr")"
[[ ! -e $work/fetched.json ]] || fail "Preparation left a predecessor after refusing it"
FAKE_REFS=$branch_refs FAKE_BRANCH_LIST=$work/earlier-list.json fetch_predecessor ||
  fail "Preparation refused a predecessor that preserves the served build: $(<"$work/stderr")"
cmp -s "$work/earlier-list.json" "$work/fetched.json" || fail "Preparation fetched another list than the predecessor"
FAKE_REFS=$branch_refs FAKE_BRANCH_LIST=$work/earlier-list.json draft_passes "a draft that preserves the served list"
grep -qx "https://api.example/repos/o/r/contents/release-list.json?ref=$branch_commit" "$work/log/calls" ||
  fail "The served list was not read at the branch commit"
FAKE_REFS=$branch_refs FAKE_REFS_LATER=${branch_refs/"$branch_commit"/"$moved"} \
  FAKE_BRANCH_LIST=$work/earlier-list.json draft_refused "the release-list branch changed during the check" \
  "the release-list branch moves on the final read"
# A GH_TOKEN of the caller's own, which gh takes before GITHUB_TOKEN, is not
# the one the attestations are verified with.
GH_TOKEN=ghs_aTokenOfTheCallersShell0123456789 FAKE_GH_ACCEPTS=$token draft_passes "a GH_TOKEN left in the caller's shell"
token_kept "a GH_TOKEN left in the caller's shell" "$work/log/gh"
FAKE_RELEASES=$(R_REPLACED=release-list.json R_DIGEST="$(printf 'f%.0s' {1..64})" releases) \
  draft_refused "as downloaded, is not the file GitHub keeps" "a draft file whose download differs from its digest"

# A token that cannot push, to which GitHub lists no draft, is refused before
# anything else is read, with that reason rather than a draft not found.
for status in 403 404; do
  FAKE_NOTES_STATUS=$status FAKE_RELEASES=$(R_DRAFT=none releases) refused \
    "GitHub answered $status (Resource not accessible by personal access token) to a request it grants only a token that can push to o/r" \
    "a check with a token that cannot push ($status)"
  [[ $(grep -c '^https://' "$work/log/calls") -eq 2 ]] || fail "The check read more than whether its token can push ($status)"
done
# The first release: none published before it, and a list of its build alone.
R_PUBLISHED=none save
signed_list "$tag" none
FAKE_RELEASES=$(R_PUBLISHED=none releases) draft_passes "the first release"
signed_list "$tag"
FAKE_RELEASES=$(R_PUBLISHED=none releases) draft_refused "It holds builds before its newest" "a first release whose list holds an earlier build"

# 1: the releases as saved, and this tag's draft beside them.
save
FAKE_RELEASES=$(R_PUBLISHED=none releases) draft_refused "are not those of $work/saved with this draft" "the earlier release removed since the save"
FAKE_RELEASES=$(R_DRAFT=none releases) draft_refused "$tag has no draft among the browser releases at the start" "no draft"
[[ ! -e $work/folder ]] || fail "A folder was made for a draft that failed its first check"
R_PUBLISHED=none save
draft_refused "are not those of $work/saved with this draft" "a release published since the save"

# 2: the run, every job passed, and the tag on its commit.
save
FAKE_RUN=$(run_json failure) draft_refused "is not a completed, passed run" "a failed run"
FAKE_RUN=$(run_json success browser-150.0.7800.12-2) draft_refused "is not a completed, passed run" "a run of another tag"
FAKE_RUN=$(run_json success "$tag" .github/workflows/ci.yml) draft_refused "is not a completed, passed run" "a run of another workflow"
FAKE_RUN=$(run_json success "$tag" "" workflow_dispatch) draft_refused "is not a completed, passed run" "a run not of a tag's push"
FAKE_JOBS=$(jobs_json skipped) draft_refused "a run whose attestation was skipped or failed is not published" "a skipped attestation"
FAKE_JOBS=$(jobs_json success failure) draft_refused "not every job of the run 4242 passed" "a failed job"
FAKE_JOBS="{\"total_count\": 1, \"jobs\": [$draft_job]}" draft_refused "\"an attestation of each archive\" among them" "a run with no attestation job"
FAKE_JOBS=$(jobs_json success success 3) draft_refused "not every job of the run 4242 passed" "a run with more jobs than one page lists"
FAKE_JOBS=$(jobs_json success skipped) draft_refused "not every job of the run 4242 passed" "a skipped job other than the macOS app's"
FAKE_JOBS=$(macos_jobs_json failure) draft_refused "not every job of the run 4242 passed" "a failed signing of the macOS app"
FAKE_JOBS=$(macos_jobs_json cancelled) draft_refused "not every job of the run 4242 passed" "a cancelled signing of the macOS app"
FAKE_JOBS=$(macos_jobs_json skipped) draft_passes "the macOS app's signing skipped, with no macOS archive in the draft"
# A macOS archive is in the draft only from a run that signed its app.
darwin=xrio-browser-150.0.7800.12-darwin-arm64.tar.xz
cp "$work/draft/$archive" "$work/draft/$darwin"
FAKE_JOBS=$(macos_jobs_json skipped) draft_refused "the draft holds $darwin, a macOS archive, and the run's job \"the macOS app, signed\" was skipped" \
  "a macOS archive from a run that skipped its signing"
FAKE_JOBS=$(macos_jobs_json success) run || true
if grep -qF "a macOS archive, and the run's job" "$work/stderr"; then
  fail "A macOS archive from a run that signed its app is refused as unsigned"
fi
rm "$work/draft/$darwin"
# The Windows archive's two jobs: each is skipped when the release holds no
# Windows archive, and a failed or cancelled one fails the run.
FAKE_JOBS=$(windows_jobs_json failure skipped) draft_refused "not every job of the run 4242 passed" "a failed signing of the Windows files"
FAKE_JOBS=$(windows_jobs_json success failure) draft_refused "not every job of the run 4242 passed" "a failed check of the Windows archive"
FAKE_JOBS=$(windows_jobs_json success cancelled) draft_refused "not every job of the run 4242 passed" "a cancelled check of the Windows archive"
FAKE_JOBS=$(windows_jobs_json cancelled skipped failure) draft_refused "not every job of the run 4242 passed" \
  "a run whose Windows signing was not approved within the window, and was cancelled"
FAKE_JOBS=$(windows_jobs_json success success failure) draft_refused "not every job of the run 4242 passed" \
  "a failed wait for the Windows signing's approval"
FAKE_JOBS=$(windows_jobs_json skipped skipped) draft_passes "the Windows archive's jobs skipped, with no Windows archive in the draft"
FAKE_JOBS=$(windows_jobs_json success success) draft_refused \
  "at least one of the run's jobs \"the Windows files, signed\" and \"the Windows archive, verified on Windows\" passed for a Windows archive, and the draft holds none" \
  "a draft without the Windows archive its run signed and checked"
# A Windows archive is in the draft only from a run that signed its files and
# checked the signed archive on Windows.
windows=xrio-browser-150.0.7800.12-win32-x64.tar.xz
cp "$work/draft/$archive" "$work/draft/$windows"
FAKE_JOBS=$(windows_jobs_json skipped skipped) draft_refused \
  "the draft holds $windows, a Windows archive, and the run's job \"the Windows files, signed\" did not pass" \
  "a Windows archive from a run that skipped its signing"
FAKE_JOBS=$(windows_jobs_json success skipped) draft_refused \
  "the draft holds $windows, a Windows archive, and the run's job \"the Windows archive, verified on Windows\" did not pass" \
  "a Windows archive from a run that signed it and skipped its check on Windows"
# With both passed, the check goes past the Windows jobs to the archives'
# compliance files, which this stand-in Windows archive, a copy of the Linux
# one under another name, lacks.
FAKE_JOBS=$(windows_jobs_json success success) run && fail "A Windows archive without its compliance files passed"
grep -qF "the draft's browser and compliance files fail their check" "$work/stderr" ||
  fail "A Windows archive from a run that signed and checked it did not reach the compliance check: $(<"$work/stderr")"
rm "$work/draft/$windows"
FAKE_TAG_SHAS=$moved draft_refused "$tag names $moved at the start, not $commit, the commit the run 4242 ran on" "a tag moved after the run"

# 3: the draft's files, each uploaded by this run, and its text.
R_LATE=$archive draft_refused "the draft's $archive was not uploaded by the run 4242, between" \
  "a draft made again under the same tag and commit, checked with the earlier run"
R_BY=release-list.json draft_refused "the draft's release-list.json was not uploaded by the run 4242" "a file uploaded by someone else"
printf 'more' >"$work/draft/notes.sh"
draft_refused "the draft holds notes.sh, which a release run does not upload" "a file a release run does not upload"
rm "$work/draft/notes.sh"
rm "$work/draft/release-list.json"
draft_refused "the draft holds no release-list.json" "a draft without the signed list"
signed_list "$tag"
rm "$work/draft/LOCATION_DATABASE_NOTICE.txt"
draft_refused "the draft holds no LOCATION_DATABASE_NOTICE.txt" "a draft without the database's credit"
draft_files
signed_list "$tag"
R_BODY="The notes." draft_refused "the draft's text does not give DB-IP's credit line" "a draft whose text lost the credit"
printf 'The credit, without its line.\n' >"$work/draft/LOCATION_DATABASE_NOTICE.txt"
draft_refused "LOCATION_DATABASE_NOTICE.txt gives no line of DB-IP's credit" "a credit file without DB-IP's line"
draft_files
signed_list "$tag"
FAKE_RELEASES=$(node -e 'const r = JSON.parse(process.argv[1]); r.push({ ...r[0], id: 8 }); console.log(JSON.stringify(r))' "$(releases)") \
  draft_refused "$tag has no draft release, or more than one release" "two drafts of the tag"
FAKE_RELEASES=$(releases | sed 's/"draft":true/"draft":false/') draft_refused "$tag has no draft" "a release of the tag already published"

# 4: SHA256SUMS.
printf 'another archive' >"$work/draft/$archive"
draft_refused "a browser or compliance file does not match SHA256SUMS" "an archive SHA256SUMS does not match"
draft_files
printf 'x' >"$work/draft/xrio-browser-150.0.7800.12-linux-arm64.tar.xz"
signed_list "$tag"
draft_refused "missing or unexpected browser or compliance files" "an archive outside the expected file set"
draft_files
rm "$work/draft/SHA256SUMS"
signed_list "$tag"
draft_refused "the draft holds no SHA256SUMS" "no SHA256SUMS"
draft_files
printf 'x' >"$work/draft/other.mmdb.gz"
signed_list "$tag"
draft_refused "the draft holds 2 location databases" "two location databases"
draft_files
signed_list "$tag"
rm "$work/draft/$archive"
draft_refused "the draft holds no archive" "no archive"
draft_files
signed_list "$tag"
part=xrio-browser-$version.source.tar.xz.part
mv "$work/draft/${part}2" "$work/draft/${part}3"
draft_refused "${part}2 is missing or empty" "a gap in the source parts"
draft_files
signed_list "$tag"
rm "$work/draft/${part}2"
(cd "$work/draft" && sha256sum --binary -- xrio-browser-* >SHA256SUMS)
draft_refused "the Corresponding Source parts do not make a verified archive" "the final source part missing from the draft and sums"
draft_files
signed_list "$tag"
for license in notices.html spdx.json; do
  printf 'The wrong license file\n' >"$work/draft/${archive%.tar.xz}.$license"
  (cd "$work/draft" && sha256sum --binary -- xrio-browser-* >SHA256SUMS)
  draft_refused "the notices or SPDX document beside $archive differs from the archive" "a modified $license with a matching checksum"
  draft_files
  signed_list "$tag"
done

# 5: each archive's attestation.
FAKE_ATTEST_FAILS=$archive draft_refused "$archive has no attestation of .github/workflows/release.yml for $tag at $commit" \
  "an archive without its attestation"
cp "$work/draft/SHA256SUMS" "$work/attested-sums"
verified_source=$(cat "$work/draft/${part}1" "$work/draft/${part}2" | sha256sum)
FIXTURE_SOURCE='int main(void) { return 1; }' fixture_source_parts "$work/draft" "$version"
(cd "$work/draft" && sha256sum --binary -- xrio-browser-* >SHA256SUMS)
if bash "$here/check-release-compliance.sh" "$work/draft" "$version" "${verified_source%% *}" >"$work/proof" 2>&1; then
  fail "The private rehearsal accepted different source with matching SHA256SUMS"
fi
grep -qF "does not match the verified Corresponding Source checksum" "$work/proof" ||
  fail "The private rehearsal refused different source without identifying the build checksum mismatch"
FAKE_ATTEST_SUMS=$work/attested-sums draft_refused "has no attestation of .github/workflows/release.yml for $tag at $commit" \
  "different source with matching SHA256SUMS"
draft_files
signed_list "$tag"

# 6: the signed list, read as an Engine reads it, on the earlier list.
signed_list "$tag" earlier unsigned
draft_refused "its signature is refused: it is not signed" "an unsigned list"
signed_list "$tag" earlier other
draft_refused "it is signed by no key this release of xrio trusts" "a list signed by another key"
signed_list "$tag" earlier signed 'list.padding = "x".repeat(1024 * 1024)'
draft_refused "bytes long, past the 1048576 an Engine reads" "a list longer than an Engine reads"
# A retry's draft holding the list of a discarded draft of another tag, of
# the same files, is refused by its URLs, whatever its SHA-256s.
signed_list browser-150.0.7800.12-1
draft_refused "is not $archive of this release, but https://github.com/o/r/releases/download/browser-150.0.7800.12-1/" \
  "the list of a discarded draft, under its tag"
signed_list "$tag" earlier signed 'list.issuedAt = 1763000000000'
draft_refused "An Engine that kept the earlier list refuses it: it was issued at" "a list issued before the earlier one"
signed_list "$tag" earlier signed 'list.builds[1].security = true'
draft_refused "It is not the earlier list with one build added first" "a list whose earlier build was changed"
signed_list "$tag" earlier signed 'delete list.note'
draft_refused "It is not the earlier list with one build added first" "a list that left out a field of the earlier list"
signed_list "$tag" earlier signed '
  const build = list.builds[0]
  const archive = build.downloads["linux-x64"]
  build.downloads["linux-x64"] = { ...archive, ...build.locationDatabase, buildEpoch: undefined }
  build.locationDatabase = { ...build.locationDatabase, url: archive.url, sha256: archive.sha256, size: archive.size }
'
draft_refused "Its newest build's download for linux-x64 is not $archive of this release" "the archive's and the database's records swapped"
signed_list "$tag" earlier signed 'list.builds[0].downloads["linux-x64"].sha256 = "e".repeat(64)'
draft_refused "gives $archive other sha256 than the list's writer reads from the file" "a list naming another SHA-256"
# An executable the archive does not hold, which an Engine would fail to run once installed.
signed_list "$tag" earlier signed 'list.builds[0].downloads["linux-x64"].executable = "chrome-wrapper"'
draft_refused "gives $archive other executable than the list's writer reads from the file" "a list naming another executable"
# A predecessor in the saved file, and a list of the newest build alone, as a first release's.
signed_list "$tag" none
draft_refused "It is not the earlier list with one build added first" "a list of its build alone, with a release published before"
# The lookup of that release failing stops the check, rather than taking the list as a first release's.
FAKE_TOOL_FAILS=awk FAKE_TOOL_FAILS_ON='*/saved' draft_refused "the newest published release in $work/saved cannot be read" \
  "a list of its build alone, with the lookup of the release published before failing"
signed_list "$tag"
TAMPER_EARLIER=yes draft_refused "release-list.json of the release, as downloaded, is not the file GitHub keeps" \
  "a predecessor download with different bytes"
rm "$work/earlier-list.json"
draft_refused "the release-list.json of $earlier could not be verified and downloaded" "an earlier list that cannot be downloaded"
earlier_list
# The signed list says the build fixes no security issue, where the writer's text says it does.
signed_list "$tag" earlier signed 'list.builds[0].security = false'
node -e '
  const fs = require("node:fs")
  const list = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  list.builds[0].security = true
  fs.writeFileSync(process.argv[1], JSON.stringify(list))
' "$work/draft/release-list.unsigned.json"
draft_refused "The draft's list does not sign, byte for byte, the text the list's writer wrote in the run" \
  "a signed list that says another security than the writer's text"
signed_list "$tag"
rm "$work/draft/release-list.unsigned.json"
draft_refused "the draft holds no release-list.unsigned.json" "a draft without the writer's text"
signed_list "$tag"
earlier_list 'list.builds[0].version = "150.0.7800.10"'
draft_refused "It is not the earlier list with one build added first" "a list written on another list than the earlier release's"
earlier_list
FAKE_RELEASES=$(R_DRAFT=none releases | sed 's/"release-list.json","updated_at":"2026-11-30/"other.json","updated_at":"2026-11-30/') \
  save
FAKE_RELEASES=$(releases | sed 's/"release-list.json","updated_at":"2026-11-30/"other.json","updated_at":"2026-11-30/') \
  draft_refused "$earlier, the newest published release, has no release-list.json" "a newest published release without its list"
# Nor is one written on a newest published release with two files of that
# name, as earlier-list.sh refuses one.
two_lists() { # <releases JSON>
  node -e '
    const releases = JSON.parse(process.argv[1])
    for (const release of releases) if (release.tag_name === process.argv[2]) release.assets.push({ ...release.assets[0], id: 501 })
    console.log(JSON.stringify(releases))
  ' "$1" "$earlier"
}
FAKE_RELEASES=$(two_lists "$(R_DRAFT=none releases)") save
FAKE_RELEASES=$(two_lists "$(releases)") \
  draft_refused "$earlier, the newest published release, has no release-list.json" "a newest published release with two lists"
# A release that is no draft and has no time published is no published
# release's, so with no other published, a list of its build alone passes.
untimed() { # <releases JSON>
  node -e '
    const releases = JSON.parse(process.argv[1])
    for (const release of releases) if (release.tag_name === process.argv[2]) release.published_at = null
    console.log(JSON.stringify(releases))
  ' "$1" "$earlier"
}
FAKE_RELEASES=$(untimed "$(R_DRAFT=none releases)") save
signed_list "$tag" none
FAKE_RELEASES=$(untimed "$(releases)") draft_passes "a release with no time published as the only one not a draft"
save
signed_list "$tag"

# 7: each archive's library, loaded as this checkout's Engine loads it.
draft_files 'entry.device = { ...entry.device, browserVersion: "150.0.7800.13" }'
signed_list "$tag"
draft_refused "$archive carries a Persona library this checkout's Engine refuses: check-build-library: The Persona library " \
  "an archive whose library is for another version"
grep -qF "the device is for Chrome 150.0.7800.13, not 150.0.7800.12" "$work/stderr" ||
  fail "The refusal of a library for another version did not give the Engine's reason"
draft_files 'entry.laterField = true'
signed_list "$tag"
draft_refused "$archive carries a Persona library this checkout's Engine refuses: " "an archive whose library has a field this Engine does not know"
draft_files none
signed_list "$tag"
draft_refused "$archive cannot be unpacked for its Persona library: " "an archive with no library"
# A library in another Persona schema than this Engine reads, which the
# list says of the archive, is refused, not skipped: an Engine that reads it
# checks it.
other_schema=$((schema + 1))
draft_files "entry.device = { ...entry.device, schemaVersion: $other_schema }" "$other_schema"
signed_list "$tag" earlier signed "list.builds[0].downloads[\"linux-x64\"].personaSchema = $other_schema"
draft_refused "$archive carries a Persona library this checkout's Engine refuses: check-build-library: " \
  "an archive whose library is in another Persona schema"
grep -qF "xrio-build.json gives Persona schema $other_schema, and this Engine reads schema $schema: check it from a checkout whose Engine reads the archive's schema" \
  "$work/stderr" || fail "The refusal of a library in another schema did not name both schemas"
# Each archive is checked, not the first alone: $arm64, first by name, passes, and $archive is refused.
ALSO_ARM64='' draft_files 'entry.laterField = true'
signed_list "$tag"
draft_refused "$archive carries a Persona library this checkout's Engine refuses: " "a draft whose second archive's library is refused"
if grep -qF "$arm64" "$work/stderr"; then fail "The refusal of the second archive's library named the first"; fi
ALSO_ARM64='' draft_files
signed_list "$tag"
draft_passes "a draft of two archives, each library passing"
# A relative folder with a colon before its first slash, which GNU tar reads as a host's archive.
CHECK_FOLDER=draft-05:00 draft_passes "a draft downloaded into a relative folder with a colon"
# The caller's TAR_OPTIONS do not reach tar: with them, nothing would be unpacked.
draft_files
signed_list "$tag"
TAR_OPTIONS=--to-stdout draft_passes "a draft checked with TAR_OPTIONS set"

# 8: read again at the end, from one answer.
signed_list "$tag"
later=$(with_release '{"id": 9, "tag_name": "browser-150.0.7800.9", "draft": false, "published_at": "2026-12-04T00:00:00Z", "assets": []}')
FAKE_RELEASES_LATER=$later draft_refused "the browser releases at the end are not those of" "a release published during the check"
# The earlier release's list replaced only in the last answer.
FAKE_RELEASES_LATER=$(R_EARLIER_CHANGED=2026-12-05T01:30:00Z releases) \
  draft_refused "the browser releases at the end are not those of" "the earlier release's list replaced during the check"
FAKE_RELEASES_LATER=$(R_REPLACED=release-list.json R_DIGEST="$(printf 'f%.0s' {1..64})" releases) \
  draft_refused "the draft's files at the end, by the SHA-256 GitHub keeps for each, are not the files checked" \
  "the signed list replaced during the check"
FAKE_RELEASES_LATER=$(R_REPLACED=$archive R_DIGEST=none releases) draft_refused "are not the files checked" "a file GitHub keeps no SHA-256 for"
# A draft made again with the same files and text during the check, or one file uploaded again.
FAKE_RELEASES_LATER=$(R_RELEASE_ID=8 R_FIRST_ASSET=101 releases) \
  draft_refused "the draft at the end is not the release checked, with the same files by their ids" "a draft made again during the check"
FAKE_RELEASES_LATER=$(R_FIRST_ASSET=101 releases) \
  draft_refused "the draft at the end is not the release checked" "the draft's files uploaded again during the check"
FAKE_RELEASES_LATER=$(R_BODY="The notes. $credit. And a line more." releases) \
  draft_refused "the draft's text changed during the check" "the draft's text changed during the check"
FAKE_TAG_SHAS="$commit $moved" draft_refused "$tag names $moved at the end, not $commit" "a tag moved during the check"
token_kept "a tag moved during the check" "$work/log/gh"

# Arguments: a folder that exists, a run that is no id, no token.
rm -rf "$work/folder"
mkdir "$work/folder"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/check-draft.sh" check o/r "$tag" 4242 "$work/saved" "$work/folder" 2>"$work/stderr"; then
  fail "A folder that exists was used"
fi
grep -qF "exists already: name a new folder" "$work/stderr" || fail "A folder that exists was refused without saying so"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/check-draft.sh" check o/r "$tag" 42x "$work/saved" "$work/new" 2>"$work/stderr"; then
  fail "A run that is no id was used"
fi
grep -qF "42x is not a workflow run's id" "$work/stderr" || fail "A run that is no id was refused without saying so"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN='' bash "$here/check-draft.sh" save o/r "$work/new" 2>"$work/stderr"; then
  fail "No token was used"
fi
grep -qF "GITHUB_TOKEN is not set" "$work/stderr" || fail "No token was refused without saying so"

echo "check-draft.sh: every case passed"
