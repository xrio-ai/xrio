# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by the release scripts that talk to GitHub's REST API with curl,
# which the runner's image has, after they define die and set pipefail,
# which the helpers that end in a pipeline need for a failed step to fail
# them. GITHUB_API_URL names the API, as in GitHub Actions; by default
# https://api.github.com.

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

# Makes a draft release of <tag> of <owner/name>, no prerelease, whose text
# is the file <notes>, its final newlines left out, and prints three lines:
# its id, the address its files are uploaded to, as GitHub gives it with its
# {?name,label} template, and its address. It fails, saying why on standard
# error, where GitHub makes none, or makes one that is no draft, which a
# person must then unpublish by hand.
create_draft() { # <owner/name> <tag> <notes>
  local request release id uploads address
  # The request goes in a file: curl's standard input carries the token.
  request=$(mktemp) || return 1
  if ! node -e '
    const [tag, notes] = process.argv.slice(1)
    const body = require("node:fs").readFileSync(notes, "utf8").replace(/\n+$/u, "")
    console.log(JSON.stringify({ tag_name: tag, name: tag, body, draft: true, prerelease: false }))
  ' "$2" "$3" >"$request" || ! release=$(github --fail-with-body -X POST --data-binary "@$request" "$api/repos/$1/releases"); then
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
  uploads=$(field upload_url <<<"$release") || { echo "GitHub's answer names no address for uploads" >&2; return 1; }
  address=$(field html_url <<<"$release") || { echo "GitHub's answer names no address" >&2; return 1; }
  printf '%s\n' "$id" "$uploads" "$address"
}

# The browser releases of <releases>, as all_releases joins them, in its
# order, a line each, tab-separated: when it was published, or "draft"; its
# tag; and its release-list.json's id and last change, or nothing without
# one. A browser tag starts with browser- and a digit, as the release
# workflow's trigger has them. browser_tag is read as a JavaScript RegExp
# here and as a bash pattern in check-draft.sh, so it keeps to what both
# read alike.
browser_tag='^browser-[0-9]'
browser_lines() { # <releases>
  json '
    const browser = new RegExp(args[0], "u")
    return value.filter((release) => browser.test(release.tag_name ?? "")).map((release) => {
      const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
      return [
        release.draft === true ? "draft" : release.published_at,
        release.tag_name,
        lists.map((asset) => asset.id + " " + asset.updated_at).join(",")
      ].join("\t")
    }).join("\n")
  ' "$browser_tag" <"$1"
}

# The tag of the first draft among browser_lines' lines in <lines>, or
# nothing with none.
pending_draft() { # <lines>
  awk -F '\t' '$1 == "draft" { print $2; exit }' "$1"
}

# The newest published release among browser_lines' lines in <lines>, by
# when it was published, as "<tag> <the id of its release-list.json, or
# none>", or nothing with none published. A line with no time published is
# no published release's. The id is the first word of the release's one
# release-list.json: none without one, or with more than one, which
# browser_lines joins with commas.
newest_published() { # <lines>
  awk -F '\t' '$1 != "draft" && $1 != "" { split($3, list, " "); print $1, $2, ($3 == "" || index($3, ",") ? "none" : list[1]) }' "$1" |
    LC_ALL=C sort | tail -n 1 | cut -d ' ' -f 2-
}

# Reads every page of the releases of <owner/name> once, and prints two
# lines:
# - "same" when <tag> has a release, draft or not; otherwise "pending
#   <the draft's tag>" when another browser tag has a draft; otherwise "none";
# - the newest published browser release, as "<tag> <the id of its
#   release-list.json, or none>", or nothing with none published.
# Newest is by when it was published: GitHub's own latest release is a
# setting a person may leave off when publishing, and a draft or another
# tag's release is never one. Each list is written on the one published
# before it, so this is the list the next is written on. Each step that
# reads the releases or their lines fails it when it fails, so that a failed
# read is never taken for no release; the removal of its temporary folder
# after them is not checked.
browser_releases() { # <owner/name> [<tag>]
  local folder same pending newest
  folder=$(mktemp -d) || return 1
  if ! all_releases "$1" "$folder/releases.json" || ! browser_lines "$folder/releases.json" >"$folder/lines" ||
    ! same=$(json 'return args[0] !== "" && value.some((release) => release.tag_name === args[0]) ? "same" : ""' "${2-}" <"$folder/releases.json") ||
    ! pending=$(pending_draft "$folder/lines") || ! newest=$(newest_published "$folder/lines"); then
    rm -rf "$folder"
    return 1
  fi
  rm -rf "$folder"
  if [[ -n $same ]]; then
    echo same
  elif [[ -n $pending ]]; then
    echo "pending $pending"
  else
    echo none
  fi
  [[ -z $newest ]] || echo "$newest"
}

# The version of four numbers that <tag> names where it is of one of the two
# forms the release workflow starts on, browser-<version>, or
# browser-<version>-<n> for a later build of the same version; any other tag
# fails it. It is the one place that says which tag is a browser release's.
browser_release_version() { # <tag>
  [[ $1 =~ ^browser-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)(-[0-9]+)?$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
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
# of <owner/name>, from one listing of them: "newest" where it is the newest,
# by when it was published and then by id, or "newer <the newest's tag>"
# where another is. Only a tag browser_release_version takes counts: a
# release of another, whose own run refuses its tag, would otherwise stop
# every other release's run from writing. It fails, saying why on standard
# error, where the releases cannot be read, or where <id> is not a published
# release of <tag> among them.
release_standing() { # <owner/name> <id> <tag>
  local folder listed at id name newest
  folder=$(mktemp -d) || return 1
  # Each published release as "<when it was published> <id> <tag>", a tag
  # with no space or control character among them, as Git's refs have.
  if ! all_releases "$1" "$folder/releases.json" || ! listed=$(json '
    return value.filter((release) =>
      release.draft === false && typeof release.published_at === "string" && /^[!-~]+$/u.test(release.published_at)
      && Number.isSafeInteger(release.id) && typeof release.tag_name === "string" && /^[!-~]+$/u.test(release.tag_name)
    ).map((release) => [release.published_at, release.id, release.tag_name].join(" ")).join("\n")
  ' <"$folder/releases.json"); then
    rm -rf "$folder"
    echo "the releases of $1 cannot be read" >&2
    return 1
  fi
  while read -r at id name; do
    if [[ -n $name ]] && browser_release_version "$name" >/dev/null; then echo "$at $id $name"; fi
  done <<<"$listed" >"$folder/browser"
  # published_at is in the ISO 8601 form GitHub gives, in UTC, which sorts as
  # text; between two of one moment, the greater id is the newer.
  newest=$(LC_ALL=C sort -k1,1 -k2,2n "$folder/browser" | tail -n 1)
  if ! awk -v id="$2" -v tag="$3" '$2 == id && $3 == tag { found = 1 } END { exit !found }' "$folder/browser"; then
    rm -rf "$folder"
    echo "the release $2 is not a published release of $3 among the releases of $1" >&2
    return 1
  fi
  rm -rf "$folder"
  read -r at id name <<<"$newest"
  if [[ $id == "$2" ]]; then echo newest; else echo "newer $name"; fi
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

# Downloads the file <name> of the release in <release>, as GitHub gives
# one, to <out>: the one file of that name, of the SHA-256 GitHub keeps for
# it, which must be <sha256> where given, checked as downloaded. It prints
# that SHA-256, and otherwise says why on standard error and fails.
release_asset() { # <owner/name> <release> <name> <out> [<sha256>]
  local found id sha256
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
  if ! echo "$sha256  $4" | sha256sum --check --strict --status; then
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
