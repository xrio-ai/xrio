#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds and (re)starts the CI runners' containers on a build server: ten
# runners, so that ten jobs run at once, named after the host and their
# number, such as build-server-1 to build-server-10 on the host build-server.
#
#   infra/ci-runner/deploy.sh [--register] <ssh-host>
#
# Run from the repository root on a machine where `gh` is logged in with admin
# access to the repository. A runner is registered only when no registration
# is saved for it yet, or when --register asks for fresh ones (for example
# after a runner was removed on GitHub). The runners restart one at a time,
# each once it has finished its current job, or once the deploy has waited
# for it as long as the longest job may run (`await_idle`), so the others
# keep taking jobs. A runner whose state GitHub's API does not give is taken
# as idle.
# The single runner of earlier deployments, unnumbered and named after the
# host, is then retired the same way, so that no job runs on an image this
# deployment did not update.
set -euo pipefail

register=false
if [[ "${1:-}" == "--register" ]]; then
  register=true
  shift
fi
readonly host="${1:?usage: deploy.sh [--register] <ssh-host>}"
readonly repo="xrio-dev/xrio"
readonly remote_dir="xrio/infra/ci-runner"
readonly runners=10

remote() {
  # The arguments are ours and are meant to expand here, before ssh.
  # shellcheck disable=SC2029
  ssh "$host" bash "$remote_dir/remote.sh" "$@"
}

runner_busy() {
  gh api "repos/$repo/actions/runners" --jq ".runners[] | select(.name == \"$1\") | .busy" 2>/dev/null
}

# The longest a runner's job may run, in minutes: at least the longest
# timeout-minutes in .github/workflows/ci.yml, which test-deploy.sh checks this
# covers. A run that started before the check ran as parts, and a rerun of
# one, which runs its own commit's workflow, still run it as one job of up to
# 45 minutes, which a deploy must not cut short.
readonly longest_job_minutes=45

# Waits until the runner named $1 has finished the job it is running, asking
# every 30 seconds, for up to `longest_job_minutes`. A runner still busy then,
# as one that took another job between two asks, is replaced all the same.
await_idle() {
  for _ in $(seq 1 $((longest_job_minutes * 2))); do
    [[ "$(runner_busy "$1")" == "true" ]] || return 0
    echo "Waiting for $1 to finish its current job..."
    sleep 30
  done
}

ssh "$host" mkdir -p "$remote_dir"
rsync -az --delete infra/ci-runner/ "$host:$remote_dir/"
remote build

for number in $(seq 1 "$runners"); do
  name="$host-$number"
  if [[ "$register" == true ]] || ! remote is-registered "$number"; then
    # The registration token goes to the server on stdin, never on a command line.
    gh api --method POST "repos/$repo/actions/runners/registration-token" --jq .token |
      remote register "$number" "$name"
  fi
  await_idle "$name"
  remote start "$number"
done

legacy=$(gh api "repos/$repo/actions/runners" --jq ".runners[] | select(.name == \"$host\") | .id")
[[ -z "$legacy" ]] || await_idle "$host"
remote retire-legacy
[[ -z "$legacy" ]] || gh api --method DELETE "repos/$repo/actions/runners/$legacy"
