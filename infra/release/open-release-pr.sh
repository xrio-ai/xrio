#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Keeps the release pull request of <base> in <owner/name> as <commit> has
# it: the release version-release.sh wrote on <base>'s tip, or, with none,
# the id of <base>'s tip itself, from whose notes no release is planned. Run
# in a checkout of <base> that holds <commit>; nothing of <commit> is checked
# out or run:
#
#   open-release-pr.sh [--open] <owner/name> <base> <version | none> <commit>
#
# The release is the branch changeset-release/<base>, and the one open pull
# request of that branch into <base>, the workflow's own: each run writes the
# release again from <base>'s notes and moves the branch to it by force,
# whatever it held. The pull request, when one is open, is made a draft if a
# person marked it ready, and then updated in place, its title and
# description made the release's. A pull request that GitHub Actions' token
# moves starts no check, so it stays a draft until a person marks it ready,
# which starts its checks once, on what it holds then. It is made a draft
# before the branch moves, so that a refusal leaves the branch as it was;
# and read again once the branch moved, before its text is updated, and made
# a draft again if a person marked it ready in between, whose checks read
# the branch as it was. Marked ready after that read, its checks read the
# branch as it now is. One a person closed meanwhile is passed over.
# With no such pull request, --open opens one, as a draft. GitHub refuses
# that when the repository does not let GitHub Actions create pull requests;
# the branch is then pushed alone, and it says so, with where to open the
# pull request by hand, and passes. Without --open, as in a rehearsal, no
# pull request is opened.
#
# With none, no release is planned at <commit>, as when the last note is
# reverted: the open pull request is closed and the branch removed, so that
# no release stays open that the notes no longer plan. <commit> is then held
# to a commit's full id and to the commit checked out, since it comes from
# the job that examined it: when it is another, the branch moved since, and
# it changes nothing and says so, since the commit checked out may plan a
# release.
#
# A run writes from the commit the release was written from, which the
# workflow takes as <base> is when its first job starts. When <base> on the
# server is no longer that commit, <base> moved during the run: it changes
# nothing and says so, since this run would otherwise put back a release of
# fewer notes, and a later run, of a push or started by a person, writes from
# the newer commit. <base> can still move between that read and the push,
# and that later run then writes from where it moved. A failed read of a
# branch stops it.
#
# GITHUB_TOKEN is the token it pushes and calls GitHub with, which needs to
# write the repository's contents and pull requests. GitHub's REST API is
# called through github-api.sh, which keeps the token out of curl's
# arguments; git reads it from its environment's settings, not its
# arguments; nothing printed holds it. GITHUB_SERVER_URL names the server git
# pushes to, https://github.com by default, and GITHUB_GRAPHQL_URL GitHub's
# GraphQL API, which alone makes a pull request a draft again, by default
# the REST API's address with /graphql.
#
# Exits 0 once the branch and the pull request are as above, or it changed
# nothing for a run started for an older commit, and 2, saying why, when it
# cannot.
set -euo pipefail
unset CDPATH

die() {
  echo "open-release-pr.sh: $*" >&2
  exit 2
}
# shellcheck source=github-api.sh
source "$(dirname "$0")/github-api.sh"

open=false
if [[ ${1:-} == --open ]]; then
  open=true
  shift
