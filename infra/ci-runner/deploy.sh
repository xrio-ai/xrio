#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds and (re)starts the CI runner container on a build server.
#
#   infra/ci-runner/deploy.sh [--register] <ssh-host>
#
# Run from the repository root on a machine where `gh` is logged in with admin
# access to the repository. The runner is registered only when no
# registration is saved yet, or when --register asks for a fresh one (for
# example after the runner was removed on GitHub). Before replacing a running
# container, the script waits until the runner has finished its current job.
set -euo pipefail

register=false
if [[ "${1:-}" == "--register" ]]; then
  register=true
  shift
fi
readonly host="${1:?usage: deploy.sh [--register] <ssh-host>}"
readonly repo="xrio-dev/xrio"
readonly remote_dir="xrio/infra/ci-runner"

remote() {
  # The arguments are ours and are meant to expand here, before ssh.
  # shellcheck disable=SC2029
  ssh "$host" bash "$remote_dir/remote.sh" "$@"
}

runner_busy() {
  gh api "repos/$repo/actions/runners" --jq ".runners[] | select(.name == \"$host\") | .busy" 2>/dev/null
}

ssh "$host" mkdir -p "$remote_dir"
rsync -az --delete infra/ci-runner/ "$host:$remote_dir/"
remote build

if [[ "$register" == true ]] || ! remote is-registered; then
  # The registration token goes to the server on stdin, never on a command line.
  gh api --method POST "repos/$repo/actions/runners/registration-token" --jq .token | remote register "$host"
fi

for _ in $(seq 1 60); do
  [[ "$(runner_busy)" == "true" ]] || break
  echo "Waiting for the runner to finish its current job..."
  sleep 30
done

remote start
