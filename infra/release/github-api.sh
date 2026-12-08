# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by the release scripts that talk to GitHub's REST API with curl,
# which the runner's image has, after they define die and set pipefail,
# which the helpers that end in a pipeline need for a failed step to fail
# them. GITHUB_API_URL names the API, as in GitHub Actions; by default
# https://api.github.com.

# shellcheck source=nightly-date.sh
source "$(dirname "${BASH_SOURCE[0]}")/nightly-date.sh"

# shellcheck disable=SC2034 # read by the scripts that source this file
api=${GITHUB_API_URL:-https://api.github.com}

# Refuses to go on without GITHUB_TOKEN, or with a repository not written
# as <owner>/<name>.
github_needs() { # <owner/name>
  [[ -n ${GITHUB_TOKEN:-} ]] || die "GITHUB_TOKEN is not set"
  [[ $1 =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "$1 is not <owner>/<name>"
}

# curl with GITHUB_TOKEN's header read from its standard input, never as an
# argument, so that no process listing or log shows it; its other arguments
# as given, an Accept header among them where JSON is not what is wanted.
# curl sends the token's header to the host asked alone, not to another a
# redirect leads to.
github() {
  printf 'Authorization: Bearer %s\nX-GitHub-Api-Version: 2022-11-28\n' "$GITHUB_TOKEN" |
    curl --silent --show-error --header @- "$@"
}

# Reads the JSON on standard input as `value`, runs the JavaScript <body>
# with it and `args`, the arguments after <body>, and prints what the body
# returns; it fails when the body returns undefined or the text is not JSON.
# An answer of GitHub's is never given to node as an argument, which Linux
# refuses past 128 KiB.
json() { # <body> [<argument>...]
  node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const result = new Function("value", "args", process.argv[1])(JSON.parse(text), process.argv.slice(2))
      if (result === undefined) process.exit(1)
      console.log(result)
    })
  ' "$@"
}

# The field <name> of the JSON object on standard input, a string or a number.
field() { # <name>
  json 'const found = value[args[0]]; return typeof found === "string" || typeof found === "number" ? found : undefined' "$1"
}

# The commit the tag <tag> of <owner/name> names now, through each annotated
# tag's object where a tag names another, up to eight tag objects deep.
tag_commit() { # <owner/name> <tag>
  local answer kind sha objects
  answer=$(github --fail-with-body "$api/repos/$1/git/ref/tags/$2") || return 1
  # objects counts the tag objects read so far.
  for ((objects = 0; ; objects++)); do
    kind=$(json 'return value.object?.type' <<<"$answer") || return 1
    sha=$(json 'return value.object?.sha' <<<"$answer") || return 1
    case $kind in
      commit)
        echo "$sha"
        return 0
        ;;
      tag)
        ((objects < 8)) || return 1
        answer=$(github --fail-with-body "$api/repos/$1/git/tags/$sha") || return 1
        ;;
      *) return 1 ;;
    esac
  done
}

# Every page of the releases of <owner/name>, drafts among them, which
# GitHub lists only to those who can write, joined as one JSON array in
# <out>. Any read or write that fails fails it.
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

# Uploads <file> as <name> to the release whose upload address, as GitHub
# gives it with its {?name,label} template, is <uploads>, streamed rather
# than read whole into memory as --data-binary would.
upload_asset() { # <uploads> <file> <name>
  github --fail-with-body -X POST --header "Content-Type: application/octet-stream" --upload-file "$2" \
    "${1%%\{*}?name=$3" >/dev/null
}

