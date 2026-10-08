#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds and (re)starts the CI runners' containers on a build server: two
# runners, so that two jobs run at once, named after the host and their
# number, such as build-server-1 and build-server-2 on the host build-server.
#
#   infra/ci-runner/deploy.sh [--register] <ssh-host>
#
# Run from the repository root on a machine where `gh` is logged in with admin
# access to the repository. A runner is registered only when no registration
# is saved for it yet, or when --register asks for fresh ones (for example
# after a runner was removed on GitHub). The runners restart one at a time,
# each once it has finished its current job, so the other keeps taking jobs.
# The single runner of earlier deployments, unnumbered and named after the
# host, is then retired once it is idle, so that no job runs on an image this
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
readonly runners=2

remote() {
  # The arguments are ours and are meant to expand here, before ssh.
  # shellcheck disable=SC2029
  ssh "$host" bash "$remote_dir/remote.sh" "$@"
}

runner_busy() {
  gh api "repos/$repo/actions/runners" --jq ".runners[] | select(.name == \"$1\") | .busy" 2>/dev/null
}

# Waits until the runner named $1 has finished its current job, for up to
# thirty minutes.
await_idle() {
  for _ in $(seq 1 60); do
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
