# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by the release scripts that talk to GitHub's REST API with curl,
# which the runner's image has. GITHUB_API_URL names the API, as in GitHub
# Actions; by default https://api.github.com.

# shellcheck disable=SC2034 # read by the scripts that source this file
api=${GITHUB_API_URL:-https://api.github.com}

# curl with GITHUB_TOKEN's header read from its standard input, never as an
# argument, so that no process listing or log shows it; its other arguments
# as given, an Accept header among them where JSON is not what is wanted.
# curl sends the token's header to the host asked alone, not to another a
# redirect leads to.
github() {
  printf 'Authorization: Bearer %s\nX-GitHub-Api-Version: 2022-11-28\n' "$GITHUB_TOKEN" |
    curl --silent --show-error --header @- "$@"
}

# The field <name> of the JSON object on standard input, which must be a
# string or a number.
field() {
  node -e '
    let text = ""
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const value = JSON.parse(text)[process.argv[1]]
      if (typeof value !== "string" && typeof value !== "number") process.exit(1)
      console.log(value)
    })
  ' "$1"
}