# Makes a draft release of <tag> of <owner/name>, optionally a prerelease, whose text
# is the file <notes>, its final newlines left out, and prints three lines:
# its id, the address its files are uploaded to, as GitHub gives it with its
# {?name,label} template, and its address. It fails, saying why on standard
# error, where GitHub makes none, or makes one that is no draft, which a
# person must then unpublish by hand.
create_draft() { # <owner/name> <tag> <notes> [<prerelease: true|false>]
  local request release id uploads address
  # The request goes in a file: curl's standard input carries the token.
  request=$(mktemp) || return 1
  if ! node -e '
    const [tag, notes, prerelease] = process.argv.slice(1)
    const body = require("node:fs").readFileSync(notes, "utf8").replace(/\n+$/u, "")
    console.log(JSON.stringify({ tag_name: tag, name: tag, body, draft: true, prerelease: prerelease === "true" }))
  ' "$2" "$3" "${4:-false}" >"$request" || ! release=$(github --fail-with-body -X POST --data-binary "@$request" "$api/repos/$1/releases"); then
    rm -f "$request"
    echo "the draft of $2 cannot be made" >&2
    return 1
  fi
  rm -f "$request"
  id=$(field id <<<"$release") || { echo "GitHub's answer names no release" >&2; return 1; }
  [[ $id =~ ^[0-9]+$ ]] || { echo "GitHub's answer names the release $id, which is no release's id" >&2; return 1; }
  if ! json 'return value.draft === true ? "draft" : undefined' <<<"$release" >/dev/null; then
    echo "the release $id of $2 is not a draft: unpublish it by hand before anyone reads it" >&2
    return 1
  fi
  if [[ ${4:-false} == true ]] && ! json 'return value.prerelease === true ? "" : undefined' <<<"$release" >/dev/null; then
    echo "the draft of $2 is not marked as a prerelease: remove the draft $id" >&2
    return 1
  fi
  uploads=$(field upload_url <<<"$release") || { echo "GitHub's answer names no address for uploads" >&2; return 1; }
  address=$(field html_url <<<"$release") || { echo "GitHub's answer names no address" >&2; return 1; }
  printf '%s\n' "$id" "$uploads" "$address"
}

# The two browser tag forms that can write a release list. This pattern
# is used by the release tools. A malformed draft on a browser tag
# still holds a new browser draft back until a maintainer resolves it.
# A published release may also have been retagged after it served a list.
browser_tag_prefix='^browser-[0-9]'
browser_version_prefix='^browser-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)'
browser_release_pattern="${browser_version_prefix}(-[0-9]+)?$"
nightly_release_pattern="${browser_version_prefix}"'-next\.[0-9]{8}$'

# The channel of a nightly tag. Other tags use stable rules, which also
# report malformed stable tags instead of treating them as another channel.
browser_channel() { # <tag>
  if [[ $1 =~ $nightly_release_pattern ]]; then echo next; else echo stable; fi
}

browser_pattern() { # <channel>
  case $1 in
    stable) echo "$browser_release_pattern" ;;
    next) echo "$nightly_release_pattern" ;;
    *) return 1 ;;
  esac
}

# The version of four numbers a browser release's tag names in its channel.
browser_release_version() { # <tag> [<channel>]
  local pattern
  pattern=$(browser_pattern "${2:-stable}") || return 1
  [[ $1 =~ $pattern ]] || return 1
  local version=${BASH_REMATCH[1]}
  if [[ ${2:-stable} == next ]]; then valid_nightly_date "${1##*.}" || return 1; fi
  echo "$version"
}

# The signed and unsigned list assets use a channel-specific base name.
browser_list_name() { # <channel>
  if [[ $1 == next ]]; then echo release-list.next; else echo release-list; fi
}

# Browser releases in <releases>, in listing order: publication time or
# "draft", tag, release id, and each list asset's id and last change, as
# tab-separated fields. The asset identities let a saved listing detect
# a list replaced under the same tag. With tags given, consider only those.
browser_lines() { # <releases> [<tag>...]
  browser_channel_lines stable "$@"
}

