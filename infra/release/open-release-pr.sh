#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Pushes the release version-release.sh wrote, the commit checked out, as
# the branch changeset-release/<base> of <owner/name>, and keeps the one
# open pull request of that branch into <base> as the release's:
#
#   open-release-pr.sh [--open] <owner/name> <base> <version>
#
# The branch is the workflow's own: each run writes the release again from
# <base>'s notes and moves the branch to it by force, whatever it held. The
# open pull request of the branch into <base>, when there is one, is
# updated in place, its title and description made the release's, and made
# a draft again if a person marked it ready: a pull request that GitHub
# Actions' token moves starts no check, so it stays a draft until a person
# marks it ready, which starts them once, on what it holds then. With no
# such pull request, --open opens one, as a draft. GitHub refuses that when
# the repository does not let GitHub Actions create pull requests; the
# branch is then pushed alone, and it says so, with where to open the pull
# request by hand, and passes. Without --open, as in a rehearsal, no pull
# request is opened.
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
# Exits 0 once the branch is pushed and the pull request is as above, and 2,
# saying why, when it cannot.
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
(($# == 3)) || die "usage: open-release-pr.sh [--open] <owner/name> <base> <version>"
repository=$1 base=$2 version=$3
github_needs "$repository"
git check-ref-format --branch "$base" >/dev/null 2>&1 || die "$base is not a branch's name"
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "$version is not a release's version"
branch=changeset-release/$base
head=$(git rev-parse --verify HEAD) || die "it runs in a checkout of the release's commit"
# The commit the release is written on, whose notes it holds.
from=$(git rev-parse --verify --quiet "HEAD^") || die "the release's commit has no parent"
server=${GITHUB_SERVER_URL:-https://github.com}
graphql=${GITHUB_GRAPHQL_URL:-$api/graphql}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Git takes the token's header from its environment's settings, which no
# process listing shows, for the server alone.
auth=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 -w0)
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$server/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
  git push --quiet --force "$server/$repository.git" "$head:refs/heads/$branch" ||
  die "the release could not be pushed as $branch"
echo "open-release-pr.sh: $branch is at $head, v$version"

title="chore: release v$version"
# shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
node -e '
  const [title, base, from, version] = process.argv.slice(1)
  console.log(JSON.stringify({
    title,
    body: `The release v${version}, as \`changeset version\` writes it from the notes pending on \`${base}\` at ` +
      `${from}: every package at ${version}, with its changelog, and those notes removed.\n\n` +
      "A workflow writes this pull request again whenever the notes change, and makes it a draft each time, so " +
      "that its checks run when a person marks it ready."
  }))
' "$title" "$base" "$from" "$version" >"$work/text.json" || die "the pull request's text could not be written"

# The open pull requests of the branch into the base: one at most, since
# GitHub opens no second one of the same branch into the same base.
github --fail-with-body --output "$work/pulls.json" \
  "$api/repos/$repository/pulls?state=open&base=$base&head=${repository%%/*}:$branch&per_page=100" ||
  die "the open pull requests of $branch could not be read"
number=$(json 'return value.length === 0 ? "" : value.length === 1 ? value[0].number : undefined' <"$work/pulls.json") ||
  die "GitHub lists more than one open pull request of $branch into $base"

if [[ -n $number ]]; then
  github --fail-with-body --output /dev/null -X PATCH --data-binary @"$work/text.json" \
    "$api/repos/$repository/pulls/$number" || die "pull request #$number could not be updated"
  if [[ $(json 'return String(value[0].draft === true)' <"$work/pulls.json") == false ]]; then
    # shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
    json 'return JSON.stringify({
      query: "mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
      variables: { id: value[0].node_id }
    })' <"$work/pulls.json" >"$work/draft.json" || die "pull request #$number has no node id"
    github --fail-with-body --output "$work/drafted.json" -X POST --data-binary @"$work/draft.json" "$graphql" ||
      die "pull request #$number could not be made a draft"
    json 'return value.data?.convertPullRequestToDraft?.pullRequest?.isDraft === true ? "" : undefined' \
      <"$work/drafted.json" >/dev/null || die "GitHub did not make pull request #$number a draft"
  fi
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
    message="GitHub Actions may not open pull requests in $repository, so the branch $branch is pushed alone:"
    message+=" open its pull request by hand, $server/$repository/compare/$base...$branch"
    echo "open-release-pr.sh: $message"
    [[ -z ${GITHUB_STEP_SUMMARY:-} ]] || echo "$message" >>"$GITHUB_STEP_SUMMARY"
    ;;
  *) die "GitHub refused to open the pull request of $branch ($status)" ;;
esac
