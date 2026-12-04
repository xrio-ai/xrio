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

# The commit the tag <tag> of <owner/name> names now, through an annotated
# tag's object where it is one.
tag_commit() { # <owner/name> <tag>
  local ref kind sha
  ref=$(github --fail-with-body "$api/repos/$1/git/ref/tags/$2") || return 1
  kind=$(json 'return value.object?.type' <<<"$ref") || return 1
  sha=$(json 'return value.object?.sha' <<<"$ref") || return 1
  if [[ $kind == tag ]]; then
    ref=$(github --fail-with-body "$api/repos/$1/git/tags/$sha") || return 1
    kind=$(json 'return value.object?.type' <<<"$ref") || return 1
    sha=$(json 'return value.object?.sha' <<<"$ref") || return 1
  fi
  [[ $kind == commit ]] || return 1
  echo "$sha"
}
