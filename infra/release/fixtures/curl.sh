#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for curl, copied as curl first on PATH by the tests of this
# folder, that answers as GitHub's REST API does for the calls the release
# scripts make and records each: its arguments in $FAKE_LOG/calls, one per
# line, and what it read from its standard input in $FAKE_LOG/input, each
# call's after a line "--". Nothing reaches the network. It answers from:
# - FAKE_NOTES_STATUS, the status of a request for a release's notes, as
#   GitHub answers a token that can push, 200 by default, or one that
#   cannot, 403 or 404, with its message, a 5xx with a text that is no
#   JSON, or "fail" for curl failing to connect; curl prints it for
#   --write-out '%{http_code}'; the repository o/r gives main as its default
#   branch, or none with FAKE_NO_DEFAULT_BRANCH set; the request, read
#   from the file --data-binary names, is kept in $FAKE_LOG/notes-request.json;
# - FAKE_RELEASES, the first page of releases, [] by default, or from
#   FAKE_RELEASES_DIR, whose page-<n>.json is page n, [] where there is none;
#   FAKE_RELEASES_LATER, when set, the first page once a draft is made or a
#   release's file downloaded, as when a release is published or its list
#   replaced during the upload or the draft's check;
#   FAKE_PAGES_FAIL, set when asking for a page fails, or "later" when it
#   fails only once a draft is made or a file downloaded;
#   FAKE_PAGE_FAILS, the number of the one page whose read fails;
# - FAKE_DRAFT, whether the release it makes is a draft, true by default,
#   and FAKE_DRAFT_ID, its id as JSON, 7 by default;
# - FAKE_FAILS, a file whose upload fails;
# - FAKE_TAG_SHAS, the commits the tag names at each read in turn, the last
#   from then on, and FAKE_TAG_ANNOTATED, the number of annotated tag objects
#   between the tag's ref and its commit, none by default;
# - FAKE_ASSET, the file an asset's download gives, or FAKE_ASSETS_DIR,
#   whose file named by the asset's id is the one it gives; FAKE_ASSET_FAILS,
#   set when the download fails;
# - FAKE_RUN, a workflow run, and FAKE_JOBS, its jobs;
# - FAKE_MAIN_COMPARISON, the comparison of the run's commit with main,
#   or "unavailable" when GitHub cannot compare them. FAKE_MAIN_COMPARISON_LATER
#   replaces the answer on the second read;
# - FAKE_RELEASE, the release a read of one by its id gives, or GitHub's
#   404 when it is unset, as for a release removed; FAKE_RELEASE_LATER, when
#   set, what each read from the FAKE_RELEASE_FROM-th on gives, 2 by default,
#   "gone" for GitHub's 404, as for a release withdrawn during a write;
# - FAKE_RUNS, the release workflow's runs on a tag's push, none by default;
# - FAKE_REFS, the refs that start as the branch release-list's, [] by
#   default; FAKE_REFS_LATER, the refs from the second read when set;
#   FAKE_REFS_FAIL, set when reading them fails; FAKE_BRANCH_LIST,
#   the file the branch's release-list.json gives; FAKE_BRANCH_ENTRIES, the
#   entries of any tree read, as JSON, by default release-list.json alone as
#   the blob FAKE_BRANCH_BLOB, zeros by default;
# - for the branch's writes, each recorded in $FAKE_LOG/<what>.json, what
#   being blobs, trees, commits, refs or graphql, and named in
#   $FAKE_LOG/written in turn: FAKE_GIT_FAILS, the one of them that fails;
#   FAKE_HEAD_NOW, the commit the branch is at when GitHub makes a commit on
#   it, by default the one the request expects, a GraphQL error otherwise;
#   FAKE_GRAPHQL_ANSWER, GitHub's answer to a GraphQL request, in place of
#   the stand-in's own.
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
for ((i = 1; i <= $#; i++)); do
  j=$((i + 1))
  case ${!i} in
    -X) method=${!j} ;;
    --data-binary) body=${!j} ;;
    --output) output=${!j} ;;
    --write-out) write_out=${!j} ;;
  esac