browser_channel_lines() { # <channel> <releases> [<tag>...]
  local list
  list=$(browser_list_name "$1")
  json '
    const [channel, prefix, stablePattern, nightlyPattern, list, ...tags] = args
    const browserPrefix = new RegExp(prefix, "u")
    const stableTag = new RegExp(stablePattern, "u")
    const nightlyTag = new RegExp(nightlyPattern, "u")
    const lines = []
    for (const release of value) {
      const tag = release.tag_name ?? ""
      const draft = release.draft === true
      if (tags.length > 0 && !tags.includes(tag)) continue
      const published = release.draft === false && typeof release.published_at === "string"
        && /^[!-~]+$/u.test(release.published_at)
      if (!draft && !published) continue
      const prerelease = release.prerelease === true
      const validNightlyTag = nightlyTag.test(tag)
      // A damaged tag or the original release title can still identify a
      // retagged nightly prerelease. Its history must stop at that release.
      const nightly = prerelease && (validNightlyTag || (browserPrefix.test(tag) && tag.includes("-next"))
        || nightlyTag.test(release.name ?? ""))
      const assets = release.assets ?? []
      const hasList = (base) => assets.some((asset) => asset.name === base + ".json" || asset.name === base + ".unsigned.json")
      const stableList = hasList("release-list")
      const channelMatchesTag = prerelease ? validNightlyTag : stableTag.test(tag)
      if (!channelMatchesTag && stableList && hasList("release-list.next")) {
        console.error(tag + " holds list assets for both channels without a matching tag and prerelease flag")
        return undefined
      }
      if (nightly !== (channel === "next")) continue
      // A reserved stable list can keep a mistyped release visible to the
      // stable draft and predecessor checks.
      const browserTag = draft ? browserPrefix.test(tag) : tag.startsWith("browser-")
      if (!browserTag && !stableList && !nightly) continue
      const lists = assets.filter((asset) => asset.name === list + ".json")
      if (published && !Number.isSafeInteger(release.id)) return undefined
      lines.push([
        draft ? "draft" : release.published_at,
        tag,
        release.id,
        lists.map((asset) => asset.id + " " + asset.updated_at).join(",")
      ].join("\t"))
    }
    return lines.join("\n")
  ' "$1" "$browser_tag_prefix" "$browser_release_pattern" "$nightly_release_pattern" "$list" "${@:3}" <"$2"
}

# The tag of the first draft among browser_lines' lines in <lines>, or
# nothing with none.
pending_draft() { # <lines>
  awk -F '\t' '$1 == "draft" { print $2; exit }' "$1"
}

# The newest published browser row, or nothing with none. GitHub's UTC
# timestamps sort in publication order. The greater release id wins ties,
# regardless of the tag's version or whether GitHub calls it "latest".
newest_published() { # <lines>
  awk -F '\t' '$1 != "draft"' "$1" |
    LC_ALL=C sort -t $'\t' -k1,1 -k3,3n | tail -n 1
}

# Refuse to step back to an older release when the newest one was retagged.
release_predecessor() { # <lines> [<channel>]
  local newest tag
  newest=$(newest_published "$1") || return 1
  [[ -n $newest ]] || return 0
  IFS=$'\t' read -r _ tag _ <<<"$newest"
  if ! browser_release_version "$tag" "${2:-stable}" >/dev/null; then
    echo "$tag is not a valid browser release tag: restore the tag of the newest published browser release" >&2
    return 1
  fi
  echo "$newest"
}

# The list asset id of a browser row, or "none" unless there is exactly one.
list_asset_id() { # <asset identities>
  local id=${1%% *}
  if [[ $id =~ ^[0-9]+$ && $1 != *,* ]]; then echo "$id"; else echo none; fi
}

# The one release of <id> in the listing, as JSON.
release_by_id() { # <releases> <id>
  json '
    const found = value.filter((release) => String(release.id) === args[0])
    return found.length === 1 ? JSON.stringify(found[0]) : undefined
  ' "$2" <"$1"
}

