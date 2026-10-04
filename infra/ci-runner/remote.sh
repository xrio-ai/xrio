#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The server side of deploy.sh. Run on the build server, from this directory:
#
#   bash remote.sh build
#   bash remote.sh is-registered      exits 0 when a registration is saved
#   bash remote.sh register NAME      reads a registration token on stdin
#   bash remote.sh start
set -euo pipefail

readonly image=xrio-ci-runner
readonly container=xrio-ci-runner
readonly state_volume=xrio-ci-runner-state
readonly repo_url=https://github.com/xrio-dev/xrio
readonly labels=xrio-bench

case "${1:-}" in
  build)
    docker build --quiet --tag "$image" "$(dirname "$0")" >/dev/null
    ;;
  is-registered)
    docker run --rm --volume "$state_volume:/state" --entrypoint test "$image" -f /state/.runner
    ;;
  register)
    name="${2:?missing runner name}"
    # The token arrives on stdin and goes into an env file only this user can
    # read, used by a container that is removed as soon as it exits.
    env_file="$(mktemp)"
    trap 'rm -f "$env_file"' EXIT
    chmod 600 "$env_file"
    printf 'RUNNER_TOKEN=%s\n' "$(cat)" > "$env_file"
    docker run --rm \
      --env-file "$env_file" \
      --env "RUNNER_URL=$repo_url" \
      --env "RUNNER_NAME=$name" \
      --env "RUNNER_LABELS=$labels" \
      --volume "$state_volume:/state" \
      --entrypoint /usr/local/bin/xrio-runner-register \
      "$image"
    ;;
  start)
    docker rm --force "$container" >/dev/null 2>&1 || true
    docker run --detach \
      --name "$container" \
      --restart unless-stopped \
      --cpus 8 \
      --memory 16g \
      --volume "$state_volume:/state" \
      "$image" >/dev/null
    docker ps --filter "name=$container" --format '{{.Names}} {{.Status}}'
    ;;
  *)
    echo "usage: remote.sh build | is-registered | register NAME | start" >&2
    exit 2
    ;;
esac
