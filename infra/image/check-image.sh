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
# - the image holds the license text of each thing the Dockerfile puts in it,
#   where this list says:
#   - Node.js, whose executable alone it copies: /licenses/node/LICENSE, the
#     file of the download the executable comes from, whose SHA-256 the
#     Dockerfile beside this script pins as NODE_LICENSE_SHA256;
#   - the location database: its credit, /licenses/LOCATION_DATABASE_NOTICE.txt,
#     apps/xrio/LOCATION_DATABASE_NOTICE.txt as this checkout holds it, byte
#     for byte, so that its words have one place;
#   - the xrio package, and start.sh, the image's entry point, which this
#     repository holds under the package's license: in the package's folder,
#     its LICENSE and NOTICE, as this checkout's apps/xrio holds them, byte
#     for byte, and THIRD_PARTY_NOTICES.txt, which the package's build
#     writes, not empty;
#   - the browser: its credits, which it shows at chrome://credits, in its
#     resources.pak, as browser-credits.mjs, beside this script, finds them;
#     and its fonts, in its xrio_fonts folder, each file this checkout's
#     browser/fonts/sources.txt names, the fonts' licenses among them, with
#     the SHA-256 that file gives;
#   - each Ubuntu package installed, the base image's and those the
#     Dockerfile installs, the fonts the libraries bring among them: its
#     /usr/share/doc/<package>/copyright, which the base image keeps when it
#     leaves out the rest of a package's documents;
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

# As in_image, with the file $2 as the command's standard input.
in_image_reading() {
  create --interactive --entrypoint /bin/sh "$image" -c "$1"
  docker start --attach --interactive "$made" < "$2"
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

# The license texts, in the order of the list above. Each check's output
# goes to a file of its own, whose first lines a failure gives.
first_lines() {
  head -n 3 -- "$1"
}

# Fails unless the image holds the file $1 and it is this checkout's $2,
# byte for byte.
holds_from_checkout() {
  in_image "cat -- '$1'" > "$work/copy" 2> /dev/null || fail "the image has no $1"
  cmp -s -- "$work/copy" "$root/$2" || fail "$1 is not $2 as this checkout holds it"
}

node_license="$(sed -n 's/^ARG NODE_LICENSE_SHA256=\([0-9a-f]\{64\}\)$/\1/p' "$here/Dockerfile")"
[[ $node_license =~ ^[0-9a-f]{64}$ ]] || fail "the Dockerfile beside this script does not pin NODE_LICENSE_SHA256 once"
in_image "echo '$node_license  /licenses/node/LICENSE' | sha256sum -c --quiet -" > "$work/node" 2>&1 ||
  fail "/licenses/node/LICENSE is missing, or is not the file NODE_LICENSE_SHA256 pins: $(first_lines "$work/node")"

holds_from_checkout /licenses/LOCATION_DATABASE_NOTICE.txt apps/xrio/LOCATION_DATABASE_NOTICE.txt

package=/opt/xrio/lib/node_modules/xrio-dev
holds_from_checkout "$package/LICENSE" apps/xrio/LICENSE
holds_from_checkout "$package/NOTICE" apps/xrio/NOTICE
in_image "[ -s $package/THIRD_PARTY_NOTICES.txt ]" || fail "the image has no $package/THIRD_PARTY_NOTICES.txt, or it is empty"

in_image_reading 'node --input-type=module - /opt/xrio/browser/resources.pak' "$here/browser-credits.mjs" > "$work/credits" 2>&1 ||
  fail "the browser's credits are missing: $(first_lines "$work/credits")"

# Each file of xrio_fonts that sources.txt names, as `<SHA-256>  <path>`.
awk '!/^#/ && NF { print $2 "  /opt/xrio/browser/xrio_fonts/" $1 }' "$root/browser/fonts/sources.txt" > "$work/fonts"
[[ -s $work/fonts ]] || fail "browser/fonts/sources.txt names no file"
in_image_reading 'sha256sum -c --quiet -' "$work/fonts" > "$work/fonts-checked" 2>&1 ||
  fail "the browser's fonts are not each file browser/fonts/sources.txt names: $(first_lines "$work/fonts-checked")"

# Each installed package, by name, with no copyright file; and the shell's
# failure if dpkg lists none.
# shellcheck disable=SC2016 # expanded in the container
in_image 'set -eu
packages="$(dpkg-query -W -f "\${db:Status-Abbrev} \${binary:Package}\n")"
[ -n "$packages" ]
echo "$packages" | while read -r status name; do
  [ "$status" != ii ] || [ -f "/usr/share/doc/${name%%:*}/copyright" ] || echo "$name"
done' > "$work/copyrights" || fail "dpkg lists no package"
[[ ! -s $work/copyrights ]] ||
  fail "no /usr/share/doc/<package>/copyright for: $(tr '\n' ' ' < "$work/copyrights")"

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