# Reads every page of the releases of <owner/name> once, and prints two
# lines:
# - "same" when <tag> has a release, draft or not; otherwise "pending
#   <the draft's tag>" when another browser tag has a draft; otherwise "none";
# - the newest published browser release, as "<tag> <the id of its
#   release-list.json, or none>", or nothing with none published.
# With <newest>, writes the selected release's metadata from that same read
# so the caller can check its list without another request for metadata.
browser_releases() { # <owner/name> [<tag>] [<newest>] [<channel>]
  local folder same pending newest tag id list channel=${4:-stable}
  folder=$(mktemp -d) || return 1
  if ! all_releases "$1" "$folder/releases.json" || ! browser_channel_lines "$channel" "$folder/releases.json" >"$folder/lines" ||
    ! same=$(json 'return args[0] !== "" && value.some((release) => release.tag_name === args[0]) ? "same" : ""' "${2-}" <"$folder/releases.json") ||
    ! pending=$(pending_draft "$folder/lines") || ! newest=$(release_predecessor "$folder/lines" "$channel"); then
    rm -rf "$folder"
    return 1
  fi
  if [[ -n $newest ]]; then
    read -r _ tag id list <<<"$newest"
    if [[ -n ${3-} ]] && ! release_by_id "$folder/releases.json" "$id" >"$3"; then
      rm -rf "$folder"
      return 1
    fi
  fi
  rm -rf "$folder"
  if [[ -n $same ]]; then
    echo same
  elif [[ -n $pending ]]; then
    echo "pending $pending"
  else
    echo none
  fi
  [[ -z $newest ]] || echo "$tag $(list_asset_id "$list")"
}

# Whether the release on standard input, as GitHub gives one, is <id>,
# published and no draft, of the tag <tag>, a browser release's.
published_browser_release() { # <id> <tag>
  browser_release_version "$2" >/dev/null || return 1
  json '
    const [id, tag] = args
    const published = String(value.id) === id && value.draft === false && typeof value.published_at === "string"
    return published && value.tag_name === tag ? "" : undefined
  ' "$1" "$2" >/dev/null
}

# The release <id> of <owner/name>, read into <out>, where it is published,
# no draft, and still of <tag>; otherwise it says why on standard error and
# fails.
published_release() { # <owner/name> <id> <tag> <out>
  if ! github --fail-with-body --output "$4" "$api/repos/$1/releases/$2"; then
    echo "the release $2 cannot be read" >&2
    return 1
  fi
  if ! published_browser_release "$2" "$3" <"$4"; then
    echo "the release $2 is a draft, is not published, or is no longer of $3" >&2
    return 1
  fi
}

# Whether the tag <tag> of <owner/name> names <commit>, the commit of the run
# that made its release's files; otherwise it says why on standard error and
# fails.
tag_names() { # <owner/name> <tag> <commit>
  local named
  if ! named=$(tag_commit "$1" "$2"); then
    echo "the commit $2 names cannot be read" >&2
    return 1
  fi
  if [[ $named != "$3" ]]; then
    echo "$2 names $named, not $3, the commit of the run that made the release's files" >&2
    return 1
  fi
}

# How the release <id> of <tag> stands among the published browser releases
# of <owner/name>: "newest", or "newer <the newest's tag>". A release that
# is absent, a draft or no longer of <tag> fails this check.
release_standing() { # <owner/name> <id> <tag>
  local folder newest tag id
  folder=$(mktemp -d) || return 1
  if ! all_releases "$1" "$folder/releases.json" || ! browser_lines "$folder/releases.json" >"$folder/browser"; then
    rm -rf "$folder"
    echo "the releases of $1 cannot be read" >&2
    return 1
  fi
  if ! newest=$(release_predecessor "$folder/browser"); then
    rm -rf "$folder"
    return 1
  fi
  if ! awk -F '\t' -v id="$2" -v tag="$3" '$1 != "draft" && $2 == tag && $3 == id { found = 1 } END { exit !found }' "$folder/browser"; then
    rm -rf "$folder"
    echo "the release $2 is not a published release of $3 among the releases of $1" >&2
    return 1
  fi
  rm -rf "$folder"
  read -r _ tag id _ <<<"$newest"
  if [[ $id == "$2" ]]; then echo newest; else echo "newer $tag"; fi
}

