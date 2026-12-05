#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks tag-run.sh against a stand-in for gh that answers each endpoint from
# a file of this test's and records the endpoints asked for: the newest run
# of the tag's push is found, another tag's run and a run of another event
# are not taken, and a tag that is not v<version>, a tag with no run and a
# run whose artifact is gone are refused, each saying why.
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
[[ $1 == api && $# == 2 ]] || { echo "stand-in gh: unexpected arguments: $*" >&2; exit 2; }
echo "$2" >>"$ANSWERS/asked"
file="$ANSWERS/$(sed -e 's/?.*//' -e 's#/#_#g' <<<"$2")"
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
  set +e
  out=$(PATH="$work/bin:$PATH" ANSWERS="$work/answers" bash "$here/tag-run.sh" o/r "$@" 2>"$work/err")
  status=$?
  set -e
  err=$(<"$work/err")
}

artifacts() {
  printf '{"artifacts": [%s]}' "$2" >"$work/answers/repos_o_r_actions_runs_$1_artifacts"
}

# The newest run of the tag's push, with its artifact kept, is the one taken;
# another tag's newer run is not.
cat >"$runs" <<'EOF'
{"workflow_runs": [
  {"id": 30, "head_branch": "v0.2.0", "event": "push"},
  {"id": 20, "head_branch": "v0.1.0", "event": "push"},
  {"id": 10, "head_branch": "v0.1.0", "event": "push"}
]}
EOF
artifacts 20 '{"name": "xrio-image-v0.1.0", "expired": true}, {"name": "xrio-image-v0.1.0", "expired": false}'
run v0.1.0 "$commit"
[[ $status == 0 && $out == $'run=20\nversion=0.1.0' ]] || fail "the tag's newest run: status $status, out '$out', err '$err'"
grep -qxF "repos/o/r/actions/workflows/image.yml/runs?event=push&status=success&head_sha=$commit&per_page=100" "$work/answers/asked" ||
  fail "the runs asked for are not the tag's push's successes at its commit: $(cat "$work/answers/asked")"

# A run whose artifact is gone, or never was, is refused, saying to make it again.
for kept in '{"name": "xrio-image-v0.1.0", "expired": true}' '' '{"name": "xrio-image-v0.1.1", "expired": false}'; do
  artifacts 20 "$kept"
  run v0.1.0 "$commit"
  [[ $status == 1 && $err == *"no longer has its artifact xrio-image-v0.1.0, which is kept 3 days: make that run again"* ]] ||
    fail "an artifact gone ($kept): status $status, err '$err'"
done

# A tag with no run of its own is refused.
run v0.3.0 "$commit"
[[ $status == 1 && $err == *"No run of image.yml succeeded on the push of v0.3.0"* ]] || fail "no run: status $status, err '$err'"

# A tag that is not v<version>, and a commit not given whole, are refused before any call.
for tag in browser-146.0.7680.153 v0.1 v0.1.0-rc.1 'v0.1.0"'; do
  run "$tag" "$commit"
  [[ $status == 1 && $err == *"is not v<version>"* && ! -e $work/answers/asked ]] || fail "the tag $tag: status $status, err '$err'"
done
run v0.1.0 "${commit:0:12}"
[[ $status == 1 && $err == *"is not a commit's full name"* && ! -e $work/answers/asked ]] || fail "a short commit: status $status, err '$err'"

# A failed call fails the script.
rm "$runs"
run v0.1.0 "$commit"
[[ $status != 0 && $out != *run=* ]] || fail "a failed call: status $status, out '$out'"

if ((failures > 0)); then
  echo "$failures failure(s)" >&2
  exit 1
fi
echo "tag-run.sh: every case passed"