done
url=${!#}
# An answer goes to --output when it is given, as curl writes it.
answer() {
  if [[ -n $output ]]; then cat >"$output"; else cat; fi
}
# The <n>th annotated tag object's SHA-1.
tag_object() { # <n>
  printf 'a%039d' "$1"
}
# The answer for a ref or a tag object that names <type> <sha>.
names() { # <type> <sha>
  printf '{"object": {"type": "%s", "sha": "%s"}}\n' "$1" "$2" | answer
}
drafted=
[[ ! -e $FAKE_LOG/request && ! -e $FAKE_LOG/downloaded ]] || drafted=1
pages_fail=${FAKE_PAGES_FAIL:-}
[[ $pages_fail != later ]] || pages_fail=$drafted
case "$method $url" in
  "GET https://api.example/repos/o/r")
    if [[ -n ${FAKE_NO_DEFAULT_BRANCH:-} ]]; then
      echo '{"full_name": "o/r"}' | answer
    else
      echo '{"full_name": "o/r", "default_branch": "main"}' | answer
    fi
    ;;
  "POST https://api.example/repos/o/r/releases/generate-notes")
    status=${FAKE_NOTES_STATUS:-200}
    # The request as sent, from the file --data-binary names.
    [[ $body != @* ]] || cp -- "${body#@}" "$FAKE_LOG/notes-request.json"
    case $status in
      200) echo '{"name": "notes", "body": "The notes."}' | answer ;;
      fail)
        echo "curl: (7) Failed to connect to api.example port 443" >&2
        exit 7
        ;;
      5*) echo 'Server Error' | answer ;;
      *) echo '{"message": "Resource not accessible by personal access token"}' | answer ;;
    esac
    [[ $write_out != '%{http_code}' ]] || printf '%s' "$status"
    ;;
  "GET "*/releases\?per_page=100\&page=*)
    if [[ -n $pages_fail ]]; then
      echo '{"message": "Server Error"}' | answer
      exit 22
    fi
    page=${url##*page=}
    if [[ $page == "${FAKE_PAGE_FAILS:-}" ]]; then
      echo '{"message": "Server Error"}' | answer
      exit 22
    fi
    if [[ -n ${FAKE_RELEASES_LATER:-} && -n $drafted ]]; then
      if [[ $page == 1 ]]; then printf '%s\n' "$FAKE_RELEASES_LATER" | answer; else echo '[]' | answer; fi
    elif [[ -n ${FAKE_RELEASES_DIR:-} ]]; then
      if [[ -f $FAKE_RELEASES_DIR/page-$page.json ]]; then answer <"$FAKE_RELEASES_DIR/page-$page.json"; else echo '[]' | answer; fi
    elif [[ $page == 1 ]]; then
      printf '%s\n' "${FAKE_RELEASES:-[]}" | answer
    else
      echo '[]' | answer
    fi
    ;;
  "GET "*/git/ref/tags/*)
    echo read >>"$FAKE_LOG/tag-reads"
    reads=$(wc -l <"$FAKE_LOG/tag-reads")
    read -r -a shas <<<"${FAKE_TAG_SHAS:-cccccccccccccccccccccccccccccccccccccccc}"
    sha=${shas[$((reads <= ${#shas[@]} ? reads - 1 : ${#shas[@]} - 1))]}
    echo "$sha" >"$FAKE_LOG/tag-commit"
    if ((${FAKE_TAG_ANNOTATED:-0} > 0)); then names tag "$(tag_object 1)"; else names commit "$sha"; fi
    ;;
  "GET "*/git/tags/a[0-9]*)
    n=$((10#${url##*/a}))
    if ((n < FAKE_TAG_ANNOTATED)); then names tag "$(tag_object $((n + 1)))"; else names commit "$(<"$FAKE_LOG/tag-commit")"; fi
    ;;
  "GET https://api.example/repos/o/r/compare/"*"..."refs%2Fheads%2Fmain\?per_page=1)
    sha=${url##*/compare/}
    sha=${sha%%...*}
    comparison=${FAKE_MAIN_COMPARISON:-}
    if [[ -f $FAKE_LOG/main-compared ]]; then comparison=${FAKE_MAIN_COMPARISON_LATER:-$comparison}; fi
    touch "$FAKE_LOG/main-compared"
    case $comparison in
      unavailable) exit 22 ;;
      "") printf '{"status": "ahead", "base_commit": {"sha": "%s"}, "merge_base_commit": {"sha": "%s"}}\n' "$sha" "$sha" | answer ;;
      *) printf '%s\n' "$comparison" | answer ;;
    esac
    ;;
  "GET https://api.example/repos/o/r/releases/assets/"*)
    if [[ -n ${FAKE_ASSET_FAILS:-} ]]; then
      echo '{"message": "Not Found"}' | answer
      exit 22
    fi
    echo "${url##*/}" >>"$FAKE_LOG/downloaded"
    if [[ -n ${FAKE_ASSETS_DIR:-} ]]; then answer <"$FAKE_ASSETS_DIR/${url##*/}"; else answer <"$FAKE_ASSET"; fi
    ;;
  "GET https://api.example/repos/o/r/releases/"[0-9]* | "GET https://api.example/repos/o/r/releases/tags/"*)
    echo read >>"$FAKE_LOG/release-reads"
    if [[ -n ${FAKE_RELEASE_LATER:-} ]] && (($(wc -l <"$FAKE_LOG/release-reads") >= ${FAKE_RELEASE_FROM:-2})); then
      if [[ $FAKE_RELEASE_LATER == gone ]]; then
        echo '{"message": "Not Found"}' | answer
        exit 22
      fi
      printf '%s\n' "$FAKE_RELEASE_LATER" | answer
      exit 0
    fi
    if [[ -z ${FAKE_RELEASE:-} ]]; then
      echo '{"message": "Not Found"}' | answer
      exit 22
    fi
    printf '%s\n' "$FAKE_RELEASE" | answer
    ;;
  "GET "*/actions/runs/*/jobs\?per_page=100)
    printf '%s\n' "$FAKE_JOBS" | answer
    ;;
  "GET "*/actions/runs/*)
    printf '%s\n' "$FAKE_RUN" | answer
    ;;
  "POST "*/releases)
    if [[ $body == @* ]]; then cp "${body#@}" "$FAKE_LOG/request"; else printf '%s\n' "$body" >"$FAKE_LOG/request"; fi
    printf '{"id": %s, "draft": %s, "prerelease": %s, "html_url": "https://github.com/o/r/releases/tag/untagged-1", "upload_url": "https://uploads.example/repos/o/r/releases/7/assets{?name,label}"}\n' \
      "${FAKE_DRAFT_ID:-7}" "${FAKE_DRAFT:-true}" "${FAKE_PRERELEASE:-false}" | answer
    ;;
  "POST https://uploads.example/repos/o/r/releases/7/assets?name="*)
    name=${url##*name=}
    if [[ $name == "${FAKE_FAILS:-}" ]]; then
      echo '{"message": "Validation Failed"}' | answer
      exit 22
    fi
    echo "$name" >>"$FAKE_LOG/uploaded"
    echo '{}' | answer
    ;;
  "GET "*/actions/workflows/release.yml/runs\?*)
    no_runs='{"total_count": 0, "workflow_runs": []}'
    printf '%s\n' "${FAKE_RUNS:-$no_runs}" | answer
    ;;
  "GET "*/git/matching-refs/heads/release-list)
    if [[ -n ${FAKE_REFS_FAIL:-} ]]; then
      echo '{"message": "Server Error"}' | answer
      exit 22
    fi
    refs=${FAKE_REFS:-[]}
    if [[ -n ${FAKE_REFS_LATER:-} ]]; then
      if [[ -e $FAKE_LOG/refs-read ]]; then refs=$FAKE_REFS_LATER; fi
      touch "$FAKE_LOG/refs-read"
    fi
    printf '%s\n' "$refs" | answer
    ;;
  "GET "*/contents/release-list.json\?ref=*)
    answer <"$FAKE_BRANCH_LIST"
    ;;
  "GET "*/git/commits/*)
    printf '{"tree": {"sha": "%s"}}\n' "$(printf '7%.0s' {1..40})" | answer
    ;;
  "GET "*/git/trees/*)
    blob=${FAKE_BRANCH_BLOB:-$(printf '0%.0s' {1..40})}
    list_alone='[{"path": "release-list.json", "mode": "100644", "type": "blob", "sha": "'$blob'"}]'
    printf '{"truncated": false, "tree": %s}\n' "${FAKE_BRANCH_ENTRIES:-$list_alone}" | answer
    ;;
  "POST "*/git/blobs | "POST "*/git/trees | "POST "*/git/commits | "POST "*/git/refs | "POST "*/graphql)
    what=${url##*/}
    cp "${body#@}" "$FAKE_LOG/$what.json"
    if [[ $what == "${FAKE_GIT_FAILS:-}" ]]; then
      echo '{"message": "Reference already exists"}' | answer
      exit 22
    fi
    if [[ $what == graphql && -n ${FAKE_GRAPHQL_ANSWER:-} ]]; then
      printf '%s\n' "$FAKE_GRAPHQL_ANSWER" | answer
      exit 0
    fi
    if [[ $what == graphql ]]; then
      expected=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).variables.input.expectedHeadOid)' \
        "$FAKE_LOG/graphql.json")
      if [[ ${FAKE_HEAD_NOW:-$expected} != "$expected" ]]; then
        echo '{"data": {"createCommitOnBranch": null}, "errors": [{"type": "STALE_DATA", "message": "Expected branch to point to a different commit"}]}' | answer
        exit 0
      fi
    fi
    echo "$what" >>"$FAKE_LOG/written"
    case $what in
      blobs) printf '{"sha": "%s"}\n' "$(printf 'b%.0s' {1..40})" ;;
      trees) printf '{"sha": "%s"}\n' "$(printf 'e%.0s' {1..40})" ;;
      commits) printf '{"sha": "%s"}\n' "$(printf 'f%.0s' {1..40})" ;;
      graphql) printf '{"data": {"createCommitOnBranch": {"commit": {"oid": "%s"}}}}\n' "$(printf 'f%.0s' {1..40})" ;;
      *) echo '{}' ;;
    esac | answer
    ;;
  *)
    echo "the stand-in has no answer for $method $url" >&2
    exit 2
    ;;
esac