# From the workflow run listing on standard input, the passed browser
# runs whose upload window and uploader account for all of the release's
# files. The caller also checks the commit or attempt it needs.
browser_runs_that_uploaded() { # <tag> <release>
  json '
    const [tag, release] = args
    const runs = value.workflow_runs
    const assets = JSON.parse(require("node:fs").readFileSync(release, "utf8")).assets ?? []
    if (!Array.isArray(runs) || runs.length !== value.total_count || !Array.isArray(assets)) return undefined
    return JSON.stringify(runs.filter((run) =>
      run.path === ".github/workflows/release.yml" && run.event === "push" && run.head_branch === tag
      && run.conclusion === "success" && typeof run.run_started_at === "string" && typeof run.updated_at === "string"
      && assets.length > 0 && assets.every((asset) =>
        asset.uploader?.login === "github-actions[bot]" && typeof asset.created_at === "string"
        && asset.created_at >= run.run_started_at && asset.created_at <= run.updated_at)
    ))
  ' "$1" "$2"
}

# The SHA-256 of the files of the release on standard input as GitHub gives
# them, each by its id, name, SHA-256 and size, their lines sorted as text so
# that the order GitHub lists them in does not change it: a file removed,
# added or replaced does.
assets_digest() {
  json '
    const assets = (value.assets ?? []).map((asset) => [asset.id, asset.name, asset.digest, asset.size].join(" "))
    const lines = assets.toSorted().join("\n")
    return require("node:crypto").createHash("sha256").update(lines).digest("hex")
  '
}

# The digest of a unique, nonempty uploaded asset of the release on stdin.
release_asset_sha256() { # <name>
  json '
    const matches = (value.assets ?? []).filter((asset) => asset.name === args[0])
    if (matches.length !== 1) return undefined
    const [asset] = matches
    return asset.state === "uploaded" && Number.isSafeInteger(asset.size) && asset.size > 0
      && typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(asset.digest)
      ? asset.digest.slice(7) : undefined
  ' "$1"
}

# Downloads the file <name> of the release in <release>, as GitHub gives
# one, to <out>: the one file of that name, of the SHA-256 GitHub keeps for
# it, which must be <sha256> where given, checked as downloaded. It prints
# that SHA-256, and otherwise says why on standard error and fails.
release_asset() { # <owner/name> <release> <name> <out> [<sha256>]
  local found id sha256 actual
  if ! found=$(json '
    const [name, wanted] = args
    const found = (value.assets ?? []).filter((asset) => asset.name === name)
    if (found.length !== 1 || !Number.isSafeInteger(found[0].id)) return undefined
    const digest = found[0].digest
    if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(digest)) return undefined
    return wanted === "" || digest === "sha256:" + wanted ? found[0].id + " " + digest.slice(7) : undefined
  ' "$3" "${5-}" <"$2"); then
    echo "the release holds no one $3 of the SHA-256 ${5:-GitHub keeps for it}" >&2
    return 1
  fi
  read -r id sha256 <<<"$found"
  if ! github --fail --location --header "Accept: application/octet-stream" --output "$4" \
    "$api/repos/$1/releases/assets/$id"; then
    echo "$3 of the release cannot be downloaded" >&2
    return 1
  fi
  if ! actual=$(sha256sum <"$4") || [[ ${actual%% *} != "$sha256" ]]; then
    echo "$3 of the release, as downloaded, is not the file GitHub keeps, by its SHA-256" >&2
    return 1
  fi
  echo "$sha256"
}

# The commit the branch release-list of <owner/name> is at, from which the
# Engine's release list is served, or "none" where there is no such branch.
list_branch() { # <owner/name>
  local answer
  # Every ref that starts so, as an array, empty with none: a 404 would not
  # tell a missing branch from a failed read.
  answer=$(github --fail-with-body "$api/repos/$1/git/matching-refs/heads/release-list") || return 1
  json '
    if (!Array.isArray(value)) return undefined
    const found = value.filter((ref) => ref.ref === "refs/heads/release-list")
    if (found.length === 0) return "none"
    const object = found[0].object
    return found.length === 1 && object?.type === "commit" && /^[0-9a-f]{40}$/u.test(object.sha ?? "") ? object.sha : undefined
  ' <<<"$answer"
}

# Read the served list at the commit returned by list_branch.
branch_list_at() { # <owner/name> <commit> <out>
  github --fail --header "Accept: application/vnd.github.raw+json" --output "$3" \
    "$api/repos/$1/contents/release-list.json?ref=$2"
}
