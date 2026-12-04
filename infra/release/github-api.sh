# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by the release scripts that talk to GitHub's REST API with curl,
# which the runner's image has, after they define die. GITHUB_API_URL names
# the API, as in GitHub Actions; by default https://api.github.com.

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

# Reads every page of the releases of <owner/name> once, drafts among them,
# which GitHub lists only to those who can write, and prints two lines:
# - "same" when <tag> has a release, draft or not; otherwise "pending
#   <the draft's tag>" when another browser tag has a draft; otherwise "none";
# - the newest published browser release, as "<tag> <the id of its
#   release-list.json, or none>", or nothing with none published.
# A browser tag starts with browser- and a digit, as the release workflow's
# trigger has them. Newest is by when it was published: GitHub's own latest
# release is a setting a person may leave off when publishing, and a draft
# or another tag's release is never one. Each list is written on the one
# published before it, so this is the list the next is written on.
browser_releases() { # <owner/name> [<tag>]
  local releases_page page found count state page_state newest
  releases_page=$(mktemp)
  page=1
  state=none
  newest=
  while :; do
    github --fail-with-body --output "$releases_page" "$api/repos/$1/releases?per_page=100&page=$page" || {
      rm -f "$releases_page"
      return 1
    }
    # The page's length; "same", "pending <tag>" or "none" for the page; then
    # each published browser release, as "<when published> <tag> <list's id>".
    found=$(json '
      if (!Array.isArray(value)) return undefined
      const [tag] = args
      const browser = value.filter((release) => /^browser-[0-9]/u.test(release.tag_name ?? ""))
      const same = tag !== "" && value.some((release) => release.tag_name === tag)
      const pending = browser.find((release) => release.draft === true)
      const state = same ? "same" : pending ? "pending " + pending.tag_name : "none"
      const lines = browser
        .filter((release) => release.draft === false && typeof release.published_at === "string")
        .map((release) => {
          const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
          return [release.published_at, release.tag_name, lists.length === 1 ? lists[0].id : "none"].join(" ")
        })
      return [value.length, state, ...lines].join("\n")
    ' "${2-}" <"$releases_page") || {
      rm -f "$releases_page"
      return 1
    }
    count=$(head -n 1 <<<"$found")
    page_state=$(sed -n 2p <<<"$found")
    [[ $state == same || $page_state == none ]] || state=$page_state
    newest=$(printf '%s\n%s\n' "$newest" "$(tail -n +3 <<<"$found")" | LC_ALL=C sort | tail -n 1)
    ((count == 100)) || break
    page=$((page + 1))
  done
  rm -f "$releases_page"
  echo "$state"
  [[ -z $newest ]] || echo "${newest#* }"
}
