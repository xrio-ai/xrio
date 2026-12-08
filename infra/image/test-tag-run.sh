#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks tag-run.sh against a stand-in for gh that answers each endpoint from
# a file of this test's and records the endpoints asked for: the newest run
# of the tag's push is found, another tag's run and a run of another event
# are not taken, and a tag that is not a package release tag, a tag with no run and a
# run whose artifact is gone are refused, each saying why. The result
# selects latest or next only when no newer release belongs to that channel.
set -euo pipefail
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
readonly here
work="$(mktemp -d)"
# shellcheck disable=SC2064 # the path is fixed now
trap "rm -rf -- '$work'" EXIT

mkdir "$work/bin" "$work/answers"
# The stand-in: gh api <endpoint> prints the answer whose file is named by
# the endpoint's path without the query, / as _, or fails as gh does for a
# path it has no answer for.
cat >"$work/bin/gh" <<'EOF'
#!/usr/bin/env bash
[[ $1 == api ]] || exit 2
shift
if [[ $1 == --paginate && $2 == --slurp && $# == 3 ]]; then
  shift 2
  printf '[%s' "$(<"$ANSWERS/repos_o_r_releases")"
  if [[ -f $ANSWERS/second-page ]]; then printf ',%s' "$(<"$ANSWERS/second-page")"; fi
  printf ']'
  echo "$1" >>"$ANSWERS/asked"
  exit 0
fi
[[ $# == 1 ]] || { echo "stand-in gh: unexpected arguments: $*" >&2; exit 2; }
echo "$1" >>"$ANSWERS/asked"
file="$ANSWERS/$(sed -e 's/?.*//' -e 's#/#_#g' <<<"$1")"
[[ -f $file ]] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
cat "$file"
EOF
chmod +x "$work/bin/gh"

commit=0123456789abcdef0123456789abcdef01234567
runs="$work/answers/repos_o_r_actions_workflows_image.yml_runs"
failures=0
fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

# Runs tag-run.sh with the stand-in, and sets status, out and err.
run() {
  rm -f "$work/answers/asked"
  local arguments=(o/r "$@")
  if [[ $1 == --wait-for-artifact ]]; then
    arguments=("$1" "$2" o/r "${@:3}")
  fi
  set +e
  out=$(PATH="$work/bin:$PATH" ANSWERS="$work/answers" bash "$here/tag-run.sh" "${arguments[@]}" 2>"$work/err")
  status=$?
  set -e
  err=$(<"$work/err")
}

artifacts() {
  printf '{"artifacts": [%s]}' "$2" >"$work/answers/repos_o_r_actions_runs_$1_artifacts"
}

# The repository's releases, each given as <tag>:<draft>:<prerelease>.
releases() {
  local release tag draft prerelease listed=()
  for release in "$@"; do
    IFS=: read -r tag draft prerelease <<<"$release"
    listed+=("{\"tag_name\": \"$tag\", \"draft\": $draft, \"prerelease\": $prerelease}")
  done
  (IFS=,; printf '[%s]' "${listed[*]}") >"$work/answers/repos_o_r_releases"
}
releases v0.1.0:false:false

# The newest run of the tag's push, with its artifact kept, is the one taken;
# another tag's newer run is not.
cat >"$runs" <<'EOF'
{"workflow_runs": [
  {"id": 30, "head_branch": "v0.2.0", "event": "push"},
  {"id": 20, "head_branch": "v0.1.0", "event": "push"},
  {"id": 10, "head_branch": "v0.1.0", "event": "push"}
]}
EOF
artifacts 20 '{"name": "xrio-image-v0.1.0", "expired": true, "id": 122}, {"name": "xrio-image-v0.1.0", "expired": false, "id": 123}'
run v0.1.0 "$commit"
[[ $status == 0 && $out == $'run=20\nversion=0.1.0\nalias=latest' ]] || fail "the tag's newest run: status $status, out '$out', err '$err'"
grep -qxF "repos/o/r/actions/workflows/image.yml/runs?event=push&status=success&head_sha=$commit&per_page=100" "$work/answers/asked" ||
  fail "the runs asked for are not the tag's push's successes at its commit: $(cat "$work/answers/asked")"
grep -qxF "repos/o/r/releases?per_page=100" "$work/answers/asked" || fail "the releases were not asked for: $(cat "$work/answers/asked")"

# Busy nightly publication can move a newer stable release to page two.
releases v0.1.0:false:false
printf '%s\n' '[{"tag_name":"v0.2.0","draft":false,"prerelease":false}]' >"$work/answers/second-page"
run v0.1.0 "$commit"
[[ $status == 0 && $out == *$'\nalias=' ]] || fail "newer stable release on page two: status $status, out '$out', err '$err'"
rm -- "$work/answers/second-page"

# latest is false beside a published release of a higher version, by
# number, not by text, where a draft, a prerelease, a browser release and a
# tag that is not a package release tag do not count; and when the tag's own release is
# a prerelease, a draft, or not listed.
for case in \
  "false v0.1.0:false:false v0.1.1:false:false" \
  "false v0.1.0:false:false v0.10.0:false:false" \
  "false v0.1.0:false:false v1.0.0:false:false" \
  "true v0.1.0:false:false v0.0.9:false:false v0.0.10:false:false" \
  "true v0.1.0:false:false v0.2.0:true:false" \
  "true v0.1.0:false:false v0.2.0:false:true" \
  "true v0.1.0:false:false browser-146.0.7680.153:false:false v0.2.0-rc.1:false:false" \
  "false v0.1.0:false:true" \
  "false v0.1.0:false:true v0.0.9:false:false" \
  "false v0.1.0:true:false" \
  "false v0.0.9:false:false" \
  "false"; do
  read -r expected given <<<"$case"
  # shellcheck disable=SC2086 # each release is one word
  releases $given
  run v0.1.0 "$commit"
  alias=
  [[ $expected != true ]] || alias=latest
  [[ $status == 0 && $out == *$'\nalias='"$alias" ]] || fail "latest with releases '$given': status $status, out '$out', err '$err'"
done
# By number: v0.10.0 is newer than v0.2.0, though not as text.
artifacts 30 '{"name": "xrio-image-v0.2.0", "expired": false, "id": 123}'
releases v0.2.0:false:false v0.10.0:false:false
run v0.2.0 "$commit"
[[ $status == 0 && $out == *$'\nalias=' ]] || fail "v0.2.0 beside v0.10.0: status $status, out '$out', err '$err'"
nightly=v0.1.1-next.20261208
cp "$runs" "$work/stable-runs"
printf '{"workflow_runs":[{"id":20,"head_branch":"%s","head_sha":"%s","event":"push","status":"completed","conclusion":"success"}]}\n' \
  "$nightly" "$commit" >"$runs"
artifacts 20 '{"name":"xrio-image-v0.1.1-next.20261208","expired":false,"id":123}'
run --wait-for-artifact 0 "$nightly" "$commit"
[[ $status == 0 && $out == $'run=20\nversion=0.1.1-next.20261208\nartifact=123' ]] ||
  fail "nightly artifact handoff: status $status, out '$out', err '$err'"
releases "$nightly:false:true" v0.9.0:false:false v0.1.1-next.20261209:true:true v0.1.1-next.20261239:false:true v0.01.2-next.20261209:false:true v0.1.9007199254740992-next.20261209:false:true
run "$nightly" "$commit"
[[ $status == 0 && $out == *$'\nalias=next' ]] || fail "nightly alias: status $status, out '$out', err '$err'"
releases "$nightly:false:true" v0.1.1-next.20261209:false:true
run "$nightly" "$commit"
[[ $status == 0 && $out == *$'\nalias=' ]] || fail "older nightly alias: status $status, out '$out', err '$err'"
releases "$nightly:false:true" v0.1.10-next.20261208:false:true
run "$nightly" "$commit"
[[ $status == 0 && $out == *$'\nalias=' ]] || fail "same-date nightly alias: status $status, out '$out', err '$err'"
mv "$work/stable-runs" "$runs"
releases v0.1.0:false:false

# A run whose artifact is gone, or never was, is refused, saying to make it again.
for kept in '{"name": "xrio-image-v0.1.0", "expired": true, "id": 122}' '' '{"name": "xrio-image-v0.1.1", "expired": false, "id": 123}'; do
  artifacts 20 "$kept"
  run v0.1.0 "$commit"
  [[ $status == 1 && $err == *"no longer has its artifact xrio-image-v0.1.0, which is kept 3 days: make that run again"* ]] ||
    fail "an artifact gone ($kept): status $status, err '$err'"
done

# A tag with no run of its own is refused.
run v0.3.0 "$commit"
[[ $status == 1 && $err == *"No run of image.yml succeeded on the push of v0.3.0"* ]] || fail "no run: status $status, err '$err'"

# A tag that is not a package release tag, and a commit not given whole, are refused before any call.
for tag in browser-146.0.7680.153 v0.1 v0.1.0-rc.1 'v0.1.0"'; do
  run "$tag" "$commit"
  [[ $status == 1 && $err == *"is not a package release tag"* && ! -e $work/answers/asked ]] || fail "the tag $tag: status $status, err '$err'"
done
run v0.1.0 "${commit:0:12}"
[[ $status == 1 && $err == *"is not a commit's full name"* && ! -e $work/answers/asked ]] || fail "a short commit: status $status, err '$err'"

# A failed call fails the script.
rm "$runs"
run v0.1.0 "$commit"
[[ $status != 0 && $out != *run=* ]] || fail "a failed call: status $status, out '$out'"

# A draft waits for a matching tag push that completed successfully, with
# the exact artifact id. No matching artifact means no package draft.
draft_run() { # <conclusion>
  printf '{"workflow_runs":[{"id":20,"head_branch":"v0.1.0","head_sha":"%s","event":"push","status":"completed","conclusion":"%s"}]}\n' \
    "$commit" "$1" >"$runs"
  run --wait-for-artifact 0 v0.1.0 "$commit"
}
artifacts 20 '{"name":"xrio-image-v0.1.0","expired":false,"id":123}'
draft_run success
[[ $status == 0 && $out == $'run=20\nversion=0.1.0\nartifact=123' ]] || fail "the artifact for a draft: $err"
draft_run failure
[[ $status == 1 && $err == *"failed: no draft can be made"* ]] || fail "a failed image upload can make a draft"
artifacts 20 ''
draft_run success
[[ $status == 1 && $err == *"kept no usable artifact"* ]] || fail "a missing image artifact can make a draft"
printf '{"workflow_runs":[{"id":20,"head_branch":"v0.1.0","head_sha":"%s","event":"push","status":"in_progress"}]}\n' "$commit" >"$runs"
run --wait-for-artifact 0 v0.1.0 "$commit"
[[ $status == 1 && $err == *"Timed out waiting"* ]] || fail "a draft can be made while its image run is unfinished"

if ((failures > 0)); then
  echo "$failures failure(s)" >&2
  exit 1
fi
echo "tag-run.sh: every case passed"

python3 -B "$here/test-nightly-tag.py"