fi
(($# == 4)) || die "usage: open-release-pr.sh [--open] <owner/name> <base> <version | none> <commit>"
repository=$1 base=$2 version=$3
github_needs "$repository"
git check-ref-format --branch "$base" >/dev/null 2>&1 || die "$base is not a branch's name"
[[ $version == none || $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
  die "$version is not a release's version, nor none"
branch=changeset-release/$base
if [[ $version == none ]]; then
  [[ $4 =~ ^[0-9a-f]{40}$ ]] || die "$4 is not a commit's full id, which none takes"
  checked_out=$(git rev-parse HEAD) || die "it runs in a checkout of $base"
  if [[ $4 != "$checked_out" ]]; then
    echo "open-release-pr.sh: no release is planned at $4, and $base has moved to $checked_out since: it changes" \
      "nothing, and a later run, of a push or started by a person, keeps the release"
    exit 0
  fi
fi
head=$(git rev-parse --verify --quiet "$4^{commit}") || die "$4 is not a commit here"
# The commit the release is written from: the release's parent, or with none
# the commit given.
if [[ $version == none ]]; then
  from=$head
else
  from=$(git rev-parse --verify --quiet "$head^") || die "the release's commit has no parent"
fi
server=${GITHUB_SERVER_URL:-https://github.com}
remote=$server/$repository.git
graphql=${GITHUB_GRAPHQL_URL:-$api/graphql}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# git with the token's header taken from its environment's settings, which no
# process listing shows, for the server alone.
auth=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 -w0)
server_git() {
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$server/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
    git "$@"
}
# The commit the server's branch <name> is at, or nothing when it has none.
tip_of() { # <name>
  local line
  line=$(server_git ls-remote "$remote" "refs/heads/$1") || die "the branches of $repository could not be read"
  echo "${line%%[[:space:]]*}"
}
now=$(tip_of "$base")
if [[ $now != "$from" ]]; then
  echo "open-release-pr.sh: $base is at ${now:-nothing}, not $from, the commit this run writes from: it changes" \
    "nothing, and a later run, of a push or started by a person, keeps the release"
  exit 0
fi

# The open pull requests of the branch into the base: one at most, since
# GitHub opens no second one of the same branch into the same base. The
# names are encoded, as a branch's name may hold + or &.
query=$(node -p 'new URLSearchParams({ state: "open", base: process.argv[1], head: process.argv[2], per_page: "100" })
  .toString()' "$base" "${repository%%/*}:$branch") || die "the query of the open pull requests could not be written"
github --fail-with-body --output "$work/pulls.json" "$api/repos/$repository/pulls?$query" ||
  die "the open pull requests of $branch could not be read"
number=$(json 'return value.length === 0 ? "" : value.length === 1 ? value[0].number : undefined' <"$work/pulls.json") ||
  die "GitHub lists more than one open pull request of $branch into $base"

if [[ $version == none ]]; then
  if [[ -n $number ]]; then
    echo '{"state": "closed"}' >"$work/close.json"
    github --fail-with-body --output /dev/null -X PATCH --data-binary @"$work/close.json" \
      "$api/repos/$repository/pulls/$number" || die "pull request #$number could not be closed"
    echo "open-release-pr.sh: no release is planned, so pull request #$number is closed"
  fi
  # Read first, so that a failed read stops it rather than reading as no branch.
  release_tip=$(tip_of "$branch")
  if [[ -n $release_tip ]]; then
    server_git push --quiet "$remote" --delete "refs/heads/$branch" || die "$branch could not be removed"
    echo "open-release-pr.sh: no release is planned, so $branch is removed"
  fi
  echo "open-release-pr.sh: no release of $base is open"
  exit 0
fi

# Makes pull request #$number a draft when <pull>, the file of GitHub's JSON
# of it, says it is ready, as GitHub's GraphQL API alone can; prints whether
# it was ready.
draft_if_ready() { # <pull>
  if [[ $(json 'return String(value.draft === true)' <"$1") == true ]]; then
    echo false
    return
  fi
  # shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
  json 'return JSON.stringify({
    query: "mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
    variables: { id: value.node_id }
  })' <"$1" >"$work/draft.json" || die "pull request #$number has no node id"
  github --fail-with-body --output "$work/drafted.json" -X POST --data-binary @"$work/draft.json" "$graphql" ||
    die "pull request #$number could not be made a draft"
  json 'return value.data?.convertPullRequestToDraft?.pullRequest?.isDraft === true ? "" : undefined' \
    <"$work/drafted.json" >/dev/null || die "GitHub did not make pull request #$number a draft"
  echo true
}

if [[ -n $number ]]; then
  json 'return JSON.stringify(value[0])' <"$work/pulls.json" >"$work/pull.json" ||
    die "pull request #$number could not be read"
  draft_if_ready "$work/pull.json" >/dev/null
fi

server_git push --quiet --force "$remote" "$head:refs/heads/$branch" || die "the release could not be pushed as $branch"
echo "open-release-pr.sh: $branch is at $head, v$version"

title="chore: release v$version"
# shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
node -e '
  const [title, base, from, version] = process.argv.slice(1)
  console.log(JSON.stringify({
    title,
    body: `The release v${version}, as \`changeset version\` writes it from the notes pending on \`${base}\` at ` +
      `${from}: every package at ${version}, with its changelog, and those notes removed.\n\n` +
      `A workflow writes this pull request again from each new commit of \`${base}\`, and makes it a draft each ` +
      "time, so that its checks run when a person marks it ready."
  }))
' "$title" "$base" "$from" "$version" >"$work/text.json" || die "the pull request's text could not be written"

if [[ -n $number ]]; then
  # Read again before its text: a person may have marked it ready since the
  # first read, whose checks then read the branch as it was before the push.
  github --fail-with-body --output "$work/pull.json" "$api/repos/$repository/pulls/$number" ||
    die "pull request #$number could not be read again"
  state=$(field state <"$work/pull.json") || die "the state of pull request #$number could not be read"
  if [[ $state != open ]]; then
    echo "open-release-pr.sh: pull request #$number was closed meanwhile, so it is passed over"
    exit 0
  fi
  was_ready=$(draft_if_ready "$work/pull.json")
  if [[ $was_ready == true ]]; then
    echo "open-release-pr.sh: pull request #$number was marked ready while the branch moved, and is a draft again"
  fi
  github --fail-with-body --output /dev/null -X PATCH --data-binary @"$work/text.json" \
    "$api/repos/$repository/pulls/$number" || die "pull request #$number could not be updated"
  echo "open-release-pr.sh: pull request #$number is the release's, a draft"
  exit 0
fi

if ! $open; then
  echo "open-release-pr.sh: no pull request of $branch is open, and none is opened without --open"
  exit 0
fi
node -e '
  const { readFileSync } = require("node:fs")
  const [file, head, base] = process.argv.slice(1)
  console.log(JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), head, base, draft: true }))
