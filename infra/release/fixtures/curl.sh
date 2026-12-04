#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for curl, copied as curl first on PATH by the tests of this
# folder, that answers as GitHub's REST API does for the calls the release
# scripts make and records each: its arguments in $FAKE_LOG/calls, one per
# line, and what it read from its standard input in $FAKE_LOG/input, each
# call's after a line "--". Nothing reaches the network. It answers from:
# - FAKE_RELEASES, the first page of releases, [] by default, or from
#   FAKE_RELEASES_DIR, whose page-<n>.json is page n, [] where there is none;
# - FAKE_DRAFT, whether the release it makes is a draft, true by default;
# - FAKE_FAILS, a file whose upload fails;
# - FAKE_LATEST, the newest published release, none by default, and
#   FAKE_LATEST_STATUS, an HTTP status that asking for it fails with;
# - FAKE_TAG_SHAS, the commits the tag names at each read in turn, the last
#   from then on, and FAKE_TAG_ANNOTATED, set when the tag is annotated;
# - FAKE_ASSET, the file an asset's download gives, and FAKE_ASSET_FAILS,
#   set when the download fails.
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
for ((i = 1; i <= $#; i++)); do
  j=$((i + 1))
  case ${!i} in
    -X) method=${!j} ;;
    --data-binary) body=${!j} ;;
    --output) output=${!j} ;;
  esac
done
url=${!#}
# An answer goes to --output when it is given, as curl writes it.
answer() {
  if [[ -n $output ]]; then cat >"$output"; else cat; fi
}
case "$method $url" in
  "GET "*/releases\?per_page=100\&page=*)
    page=${url##*page=}
    if [[ -n ${FAKE_RELEASES_DIR:-} ]]; then
      if [[ -f $FAKE_RELEASES_DIR/page-$page.json ]]; then answer <"$FAKE_RELEASES_DIR/page-$page.json"; else echo '[]' | answer; fi
    elif [[ $page == 1 ]]; then
      printf '%s\n' "${FAKE_RELEASES:-[]}" | answer
    else
      echo '[]' | answer
    fi
    ;;
  "GET "*/releases/latest)
    # Asked with --write-out '%{http_code}', as a 404 is an answer.
    if [[ -n ${FAKE_LATEST_STATUS:-} ]]; then
      echo '{"message": "Server Error"}' | answer
      printf '%s' "$FAKE_LATEST_STATUS"
    elif [[ -z ${FAKE_LATEST:-} ]]; then
      echo '{"message": "Not Found", "status": "404"}' | answer
      printf 404
    else
      printf '%s\n' "$FAKE_LATEST" | answer
      printf 200
    fi
    ;;
  "GET "*/git/ref/tags/*)
    echo read >>"$FAKE_LOG/tag-reads"
    reads=$(wc -l <"$FAKE_LOG/tag-reads")
    read -r -a shas <<<"${FAKE_TAG_SHAS:-cccccccccccccccccccccccccccccccccccccccc}"
    sha=${shas[$((reads <= ${#shas[@]} ? reads - 1 : ${#shas[@]} - 1))]}
    if [[ -n ${FAKE_TAG_ANNOTATED:-} ]]; then
      echo "$sha" >"$FAKE_LOG/tag-object"
      echo '{"object": {"type": "tag", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}' | answer
    else
      printf '{"object": {"type": "commit", "sha": "%s"}}\n' "$sha" | answer
    fi
    ;;
  "GET "*/git/tags/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)
    printf '{"object": {"type": "commit", "sha": "%s"}}\n' "$(<"$FAKE_LOG/tag-object")" | answer
    ;;
  "GET https://api.example/repos/o/r/releases/assets/"*)
    if [[ -n ${FAKE_ASSET_FAILS:-} ]]; then
      echo '{"message": "Not Found"}' | answer
      exit 22
    fi
    answer <"$FAKE_ASSET"
    ;;
  "POST "*/releases)
    if [[ $body == @* ]]; then cp "${body#@}" "$FAKE_LOG/request"; else printf '%s\n' "$body" >"$FAKE_LOG/request"; fi
    printf '{"id": 7, "draft": %s, "html_url": "https://github.com/o/r/releases/tag/untagged-1", "upload_url": "https://uploads.example/repos/o/r/releases/7/assets{?name,label}"}\n' "${FAKE_DRAFT:-true}" | answer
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
  *)
    echo "the stand-in has no answer for $method $url" >&2
    exit 2
    ;;
esac
