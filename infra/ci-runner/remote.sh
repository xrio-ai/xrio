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
# The browser build and the location database the integration tests use,
# mounted read-only at /opt/xrio (stage-browser.sh).
readonly ci_dir="$HOME/xrio/ci"
seccomp="$(cd "$(dirname "$0")" && pwd)/seccomp.json"
readonly seccomp
# The Docker version whose default profile seccomp.json is.
readonly seccomp_docker_version=29.1.3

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
    mkdir -p "$ci_dir"
    # The runner's own user in the container reads it, whatever the umask here.
    chmod 755 "$ci_dir"
    docker_version=$(docker version --format '{{.Server.Version}}')
    if [[ $docker_version != "$seccomp_docker_version" ]]; then
      echo "warning: Docker is $docker_version, and seccomp.json is the default profile of $seccomp_docker_version: update it, adding the same rule for clone and unshare" >&2
    fi
    docker rm --force "$container" >/dev/null 2>&1 || true
    # Docker's own seccomp profile plus user namespaces, which Chromium's
    # sandbox needs; and room in /dev/shm, where Chromium keeps shared memory.
    docker run --detach \
      --name "$container" \
      --restart unless-stopped \
      --cpus 8 \
      --memory 16g \
      --shm-size 2g \
      --security-opt "seccomp=$seccomp" \
      --volume "$state_volume:/state" \
      --volume "$ci_dir:/opt/xrio:ro" \
      "$image" >/dev/null
    docker ps --filter "name=$container" --format '{{.Names}} {{.Status}}'
    ;;
  *)
    echo "usage: remote.sh build | is-registered | register NAME | start" >&2
    exit 2
    ;;
esac
