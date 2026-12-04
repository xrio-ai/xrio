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
# tag's object where a tag names another, up to eight deep.
tag_commit() { # <owner/name> <tag>
  local answer kind sha depth
  answer=$(github --fail-with-body "$api/repos/$1/git/ref/tags/$2") || return 1
  for ((depth = 0; depth < 8; depth++)); do
    kind=$(json 'return value.object?.type' <<<"$answer") || return 1
    sha=$(json 'return value.object?.sha' <<<"$answer") || return 1
    case $kind in
      commit)
        echo "$sha"
        return 0
        ;;
      tag) answer=$(github --fail-with-body "$api/repos/$1/git/tags/$sha") || return 1 ;;
      *) return 1 ;;
    esac
  done
  return 1
}

# The newest published release of a browser tag, read from every page of
# the releases, as "<tag> <the id of its release-list.json, or none>";
# nothing with none published. Newest is by when it was published: GitHub's
# own latest release is a setting a person may leave off when publishing,
# and a draft or another tag's release is never one. Each list is written
# on the one published before it, so this is the list the next is written on.
newest_browser_release() { # <owner/name>
  local answers page found count newest
  answers=$(mktemp)
  page=1
  newest=
  while :; do
    github --fail-with-body --output "$answers" "$api/repos/$1/releases?per_page=100&page=$page" || {
      rm -f "$answers"
      return 1
    }
    # The page's length, then its newest published browser release, if any,
    # as "<when published> <tag> <list's id>".
    found=$(json '
      if (!Array.isArray(value)) return undefined
      const published = value.filter((release) =>
        release.draft === false && typeof release.published_at === "string"
        && /^browser-[0-9]/u.test(release.tag_name ?? "")
      )
      const lines = published.map((release) => {
        const lists = (release.assets ?? []).filter((asset) => asset.name === "release-list.json")
        return [release.published_at, release.tag_name, lists.length === 1 ? lists[0].id : "none"].join(" ")
      })
      return [value.length, ...lines].join("\n")
    ' <"$answers") || {
      rm -f "$answers"
      return 1
    }
    count=$(head -n 1 <<<"$found")
    newest=$(printf '%s\n%s\n' "$newest" "$(tail -n +2 <<<"$found")" | LC_ALL=C sort | tail -n 1)
    ((count == 100)) || break
    page=$((page + 1))
  done
  rm -f "$answers"
  [[ -z $newest ]] || echo "${newest#* }"
}
