#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The server side of deploy.sh. Run on the build server, from this directory,
# for the runner numbered N, whose container is xrio-ci-runner-N and whose
# registration is kept in the volume xrio-ci-runner-N-state:
#
#   bash remote.sh build
#   bash remote.sh is-registered N      exits 0 when a registration is saved
#   bash remote.sh register N NAME      reads a registration token on stdin
#   bash remote.sh start N
#   bash remote.sh retire-legacy        removes the container and state volume
#                                       of the unnumbered runner of earlier
#                                       deployments, where they are still here
set -euo pipefail
# shellcheck source=limits.sh
source "$(dirname "$0")/limits.sh"
# shellcheck source=turn.sh
source "$(dirname "$0")/turn.sh"

readonly image=xrio-ci-runner
readonly usage="usage: remote.sh build | is-registered N | register N NAME | start N | retire-legacy"
# The single runner of earlier deployments, which was not numbered.
readonly legacy_container=xrio-ci-runner
readonly legacy_volume=xrio-ci-runner-state
readonly repo_url=https://github.com/xrio-dev/xrio
readonly labels=xrio-bench
# The browser build and the location database the integration tests use,
# mounted read-only at /opt/xrio (stage-browser.sh).
readonly ci_dir="$HOME/xrio/ci"
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# The deployed turn.sh, which the runners' jobs take their turns with, and the
# turns' folder (turn.sh), each mounted read-only, and nothing else of this
# directory: a job runs a pull request's code, and changes neither. A deploy
# replaces turn.sh by a new file, which a runner sees once it is started
# again, as the deploy starts every runner again.
turn_script="$(cd "$(dirname "$0")" && pwd)/turn.sh"
readonly turn_script
seccomp="$(cd "$(dirname "$0")" && pwd)/seccomp.json"
readonly seccomp
# The Docker version whose default profile seccomp.json is.
readonly seccomp_docker_version=29.1.3

# The runner's container and state volume, from its number.
runner() {
  [[ ${1:-} =~ ^[1-9][0-9]*$ ]] || {
    echo "$usage" >&2
    exit 2
  }
  container=xrio-ci-runner-$1
  state_volume=xrio-ci-runner-$1-state
}

case "${1:-}" in
  build)
    docker build --quiet --tag "$image" "$(dirname "$0")" >/dev/null
    ;;
  is-registered)
    runner "${2:-}"
    docker run --rm --volume "$state_volume:/state" --entrypoint test "$image" -f /state/.runner
    ;;
  register)
    runner "${2:-}"
    name="${3:?missing runner name}"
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
    runner "${2:-}"
    mkdir -p "$ci_dir"
    turn_prepare
    # The runner's own user in the container reads it, whatever the umask here.
    chmod 755 "$ci_dir"
    docker_version=$(docker version --format '{{.Server.Version}}')
    if [[ $docker_version != "$seccomp_docker_version" ]]; then
      echo "warning: Docker is $docker_version, and seccomp.json is the default profile of $seccomp_docker_version: update it, adding the same rule for clone and unshare" >&2
    fi
    docker rm --force "$container" >/dev/null 2>&1 || true
    # Docker's own seccomp profile plus user namespaces, which Chromium's
    # sandbox needs, and the runner's limits and /tmp (limits.sh).
    docker run --detach \
      --name "$container" \
      --restart unless-stopped \
      "${runner_limits[@]}" "${runner_tmp[@]}" \
      --security-opt "seccomp=$seccomp" \
      --volume "$state_volume:/state" \
      --volume "$ci_dir:/opt/xrio:ro" \
      --volume "$turn_dir:/opt/xrio-turns:ro" \
      --volume "$turn_script:/opt/xrio-ci-runner/turn.sh:ro" \
      "$image" >/dev/null
    docker ps --filter "name=^$container\$" --format '{{.Names}} {{.Status}}'
    ;;
  retire-legacy)
    # A part Docker lists as gone is fine. One that is there and cannot be
    # removed, or a Docker that cannot list them, stops the retirement before
    # the registration goes.
    containers=$(docker ps --all --quiet --filter "name=^$legacy_container\$")
    [[ -z $containers ]] || docker rm --force "$legacy_container" >/dev/null
    volumes=$(docker volume ls --quiet --filter "name=^$legacy_volume\$")
    [[ -z $volumes ]] || docker volume rm "$legacy_volume" >/dev/null
    ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
