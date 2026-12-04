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
# only with it there. Its core size limit is 1 byte, as the image's users are
# told to give it: the command replaces the image's entry point, which would
# lower it, and a Docker daemon's default can set a hard limit of 0, below
# what the tests read.
#
#   test-in-image.sh <image> <command> [<argument>...]
#
# It builds check/Dockerfile from <image> and the files Git tracks in this
# checkout, as they are in the working tree, so that no file Git does not
# track, as .env or node_modules, reaches the build; tags it with a name of
# this run's own, xrio-image-test:<its PID>-<a random number>; runs the
# command in a container of that name, named xrio-image-test-<its PID>; and
# exits with the command's status. On every exit the shell sees, it removes
# the container by its ID, and then that name. Two runs of the same files at
# once can be given one image, by Docker's cache, each under its own name:
# Docker deletes the image, with the layers its build made, only when the
# last name goes and no container holds it, so neither run takes the other's
# image away, and no run leaves one behind. A removal Docker refuses is
# said, and does not change the exit status. <image> is given by its name,
# never its ID, since an image that has no name and was built on would be
# deleted with the layers above it.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
(($# >= 2)) || {
  echo "usage: test-in-image.sh <image> <command> [<argument>...]" >&2
  exit 2
}
image=$1
shift
[[ $image != sha256:* && ! $image =~ ^[0-9a-f]{12,64}$ ]] || {
  echo "test-in-image.sh: give the image by its name, not its ID" >&2
  exit 2
}
readonly image check="xrio-image-test:$$-$RANDOM"

built=false container=''
# shellcheck disable=SC2329 # run by the trap below
remove_own() {
  if [[ -n $container ]]; then
    docker rm -f "$container" > /dev/null || echo "test-in-image.sh: the container $container was not removed" >&2
  fi
  if $built; then
    docker rmi "$check" > /dev/null || echo "test-in-image.sh: $check was not removed" >&2
  fi
}
trap remove_own EXIT

# Files Git tracks but the working tree has deleted are left out, since tar
# cannot read them.
git -C "$root" ls-files -z |
  while IFS= read -r -d '' file; do
    if [[ -e $root/$file ]]; then printf '%s\0' "$file"; fi
  done |
  tar -C "$root" --null --files-from=- --create --file=- |
  docker build --quiet --file infra/image/check/Dockerfile --build-arg "IMAGE=$image" --tag "$check" - > /dev/null
built=true
container="$(docker create --init --name "xrio-image-test-$$" --security-opt "seccomp=$here/seccomp.json" \
  --shm-size 2g --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 --ulimit core=1 --env CI=true \
  --entrypoint "$1" "$check" "${@:2}")"
docker start --attach "$container"
