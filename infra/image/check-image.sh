#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks a built xrio image with Docker, run as its users run it: under
# seccomp.json, beside this script, with no other relaxation, on Docker's
# bridge network with no port published, with 2 GiB of /dev/shm and 256 MiB
# of /tmp in memory, where the Engine keeps each browser's launch folder.
# Fails, saying what, unless:
# - the image runs as a user named by a number other than 0, root's, so that
#   a runtime can tell it is not root;
# - prlimit, tar, Xvfb, tini, node and xrio are on its PATH;
# - /licenses/LOCATION_DATABASE_NOTICE.txt is the location database's
#   credit as this checkout holds it, apps/xrio/LOCATION_DATABASE_NOTICE.txt,
#   byte for byte, so that its words have one place;
# - xrio serve, on 0.0.0.0 as the image sets it, refuses to start without a
#   server's key, in a container whose core size limit is 1 byte, so that
#   the key alone can stop it;
# - with one, at a hard core size limit of 0, which no process of the
#   image's user may raise to 1 byte, the image refuses to run xrio, so that
#   the limit alone stops it;
# - with one and no core size limit (--ulimit core=-1), it listens on
#   0.0.0.0, and the Engine runs as the image's user with a core size limit
#   of 1 byte, soft and hard.
# Every container it makes is named xrio-image-check-<its PID>-<n>, made
# with docker create, so that its ID is known before it starts, and removed
# by that ID on every exit the shell sees, as is the folder it copies files
# out of the image to.
#
# usage: check-image.sh <image>
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
(($# == 1)) || {
  echo "usage: check-image.sh <image>" >&2
  exit 2
}
image=$1
readonly image prefix="xrio-image-check-$$"

containers=()
work="$(mktemp -d)"
readonly work
# shellcheck disable=SC2329 # run by the trap below
remove_own() {
  ((${#containers[@]} == 0)) || docker rm -f "${containers[@]}" > /dev/null
  rm -rf -- "$work"
}
trap remove_own EXIT

fail() {
  echo "check-image.sh: $*" >&2
  exit 1
}

# Creates a container under the profile, with the options and the image
# given, and sets made to its ID. Not in a command substitution, whose subshell
# would keep the ID from the list the trap removes.
made=''
create() {
  made="$(docker create --name "$prefix-${#containers[@]}" --security-opt "seccomp=$here/seccomp.json" \
    --shm-size 2g --tmpfs /tmp:size=256m "$@")"
  containers+=("$made")
}

# Prints what the shell command given prints in a container of the image,
# and fails as it fails. Never in a command substitution, as create.
in_image() {
  create --entrypoint /bin/sh "$image" -c "$1"
  docker start --attach "$made"
}

# What the container $1 has written, both streams.
logs_of() {
  docker logs "$1" 2>&1
}

user="$(docker image inspect --format '{{.Config.User}}' "$image")"
[[ $user =~ ^([0-9]+)(:[0-9]+)?$ && ${BASH_REMATCH[1]} != 0 ]] ||
  fail "the image runs as '$user', not as a user named by a number other than 0"

# shellcheck disable=SC2016 # expanded in the container
in_image 'for tool in prlimit tar Xvfb tini node xrio; do
  command -v "$tool" > /dev/null || { echo "$tool is not on PATH"; exit 1; }
done' || fail "a tool is missing"

# The location database's credit, the file the repository holds.
notice=/licenses/LOCATION_DATABASE_NOTICE.txt
in_image "[ -f $notice ] || { echo 'the image has no $notice' >&2; exit 1; }; cat $notice" > "$work/notice" ||
  fail "the location database's credit is missing"
cmp -s -- "$work/notice" "$root/apps/xrio/LOCATION_DATABASE_NOTICE.txt" ||
  fail "$notice is not apps/xrio/LOCATION_DATABASE_NOTICE.txt as this checkout holds it"

# A server's key, given to a container from the environment alone, as the
# Engine reads it, so that no process list shows it.
# shellcheck disable=SC2016 # expanded in the container
create --entrypoint /bin/sh "$image" -c 'xrio key new "$HOME/key" > /dev/null && cat "$HOME/key"'
XRIO_API_KEY="$(docker start --attach "$made")"
export XRIO_API_KEY

# Waits up to 60 s for the container $1, started, to end, and prints its
# exit status; fails, saying $2, if it has not ended by then.
ended() {
  timeout 60 docker wait "$1" || fail "$2 had not ended after 60 s"
}

# Without a server's key, at a core size limit the image accepts, so that the
# key alone can end it: the Engine must refuse 0.0.0.0, and end.
create --ulimit core=1 "$image"
refused=$made
docker start "$refused" > /dev/null
status="$(ended "$refused" "xrio serve without a server's key")"
[[ $status != 0 ]] || fail "xrio serve started on 0.0.0.0 without a server's key"
[[ $(logs_of "$refused") == *XRIO_API_KEY* ]] ||
  fail "xrio serve without a server's key ended with $status, without naming XRIO_API_KEY: $(logs_of "$refused")"

# With a server's key, at a hard core size limit of 0, so that the limit
# alone can end it: nothing of the image's may run.
create --env XRIO_API_KEY --ulimit core=0 "$image"
limited=$made
docker start "$limited" > /dev/null
status="$(ended "$limited" "the image at a hard core size limit of 0")"
[[ $status != 0 && $(logs_of "$limited") == *"--ulimit core=1"* ]] ||
  fail "the image at a hard core size limit of 0 ended with $status, without asking for --ulimit core=1: $(logs_of "$limited")"
[[ $(logs_of "$limited") != *"http://"* ]] || fail "the image at a hard core size limit of 0 started xrio serve"

# With the key and no core size limit: the Engine must run at 1 byte.
create --env XRIO_API_KEY --ulimit core=-1 "$image"
serving=$made
docker start "$serving" > /dev/null
for _ in $(seq 60); do
  [[ $(docker logs "$serving" 2> /dev/null) =~ (^|$'\n')http://0\.0\.0\.0:8080 ]] && break
  [[ $(docker inspect --format '{{.State.Running}}' "$serving") == true ]] ||
    fail "xrio serve ended: $(logs_of "$serving")"
  sleep 1
done
[[ $(docker logs "$serving" 2> /dev/null) =~ (^|$'\n')http://0\.0\.0\.0:8080 ]] ||
  fail "xrio serve did not say it listens on 0.0.0.0:8080 within 60 s: $(logs_of "$serving")"

# The Engine is the child of tini, the container's first process, that runs
# xrio serve; tini's other children are what the browser leaves to it, as its
# crash handler.
engine=''
for child in $(docker exec "$serving" cat /proc/1/task/1/children); do
  [[ $(docker exec "$serving" cat "/proc/$child/cmdline" | tr '\0' ' ') == *"/xrio serve "* ]] && engine=$child
done
[[ -n $engine ]] || fail "no child of the container's first process runs xrio serve"
uid="$(docker exec "$serving" awk '/^Uid:/ { print $2 }' "/proc/$engine/status")"
[[ $uid == "${user%%:*}" ]] || fail "the Engine runs as user $uid, not the image's ${user%%:*}"
core="$(docker exec "$serving" awk '/^Max core file size/ { print $5, $6 }' "/proc/$engine/limits")"
[[ $core == "1 1" ]] || fail "the Engine's core size limit, soft and hard, is '$core', not '1 1'"

echo "check-image.sh: $image passed"
