#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for curl, copied as curl first on PATH by
# test-open-release-pr.sh, that answers as GitHub's APIs do for the calls
# open-release-pr.sh makes on the repository o/r, keeping its one pull
# request in $FAKE_LOG/pull.json while it is open, and listing it only to a
# query whose base and head, decoded as GitHub decodes a query, are its own.
# It records each call's arguments in $FAKE_LOG/calls, after a line "--", and
# what it read from its standard input, the token's header, in
# $FAKE_LOG/input; each request's body in $FAKE_LOG/<what>-<n>.json, what
# being opened, patched, closed or graphql and n counting from 1; a pull
# request closed is no longer kept. Nothing reaches the network. It answers
# from:
# - FAKE_PULLS_FAIL, set when reading the open pull requests fails;
# - FAKE_MARK_READY, set when a person marks the pull request ready right
#   after the open pull requests are read, the answer listing it as it was;
# - FAKE_CLOSE, set when a person closes it right after that read;
# - FAKE_PATCH_FAIL, set when updating its title and description fails;
# - FAKE_OPEN, how GitHub answers a request to open a pull request: by
#   default it opens #12, draft as asked; "refused", as GitHub refuses when
#   the repository does not let GitHub Actions create pull requests; or
#   "invalid", as GitHub refuses a request it cannot take;
# - FAKE_GRAPHQL_ERROR, set when GitHub answers the request to make a pull
#   request a draft with an error.
set -euo pipefail
{
  echo "--"
  printf '%s\n' "$@"
} >>"$FAKE_LOG/calls"
{
  echo "--"
  cat
} >>"$FAKE_LOG/input"
method=GET
body=
output=
write_out=
fail_with_body=false
for ((i = 1; i <= $#; i++)); do
  j=$((i + 1))
  case ${!i} in
    -X) method=${!j} ;;
    --data-binary) body=${!j} ;;
    --output) output=${!j} ;;
    --write-out) write_out=${!j} ;;
    --fail-with-body) fail_with_body=true ;;
  esac
done
url=${!#}
pull=$FAKE_LOG/pull.json
# Answers <status> with the JSON on standard input, as curl writes it, and ends.
answer() { # <status>
  if [[ -n $output ]]; then cat >"$output"; else cat; fi
  [[ $write_out != '%{http_code}' ]] || printf '%s' "$1"
  if $fail_with_body && (($1 >= 400)); then exit 22; fi
  exit 0
}
# Keeps the request's body as <what>-<n>.json, n counting such requests.
keep() { # <what>
  local n=1
  while [[ -e $FAKE_LOG/$1-$n.json ]]; do n=$((n + 1)); done
  cp -- "${body#@}" "$FAKE_LOG/$1-$n.json"
}
# Sets the fields <script> returns, from the pull request `pull` and the request `request`.
change() { # <script>
  node -e '
    const { readFileSync, writeFileSync } = require("node:fs")
    const [file, request, script] = process.argv.slice(1)
    const pull = JSON.parse(readFileSync(file, "utf8"))
    const changed = { ...pull, ...new Function("pull", "request", script)(pull, JSON.parse(readFileSync(request, "utf8"))) }
    writeFileSync(file, JSON.stringify(changed) + "\n")
  ' "$pull" "${body#@}" "$1"
}

case "$method $url" in
  "GET https://api.example/repos/o/r/pulls?"*)
    [[ -z ${FAKE_PULLS_FAIL:-} ]] || answer 500 <<<'{"message": "Server Error"}'
    [[ -e $pull ]] || answer 200 <<<'[]'
    # shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
    listed=$(node -e '
      const { readFileSync } = require("node:fs")
      const query = new URLSearchParams(process.argv[1].split("?")[1])
      const pull = JSON.parse(readFileSync(process.argv[2], "utf8"))
      const listed = query.get("state") === "open" && pull.state === "open" && query.get("base") === pull.base.ref
        && query.get("head") === `o:${pull.head.ref}`
      console.log(listed ? `[${JSON.stringify(pull)}]` : "[]")
    ' "$url" "$pull")
    if [[ -n ${FAKE_MARK_READY:-}${FAKE_CLOSE:-} ]]; then
      node -e '
        const { readFileSync, writeFileSync } = require("node:fs")
        const pull = JSON.parse(readFileSync(process.argv[1], "utf8"))
        const changed = { ...pull, ...(process.argv[2] ? { draft: false } : {}), ...(process.argv[3] ? { state: "closed" } : {}) }
        writeFileSync(process.argv[1], JSON.stringify(changed) + "\n")
      ' "$pull" "${FAKE_MARK_READY:-}" "${FAKE_CLOSE:-}"
    fi
    answer 200 <<<"$listed"
    ;;
  "GET https://api.example/repos/o/r/pulls/12")
    [[ -e $pull ]] || answer 404 <<<'{"message": "Not Found"}'
    answer 200 <"$pull"
    ;;
  "POST https://api.example/repos/o/r/pulls")
    keep opened
    case ${FAKE_OPEN:-} in
      refused)
        answer 403 <<<'{"message": "GitHub Actions is not permitted to create or approve pull requests.", "status": "403"}'
        ;;
      invalid) answer 422 <<<'{"message": "Validation Failed", "status": "422"}' ;;
    esac
    echo '{}' >"$pull"
    change 'return { number: 12, node_id: "PR_twelve", state: "open", title: request.title, body: request.body,
      draft: request.draft, head: { ref: request.head }, base: { ref: request.base } }'
    answer 201 <"$pull"
    ;;
  "PATCH https://api.example/repos/o/r/pulls/12")
    if [[ $(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).state' "${body#@}") == closed ]]; then
      keep closed
      rm "$pull"
      answer 200 <<<'{"number": 12, "state": "closed"}'
    fi
    keep patched
    [[ -z ${FAKE_PATCH_FAIL:-} ]] || answer 502 <<<'{"message": "Server Error"}'
    change 'return { title: request.title, body: request.body }'
    answer 200 <"$pull"
    ;;
  "POST https://api.example/graphql")
    keep graphql
    [[ -z ${FAKE_GRAPHQL_ERROR:-} ]] ||
      answer 200 <<<'{"data": null, "errors": [{"message": "Resource not accessible by integration"}]}'
    change 'return request.variables.id === pull.node_id ? { draft: true } : {}'
    answer 200 <<<"$(node -e 'console.log(JSON.stringify({ data: { convertPullRequestToDraft: { pullRequest: {
      isDraft: JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).draft } } } }))' "$pull")"
    ;;
  *)
    echo "the stand-in has no answer for $method $url" >&2
    exit 2
    ;;
esac
