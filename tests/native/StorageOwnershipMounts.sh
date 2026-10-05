#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercise real file bind mounts through the daemon, without fixture mount privileges.
set -euo pipefail
umask 077
if [[ $# != 2 || $(uname -s) != Linux || $(id -u) == 0 ]]; then
 printf 'Usage: StorageOwnershipMounts.sh /absolute/helper-build TRUSTED_RUNNER_IMAGE (non-root Linux)\n' >&2
 exit 2
fi
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
build=$(cd "$1" && pwd -P)
image=$2
fixture_user=$(id -u):$(id -g)
test -x "$build/xrio_browser_owner"
fixture=$(mktemp -d "${TMPDIR:-/tmp}/xrio-record-mount-XXXXXX")
fixture_identity=$(cat /proc/sys/kernel/random/uuid)
[[ $fixture_identity =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]
containers=()
cleanup() {
 local result=$? contained=true name state running paused identity
 trap - EXIT
 trap '' TERM INT HUP
 for name in "${containers[@]}"; do
  if ! state=$(timeout --foreground -k 5s 10s docker inspect --format '{{.State.Running}} {{.State.Paused}} {{index .Config.Labels "xrio.storage-mount-id"}}' "$name"); then
   contained=false
   continue
  fi
  read -r running paused identity <<< "$state"
  if [[ $identity != "$fixture_identity" ]]; then
   contained=false
   continue
  fi
  if [[ $paused == true ]]; then
   timeout --foreground -k 5s 10s docker unpause "$name" >/dev/null || true
  fi
  if [[ $running == true ]]; then
   timeout --foreground -k 5s 10s docker kill "$name" >/dev/null || true
  fi
  # Non-forcing removal succeeds only after the daemon contains this object.
  # Missing/uncertain objects retain files rather than inferring termination.
  if ! timeout --foreground -k 5s 10s docker rm "$name" >/dev/null; then
   contained=false
  fi
 done
 if [[ $contained == true ]]; then
  rm -r -- "$fixture"
 else
  printf 'Container cleanup is uncertain; retained private fixture: %s\n' "$fixture" >&2
  result=2
 fi
 exit "$result"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
mkdir -m 700 "$fixture/home" "$fixture/sources"
program=StorageOwnership.py
records=(root identity owner)
case ${XRIO_STORAGE_MOUNT_SUITE:-ownership} in
 ownership) ;;
 completion)
  program=StorageCompletion.py
  records+=(writers-stopped)
  test -x "$build/xrio_browser_owner_fixture"
  ;;
 launch)
  program=StorageOwnerLaunch.py
  test -x "$build/xrio_browser_owner_fixture"
  ;;
 retirement)
  program=StorageRetirement.py
  records=(retirement pending browser-data)
  test -x "$build/xrio_browser_owner_fixture"
  ;;
 discard)
  program=StorageDiscard.py
  records=(root discard discard-pending browser-data)
  test -x "$build/xrio_browser_owner_fixture"
  ;;
 acknowledgment)
  program=StorageAcknowledgment.py
  records=(root retirement)
  ;;
 *) printf 'Unknown storage mount suite\n' >&2; exit 2 ;;
