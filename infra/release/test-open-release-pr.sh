#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks open-release-pr.sh against fixtures/curl-pulls.sh, a stand-in for
# curl that answers as GitHub's APIs do and keeps the one pull request, and
# a bare repository here as the server git pushes to. Each release is a
# commit on main, as version-release.sh writes one. Nothing reaches the
# network.
set -euo pipefail
unset CDPATH
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789
branch=changeset-release/main

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
mkdir "$work/bin" "$work/log"
cp "$here/fixtures/curl-pulls.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
export PATH="$work/bin:$PATH" FAKE_LOG=$work/log GITHUB_API_URL=https://api.example GITHUB_TOKEN=$token
export GITHUB_SERVER_URL=file://$work/server GITHUB_STEP_SUMMARY=$work/summary
unset GITHUB_GRAPHQL_URL

server=$work/server/o/r.git
repo=$work/repo
git init -q --bare -b main "$server"
git init -q -b main "$repo"
commit() { # <message>
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$1"
}
commit base
git -C "$repo" push -q "$server" main
# A release written on main, checked out detached, as the workflow has it.
release() { # <version>
  git -C "$repo" checkout -q --detach main
  commit "chore: release v$1"
}
run() { # <argument>...
  status=0
  (cd "$repo" && bash "$here/open-release-pr.sh" "$@") >"$work/stdout" 2>"$work/stderr" || status=$?
}
passes() { # <the case> <argument>...
  local named=$1
  shift
  run "$@"
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "failed with status $status: $named"
  }
  [[ $(git -C "$server" rev-parse "$branch") == $(git -C "$repo" rev-parse HEAD) ]] ||
    fail "$branch is not the release: $named"
}
stopped() { # <what it says> <the case> <argument>...
  local says=$1 named=$2
  shift 2
  run "$@"
  { ((status == 2)) && grep -qF -- "$says" "$work/stderr"; } || {
    cat "$work/stdout" "$work/stderr" >&2
    fail "not stopped with status 2 and \"$says\" (status $status): $named"
  }
}
field() { # <file> <expression of `value`>
  # shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
  node -e 'console.log(new Function("value", `return ${process.argv[2]}`)(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))))' "$1" "$2"
}
mark_ready() {
  node -e '
    const { readFileSync, writeFileSync } = require("node:fs")
    writeFileSync(process.argv[1], JSON.stringify({ ...JSON.parse(readFileSync(process.argv[1], "utf8")), draft: false }))
  ' "$work/log/pull.json"
}

# Without --open, and no pull request open: the branch pushed, none opened.
release 0.0.1
passes "a rehearsal" o/r main 0.0.1
grep -qF "none is opened without --open" "$work/stdout" || fail "a rehearsal does not say no pull request is opened"
[[ ! -e $work/log/opened-1.json ]] || fail "a rehearsal opened a pull request"

# With --open: one opened, as a draft of the branch into main.
passes "the first release" --open o/r main 0.0.1
[[ $(field "$work/log/opened-1.json" 'JSON.stringify([value.title, value.head, value.base, value.draft])') == \
  '["chore: release v0.0.1","changeset-release/main","main",true]' ]] ||
  fail "the pull request is not opened as the release's draft: $(cat "$work/log/opened-1.json")"
field "$work/log/opened-1.json" 'value.body' | grep -qF "$(git -C "$repo" rev-parse main)" ||
  fail "the description does not name the commit the release is written from"
grep -qF "pull request #12 opened" "$work/stdout" || fail "it does not say which pull request it opened"
grep -qF "pulls?state=open&base=main&head=o:changeset-release/main&per_page=100" "$work/log/calls" ||
  fail "the open pull requests are not read by the branch and the base"

# A second note: main moves, the release is written again from it, the branch
# is moved by force, and the pull request, marked ready meanwhile, is updated
# in place and made a draft again, with no second one opened.
git -C "$repo" checkout -q main
commit "a second note"
git -C "$repo" push -q "$server" main
mark_ready
release 0.0.2
passes "the release written again" --open o/r main 0.0.2
[[ ! -e $work/log/opened-2.json ]] || fail "a second pull request was opened"
[[ $(field "$work/log/patched-1.json" 'value.title') == "chore: release v0.0.2" ]] ||
  fail "the pull request's title is not the new release's"
[[ $(field "$work/log/graphql-1.json" 'value.variables.id') == PR_twelve ]] ||
  fail "the pull request is not the one made a draft"
[[ $(field "$work/log/pull.json" 'value.draft') == true ]] || fail "the pull request is not a draft again"
grep -qF "pull request #12 is the release's, a draft" "$work/stdout" || fail "it does not say it updated #12"

# Written again while still a draft: updated, and not asked to be a draft.
release 0.0.2
passes "the release written again, the pull request a draft" --open o/r main 0.0.2
[[ -e $work/log/patched-2.json && ! -e $work/log/graphql-2.json ]] ||
  fail "a draft is not updated, or is made a draft again"
# Without --open, an open pull request is still kept.
release 0.0.2
passes "a rehearsal with the pull request open" o/r main 0.0.2
[[ -e $work/log/patched-3.json ]] || fail "without --open, the open pull request is not updated"

# GitHub cannot make it a draft: stopped.
mark_ready
FAKE_GRAPHQL_ERROR=1 stopped "did not make pull request #12 a draft" "GraphQL's error" --open o/r main 0.0.2

# GitHub refuses to let Actions open a pull request: the branch pushed alone,
# said in the log and the run's summary, and the run passes.
rm "$work/log/pull.json"
release 0.0.3
FAKE_OPEN=refused passes "Actions may not open pull requests" --open o/r main 0.0.3
grep -qF "so the branch $branch is pushed alone" "$work/stdout" || fail "the refusal does not say the branch is pushed alone"
grep -qF "file://$work/server/o/r/compare/main...$branch" "$work/summary" ||
  fail "the summary does not say where to open the pull request"
[[ ! -e $work/log/pull.json ]] || fail "a refused pull request is kept"
# Any other refusal, or a failed read, stops it.
FAKE_OPEN=invalid stopped "GitHub refused to open the pull request of $branch (422)" "another refusal" --open o/r main 0.0.3
FAKE_PULLS_FAIL=1 stopped "could not be read" "a failed read" --open o/r main 0.0.3

# Its arguments and the token.
stopped "is not a release's version" "a version with a v" o/r main v0.0.3
stopped "is not a release's version" "a pre-release" o/r main 0.0.3-next.1
stopped "is not a branch's name" "a base that is no branch name" o/r 'main..x' 0.0.3
stopped "usage" "no version" o/r main
GITHUB_TOKEN='' stopped "GITHUB_TOKEN is not set" "no token" o/r main 0.0.3
! grep -qF "$token" "$work/log/calls" "$work/stdout" "$work/stderr" "$work/summary" ||
  fail "the token is in an argument or a log"
grep -qF "Authorization: Bearer $token" "$work/log/input" || fail "the token is not sent as a header"

echo "open-release-pr.sh keeps one release pull request, a draft, and pushes the branch alone where it must"