' "$work/text.json" "$branch" "$base" >"$work/open.json" || die "the pull request's request could not be written"
status=$(github --output "$work/opened.json" --write-out '%{http_code}' -X POST --data-binary @"$work/open.json" \
  "$api/repos/$repository/pulls") || die "the pull request of $branch could not be opened"
case $status in
  201)
    number=$(field number <"$work/opened.json") || die "GitHub's answer names no pull request"
    echo "open-release-pr.sh: pull request #$number opened as the release's, a draft"
    ;;
  403)
    json 'return /not permitted to create or approve pull requests/u.test(value.message ?? "") ? "" : undefined' \
      <"$work/opened.json" >/dev/null || die "GitHub refused to open the pull request of $branch (403)"
    # Each name encoded but for its slashes, so that a # or a ? in it is not read as the address's end.
    compare=$(node -p 'process.argv.slice(1).map((name) => encodeURIComponent(name).replaceAll("%2F", "/")).join("...")' \
      "$base" "$branch") || die "the address to compare $branch could not be written"
    message="GitHub Actions may not open pull requests in $repository, so the branch $branch is pushed alone:"
    message+=" open its pull request by hand, $server/$repository/compare/$compare"
    echo "open-release-pr.sh: $message"
    [[ -z ${GITHUB_STEP_SUMMARY:-} ]] || echo "$message" >>"$GITHUB_STEP_SUMMARY"
    ;;
  *) die "GitHub refused to open the pull request of $branch ($status)" ;;
esac
