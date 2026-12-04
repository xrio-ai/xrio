#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs a command of this repository's, as pnpm test:integration, in the xrio
# image, as its users run it: as the image's user, with its browser, its
# location database and its settings, under seccomp.json, beside this script,
# with no other relaxation, on Docker's bridge network with no port
# published, with 2 GiB of /dev/shm, where the browser keeps shared memory,
# since Docker's default of 64 MiB is too small, with /tmp in memory, as CI's
# runners have it, where the tests start dozens of browsers at once (on the
# container's disk, a navigation of the integration project's waited past its
# test's 10 s in three whole runs of three), there allowed to run programs, as
# the tests' stand-in browsers are, with Docker's init as its first process,
# which reaps what the tests' browsers leave, and with CI=true, as CI's jobs
# have it: the tests that listen off loopback, safe in a container alone, run
# only with it there.
#
#   test-in-image.sh <image> <command> [<argument>...]
#
# It builds check/Dockerfile from <image> and the files Git tracks in this
# checkout, as they are in the working tree, so that no file Git does not
# track, as .env or node_modules, reaches the build, and tags it with
# nothing: it runs the command in a container, named xrio-image-test-<its
# PID>, of the image ID that build printed, so that two runs at once never
# take each other's image; and exits with the command's status. On every
# exit the shell sees, it removes the container, and then that image with
# the layers its build made, by their IDs, so that no run leaves an image
# behind; the next run installs the workspace again.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
(($# >= 2)) || {
  echo "usage: test-in-image.sh <image> <command> [<argument>...]" >&2
  exit 2
}
image=$1
shift
readonly image

check='' container=''
# shellcheck disable=SC2329 # run by the trap below
remove_own() {
  [[ -z $container ]] || docker rm -f "$container" > /dev/null
  [[ -z $check ]] || docker rmi "$check" > /dev/null
}
trap remove_own EXIT

# Files Git tracks but the working tree has deleted are left out, since tar
# cannot read them.
check="$(
  git -C "$root" ls-files -z |
    while IFS= read -r -d '' file; do
      if [[ -e $root/$file ]]; then printf '%s\0' "$file"; fi
    done |
    tar -C "$root" --null --files-from=- --create --file=- |
    docker build --quiet --file infra/image/check/Dockerfile --build-arg "IMAGE=$image" -
)"
container="$(docker create --init --name "xrio-image-test-$$" --security-opt "seccomp=$here/seccomp.json" \
  --shm-size 2g --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 --env CI=true --entrypoint "$1" "$check" "${@:2}")"
docker start --attach "$container"