esac
sha256sum "$0" "$repo/tests/native/$program" "$repo/browser/xrio/process/storage_ownership.cc" "$build/xrio_browser_owner"
run_fixture() {
 local fixture_case=$1 name client_status state running process status exit_code
 shift
 name=xrio-record-mount-$fixture_identity-${#containers[@]}
 # Assign the identity before creation, so lost client replies cannot orphan it.
 containers+=("$name")
 timeout --foreground -k 5s 15s docker create --name "$name" \
  --label "xrio.storage-mount-owner-root=$(dirname "$fixture")" --label "xrio.storage-mount-id=$fixture_identity" \
  --network none --user "$fixture_user" --cap-drop ALL \
  --security-opt no-new-privileges --security-opt seccomp="$repo/infra/ci-runner/seccomp.json" \
  --memory 1g --pids-limit 512 --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  -e XRIO_MOUNT_PROGRAM="$program" -e XRIO_MOUNT_CASE="$fixture_case" -e XRIO_STORAGE_MOUNT_HOLD="${XRIO_STORAGE_MOUNT_HOLD:-0}" -v "$repo:/work:ro" -v "$build:/build:ro" \
  -v "$fixture/home:/fixture" "$@" -w /work --entrypoint /bin/bash \
  "$image" \
  -c 'if [[ $XRIO_STORAGE_MOUNT_HOLD == 1 ]]; then sleep 30s; fi; arguments=(--owner /build/xrio_browser_owner --case "$XRIO_MOUNT_CASE" --mounted-home /fixture); if [[ $XRIO_MOUNT_PROGRAM == StorageCompletion.py || $XRIO_MOUNT_PROGRAM == StorageRetirement.py || $XRIO_MOUNT_PROGRAM == StorageOwnerLaunch.py || $XRIO_MOUNT_PROGRAM == StorageDiscard.py ]]; then arguments+=(--writer /build/xrio_browser_owner_fixture); fi; timeout --foreground -k 10s 30s python3 "tests/native/$XRIO_MOUNT_PROGRAM" "${arguments[@]}"; result=$?; cat /sys/fs/cgroup/pids.events /sys/fs/cgroup/memory.events; exit "$result"' > "$fixture/$name.id" || return 2
 if timeout --foreground -k 5s 45s docker start --attach "$name"; then
  client_status=0
 else
  client_status=$?
 fi
 state=$(timeout --foreground -k 5s 10s docker inspect --format '{{.State.Running}} {{.State.Pid}} {{.State.Status}} {{.State.ExitCode}}' "$name") || return 2
 read -r running process status exit_code <<< "$state"
 if [[ $running != false || $process != 0 || $status != exited || ! $exit_code =~ ^[0-9]{1,3}$ ]] || (( exit_code > 255 )); then
  return 2
 fi
 if (( exit_code == 0 && client_status != 0 )); then return 2; fi
 return "$exit_code"
}
run_fixture prepare-record-mount
run_id=abcdef0123456789abcdef0123456789
for name in "${records[@]}"; do
 case "$name" in
  root) source=$fixture/home/storage/root ;;
  discard) source=$fixture/home/storage/discarded-$run_id ;;
  discard-pending) source=$fixture/home/pending/storage/discarded-$run_id.pending ;;
  retirement) source=$fixture/home/storage/retired-$run_id ;;
  pending) source=$fixture/home/pending/storage/retired-$run_id.pending ;;
  browser-data) source=$fixture/home/storage/$run_id/profile/nested/data ;;
  *) source=$fixture/home/storage/$run_id/$name ;;
 esac
 cp -p "$source" "$fixture/sources/$name"
done
hash_roots=("$fixture/home" "$fixture/sources")
if [[ $program == StorageRetirement.py || $program == StorageDiscard.py ]]; then hash_roots=("$fixture/sources"); fi
find "${hash_roots[@]}" -type f -print0 | sort -z | xargs -0 sha256sum > "$fixture/before.txt"
result=0
for name in "${records[@]}"; do
 case "$name" in
  root) fixture_case=mounted-root-record; target=/fixture/storage/root ;;
  identity) fixture_case=mounted-run-record; target=/fixture/storage/$run_id/identity ;;
  owner) fixture_case=mounted-owner-lease; target=/fixture/storage/$run_id/owner ;;
  writers-stopped) fixture_case=mounted-completion-receipt; target=/fixture/storage/$run_id/writers-stopped ;;
  discard) fixture_case=mounted-discard-record; target=/fixture/storage/discarded-$run_id ;;
  discard-pending) fixture_case=mounted-discard-pending; target=/fixture/pending/storage/discarded-$run_id.pending ;;
  retirement) fixture_case=mounted-retirement-record; target=/fixture/storage/retired-$run_id ;;
  pending) fixture_case=mounted-retirement-pending; target=/fixture/pending/storage/retired-$run_id.pending ;;
  browser-data) fixture_case=mounted-browser-data; target=/fixture/storage/$run_id/profile/nested/data ;;
 esac
 set +e
 run_fixture "$fixture_case" --mount "type=bind,src=$fixture/sources/$name,dst=$target"
 status=$?
 set -e
 printf '%s exit=%s\n' "$fixture_case" "$status"
 if [[ $status != 0 ]]; then result=1; fi
done
find "${hash_roots[@]}" -type f -print0 | sort -z | xargs -0 sha256sum > "$fixture/after.txt"
diff "$fixture/before.txt" "$fixture/after.txt"
exit "$result"
