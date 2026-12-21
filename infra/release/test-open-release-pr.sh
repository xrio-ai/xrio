#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks open-release-pr.sh, with version-release.sh writing each release and
# release-bundle.sh handing it on as the workflow does, against
# fixtures/curl-pulls.sh, a stand-in for curl that answers as GitHub's APIs
# do and keeps the one pull request, and a bare repository here as the server
# git pushes to, which holds the workspace fixtures/release-workspace.sh
# makes, with a stand-in for git that fails a read of the release's branch
# where a case asks. Each run is the workflow's two jobs: the release written
# in a clone of the server at the branch's commit when the run starts, with
# the workspace's install and main made there; then taken from its bundle and
# kept in another clone of that commit, with no install. A run given an older
# commit is one whose branch moved while it ran. Nothing reaches the network.
set -euo pipefail
unset CDPATH
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")" && pwd)
source_repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
mkdir "$work/bin" "$work/log"
cp "$here/fixtures/curl-pulls.sh" "$work/bin/curl"
# git as the system's, but for a read of the release's branch on the server,
# which fails while FAKE_RELEASE_READ_FAILS is set. Its path is found before
# the stand-in is first on PATH.
real_git=$(command -v git)
cat >"$work/bin/git" <<STANDIN
#!/usr/bin/env bash
if [[ -n \${FAKE_RELEASE_READ_FAILS:-} && \$1 == ls-remote && \$* == *refs/heads/changeset-release/* ]]; then
  echo "fatal: the stand-in's read of the release's branch failed" >&2
  exit 128
fi
exec "$real_git" "\$@"
STANDIN
chmod +x "$work/bin/curl" "$work/bin/git"
export PATH="$work/bin:$PATH" FAKE_LOG=$work/log GITHUB_API_URL=https://api.example GITHUB_TOKEN=$token
export GITHUB_SERVER_URL=file://$work/server GITHUB_STEP_SUMMARY=$work/summary
unset GITHUB_GRAPHQL_URL

server=$work/server/o/r.git
repo=$work/repo
bash "$here/fixtures/release-workspace.sh" "$repo" "$source_repo"
git init -q --bare -b main "$server"
git -C "$repo" push -q "$server" main
# A note on the server's <branch>, main by default, as a merged pull request leaves one.
note() { # <name> <head line> [<branch>]
  local branch=${3:-main}
  git -C "$repo" fetch -q "$server" "+refs/heads/$branch:refs/remotes/server/$branch"
  git -C "$repo" checkout -q --detach "server/$branch"
  printf -- '---\n%s\n---\n\nThe note %s.\n' "$2" "$1" >"$repo/.changeset/$1.md"
  git -C "$repo" add -A
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m "$1"
  git -C "$repo" push -q "$server" "HEAD:refs/heads/$branch"
}
tip() { # <branch>
  git -C "$server" rev-parse --verify --quiet "refs/heads/$1" || true
}
# One run of the workflow for <base> at <commit>, as its two jobs: the
# release written in a clone with the workspace's install, and handed on as
# a bundle; then taken, in a clone with no install of the branch as it is
# when that job starts, <commit> or PUSH_AT where the branch moved between
# the jobs, and kept; nothing is pushed when none is taken, and with no
# release planned the commit the release was written from is given, as the
# workflow has it. Every run's output is kept in all-output.
job() { # <base> <commit> [--open]
  local base=$1 commit=$2 version=none release push_at=${PUSH_AT:-$2}
  shift 2
  rm -rf "$work/write" "$work/push" "$work/release.version" "$work/release.bundle"
  git clone -q "$server" "$work/write"
  git -C "$work/write" checkout -q --detach "$commit"
  git -C "$work/write" branch -q -f main "$commit"
  ln -s "$source_repo/node_modules" "$work/write/node_modules"
  echo /node_modules >>"$work/write/.git/info/exclude"
  (cd "$work/write" && bash "$here/version-release.sh" "$work/release.version") >"$work/written" 2>&1 || {
    cat "$work/written" >&2
    fail "the release was not written"
  }
  git clone -q "$server" "$work/push"
  git -C "$work/push" checkout -q --detach "$push_at"
  release=$commit
  if [[ -e $work/release.version ]]; then
    version=$(<"$work/release.version")
    sha256=$(cd "$work/write" && bash "$here/release-bundle.sh" write "$work/release.bundle") ||
      fail "the release's bundle was not written"
    (cd "$work/push" && bash "$here/release-bundle.sh" take "$work/release.bundle" "$sha256") >"$work/taken" ||
      fail "the release's bundle was not taken"
    if ! release=$(git -C "$work/push" rev-parse --verify --quiet refs/xrio/release); then
      status=0
      cp "$work/taken" "$work/stdout"
      : >"$work/stderr"
      cat "$work/written" "$work/taken" >>"$work/all-output"
      return
    fi
  fi
  status=0
  (cd "$work/push" && bash "$here/open-release-pr.sh" "$@" o/r "$base" "$version" "$release") >"$work/stdout" \
    2>"$work/stderr" || status=$?
  cat "$work/written" "$work/stdout" "$work/stderr" >>"$work/all-output"
}
passes() { # <the case> <base> <commit> [--open]
  local named=$1
  shift
  job "$@"
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "failed with status $status: $named"
  }
}
stopped() { # <what it says> <the case> <base> <commit> [--open]
  local says=$1 named=$2
  shift 2
  job "$@"
  { ((status == 2)) && grep -qF -- "$says" "$work/stderr"; } || {
    cat "$work/stdout" "$work/stderr" >&2
    fail "not stopped with status 2 and \"$says\" (status $status): $named"
  }
}
field() { # <file> <expression of `value`>
  # shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
  node -e 'console.log(new Function("value", `return ${process.argv[2]}`)(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))))' "$1" "$2"
}
# The version of xrio-ai on the server's <branch>.
version_on() { # <branch>
  git -C "$server" show "refs/heads/$1:apps/xrio/package.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version'
}
# How many requests of <what> the stand-in kept.
count() { # <what>
  local kept=("$work/log/$1"-*.json)
  [[ -e ${kept[0]} ]] || kept=()
  echo "${#kept[@]}"
}
mark_ready() {
  node -e '
    const { readFileSync, writeFileSync } = require("node:fs")
    writeFileSync(process.argv[1], JSON.stringify({ ...JSON.parse(readFileSync(process.argv[1], "utf8")), draft: false }))
  ' "$work/log/pull.json"
}
branch=changeset-release/main

# A patch note, without --open: the release pushed, nothing opened.
note settings '"xrio-ai": patch'
first=$(tip main)
passes "a rehearsal" main "$first"
[[ $(version_on "$branch") == 0.0.1 ]] || fail "the branch does not hold the release v0.0.1"
[[ $(git -C "$server" rev-parse "$branch^") == "$first" ]] || fail "the release is not written on main's tip"
grep -qF "none is opened without --open" "$work/stdout" || fail "a rehearsal does not say no pull request is opened"
[[ ! -e $work/log/opened-1.json ]] || fail "a rehearsal opened a pull request"

# With --open: one opened, as a draft of the branch into main.
passes "the first release" main "$first" --open
[[ $(field "$work/log/opened-1.json" 'JSON.stringify([value.title, value.head, value.base, value.draft])') == \
  '["chore: release v0.0.1","changeset-release/main","main",true]' ]] ||
  fail "the pull request is not opened as the release's draft: $(cat "$work/log/opened-1.json")"
grep -qF -- "$first" <<<"$(field "$work/log/opened-1.json" 'value.body')" ||
  fail "the description does not name the commit the release is written from"
grep -qF "pull request #12 opened" "$work/stdout" || fail "it does not say which pull request it opened"

# A second note, a minor one, merged while the pull request was marked
# ready: the release written again by Changesets from both notes, the branch
# moved by force, and the same pull request made a draft again and updated,
# with no second one opened.
mark_ready
note launch '"xrio-sdk": minor'
second=$(tip main)
passes "the release written again from a second note" main "$second" --open
[[ ! -e $work/log/opened-2.json ]] || fail "a second pull request was opened"
[[ $(version_on "$branch") == 0.1.0 ]] || fail "the branch does not hold the release v0.1.0"
# Each note in the changelog of the package it names.
grep -qF "The note settings." <<<"$(git -C "$server" show "refs/heads/$branch:apps/xrio/CHANGELOG.md")" ||
  fail "xrio-ai's changelog does not hold the first note"
grep -qF "The note launch." <<<"$(git -C "$server" show "refs/heads/$branch:packages/sdk/CHANGELOG.md")" ||
  fail "xrio-sdk's changelog does not hold the second note"
[[ $(field "$work/log/patched-1.json" 'value.title') == "chore: release v0.1.0" ]] ||
  fail "the pull request's title is not the new release's"
[[ $(field "$work/log/graphql-1.json" 'value.variables.id') == PR_twelve ]] ||
  fail "the pull request is not the one made a draft"
[[ $(field "$work/log/pull.json" 'value.draft') == true ]] || fail "the pull request is not a draft again"
grep -qF "pull request #12 is the release's, a draft" "$work/stdout" || fail "it does not say it updated #12"

# A run of the first commit, main having moved after both its jobs checked
# it out: nothing changed.
before=$(tip "$branch")
passes "a run whose main moved after its checkouts" main "$first" --open
grep -qF "it changes nothing" "$work/stdout" || fail "a job of an older commit does not say it changes nothing"
[[ $(tip "$branch") == "$before" && ! -e $work/log/patched-2.json ]] || fail "a job of an older commit changed the release"
# main having moved between the two jobs' checkouts: push takes nothing and
# pushes nothing.
PUSH_AT=$second passes "a run whose main moved between its jobs" main "$first" --open
grep -qF "the branch has moved to $second since" "$work/stdout" || fail "a branch that moved between the jobs is not said"
[[ $(tip "$branch") == "$before" && ! -e $work/log/patched-2.json ]] || fail "a branch that moved between the jobs changed the release"

# Written again while still a draft: updated, and not asked to be a draft;
# without --open, an open pull request is still kept.
passes "the release written again, the pull request a draft" main "$second" --open
[[ -e $work/log/patched-2.json && ! -e $work/log/graphql-2.json ]] ||
  fail "a draft is not updated, or is made a draft again"
passes "a rehearsal with the pull request open" main "$second"
[[ -e $work/log/patched-3.json ]] || fail "without --open, the open pull request is not updated"

# Marked ready by a person after it was read as a draft and before the push,
# whose checks then read the branch before it moved: read again after the
# push, and made a draft again before its text is updated, so that a failed
# update leaves it a draft too.
FAKE_MARK_READY=1 passes "marked ready while the branch moves" main "$second" --open
[[ $(field "$work/log/graphql-2.json" 'value.variables.id') == PR_twelve ]] ||
  fail "a pull request marked ready while the branch moves is not made a draft again"
[[ $(field "$work/log/pull.json" 'value.draft') == true ]] || fail "the pull request marked ready is not a draft again"
grep -qF "was marked ready while the branch moved, and is a draft again" "$work/stdout" ||
  fail "it does not say the pull request marked ready is a draft again"
FAKE_MARK_READY=1 FAKE_PATCH_FAIL=1 stopped "pull request #12 could not be updated" \
  "marked ready while the branch moves, its text's update failing" main "$second" --open
[[ -e $work/log/graphql-3.json && $(field "$work/log/pull.json" 'value.draft') == true ]] ||
  fail "a pull request marked ready whose text's update fails is not made a draft again"

# GitHub cannot make it a draft: stopped, the branch left as it was.
mark_ready
note fix '"xrio-ai": patch'
before=$(tip "$branch")
FAKE_GRAPHQL_ERROR=1 stopped "did not make pull request #12 a draft" "GraphQL's error" main "$(tip main)" --open
[[ $(tip "$branch") == "$before" ]] || fail "the branch moved though the pull request could not be made a draft"

# The notes <name>... removed from main on the server, as a revert leaves it.
unnote() { # <name>...
  git -C "$repo" fetch -q "$server" "+refs/heads/main:refs/remotes/server/main"
  git -C "$repo" checkout -q --detach server/main
  local name
  for name in "$@"; do git -C "$repo" rm -q ".changeset/$name.md"; done
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m "revert"
  git -C "$repo" push -q "$server" HEAD:refs/heads/main
}

# Every note reverted, and a note merged before the run's second job: the
# release that the newer commit plans is not closed, nothing changed.
unnote settings launch fix
reverted=$(tip main)
note late '"xrio-ai": patch'
late=$(tip main)
before=$(tip "$branch")
PUSH_AT=$late passes "no release planned, a note merged between the jobs" main "$reverted" --open
grep -qF "no release is planned at $reverted, and main has moved to $late since" "$work/stdout" ||
  fail "a branch that moved after a run found no release is not said"
[[ -e $work/log/pull.json && ! -e $work/log/closed-1.json && $(tip "$branch") == "$before" ]] ||
  fail "a run that found no release closed the release that a newer commit plans"

# Every note reverted: no release planned, so the pull request is closed and
# the branch removed; run again, nothing is left to do.
unnote late
passes "every note reverted" main "$(tip main)" --open
[[ -e $work/log/closed-1.json && ! -e $work/log/pull.json ]] || fail "the pull request of no release is not closed"
[[ -z $(tip "$branch") ]] || fail "the branch of no release is not removed"
{ grep -qF "pull request #12 is closed" "$work/stdout" && grep -qF "$branch is removed" "$work/stdout"; } ||
  fail "it does not say it closed the pull request and removed the branch"
passes "no release, and none open" main "$(tip main)" --open
{ grep -qF "no release of main is open" "$work/stdout" && [[ ! -e $work/log/closed-2.json ]]; } ||
  fail "with nothing open, it does not pass quietly"
# A failed read of the release's branch, the base's read having passed: stopped.
FAKE_RELEASE_READ_FAILS=1 stopped "the branches of o/r could not be read" "a failed read of the release's branch" \
  main "$(tip main)" --open

# GitHub refuses to let Actions open a pull request: the branch pushed alone,
# said in the log and the run's summary, and the run passes.
note again '"xrio-ai": patch'
FAKE_OPEN=refused passes "Actions may not open pull requests" main "$(tip main)" --open
[[ $(version_on "$branch") == 0.0.1 ]] || fail "the refused release's branch is not pushed"
grep -qF "so the branch $branch is pushed alone" "$work/stdout" || fail "the refusal does not say the branch is pushed alone"
grep -qF "file://$work/server/o/r/compare/main...$branch" "$work/summary" ||
  fail "the summary does not say where to open the pull request"
[[ ! -e $work/log/pull.json ]] || fail "a refused pull request is kept"
# Any other refusal, or a failed read, stops it.
FAKE_OPEN=invalid stopped "GitHub refused to open the pull request of $branch (422)" "another refusal" main "$(tip main)" --open
FAKE_PULLS_FAIL=1 stopped "could not be read" "a failed read" main "$(tip main)" --open

# A base whose name holds a plus sign, as a rehearsal's may: its pull
# request is found again by its encoded name.
rehearsal='rehearsal/fix+patch'
git -C "$repo" push -q "$server" "$(tip main):refs/heads/$rehearsal"
passes "a rehearsal branch with a plus" "$rehearsal" "$(tip "$rehearsal")" --open
[[ $(field "$work/log/pull.json" 'value.base.ref') == "$rehearsal" ]] || fail "the rehearsal's pull request has another base"
opened=$(count opened)
note plus '"xrio-ai": minor' "$rehearsal"
passes "a rehearsal branch with a plus, again" "$rehearsal" "$(tip "$rehearsal")" --open
[[ $(count opened) == "$opened" ]] || fail "a second pull request of the rehearsal branch was opened"
grep -qF "is the release's, a draft" "$work/stdout" || fail "the rehearsal's pull request is not updated"
# Closed by a person after it was read: the branch pushed, the pull request
# passed over, neither made a draft nor updated.
patched=$(count patched) drafted=$(count graphql)
note closed '"xrio-ai": patch' "$rehearsal"
FAKE_CLOSE=1 passes "a pull request closed meanwhile" "$rehearsal" "$(tip "$rehearsal")" --open
grep -qF "pull request #12 was closed meanwhile, so it is passed over" "$work/stdout" ||
  fail "a pull request closed meanwhile is not passed over"
[[ $(count patched) == "$patched" && $(count graphql) == "$drafted" ]] ||
  fail "a pull request closed meanwhile is updated or made a draft"
[[ $(git -C "$server" rev-parse "refs/heads/changeset-release/$rehearsal^") == "$(tip "$rehearsal")" ]] ||
  fail "the release of a pull request closed meanwhile is not pushed"

# A base whose name holds a #, where Actions may not open pull requests: the
# address to open it by hand encodes the names, so that the # is not read as
# the address's end.
hash_base='rehearsal/fix#123'
git -C "$repo" push -q "$server" "$(tip main):refs/heads/$hash_base"
FAKE_OPEN=refused passes "a rehearsal branch with a #, refused" "$hash_base" "$(tip "$hash_base")" --open
grep -qF "file://$work/server/o/r/compare/rehearsal/fix%23123...changeset-release/rehearsal/fix%23123" "$work/summary" ||
  fail "the address to open the pull request by hand does not encode the #: $(tail -1 "$work/summary")"

# Its arguments and the token.
cd "$work/push"
args() { # <what it says> <the case> <argument>...
  local says=$1 named=$2
  shift 2
  status=0
  bash "$here/open-release-pr.sh" "$@" >"$work/stdout" 2>"$work/stderr" || status=$?
  cat "$work/stdout" "$work/stderr" >>"$work/all-output"
  { ((status == 2)) && grep -qF -- "$says" "$work/stderr"; } || fail "not stopped with \"$says\" (status $status): $named"
}
args "is not a release's version" "a version with a v" o/r main v0.0.3 HEAD
args "is not a release's version" "a pre-release" o/r main 0.0.3-next.1 HEAD
args "is not a branch's name" "a base that is no branch name" o/r 'main..x' 0.0.3 HEAD
args "usage" "no commit" o/r main 0.0.3
args "is not a commit here" "a commit that is not here" o/r main 0.0.3 "$(printf 'f%.0s' {1..40})"
args "is not a commit's full id, which none takes" "none with a commit's name" o/r main none HEAD
GITHUB_TOKEN='' args "GITHUB_TOKEN is not set" "no token" o/r main 0.0.3 HEAD
cd "$work"
! grep -qF "$token" "$work/log/calls" "$work/all-output" "$work/summary" || fail "the token is in an argument or an output"
grep -qF "Authorization: Bearer $token" "$work/log/input" || fail "the token is not sent as a header"

echo "open-release-pr.sh keeps one release pull request, a draft, retires it with no release, and pushes the branch alone where it must"
