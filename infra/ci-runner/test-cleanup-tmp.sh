#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests cleanup-tmp.sh in a directory of its own, under a stand-in for the
# runner's Runner.Worker: a copy of bash by that name, started a few seconds
# after the earlier jobs' entries were made, and before this job's. Linux
# only, as the runners are, with passwordless sudo, as their image has, for
# another user's file.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
fixture="$(mktemp -d)"
readonly here fixture
trap 'sudo -n rm -rf "$fixture"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
sudo -n true || fail 'the test needs passwordless sudo, which the runner image gives'

# What earlier jobs left: entries to remove, and entries to keep because
# something in them is not theirs alone.
tmp=$fixture/tmp
mkdir -p "$tmp/earlier-directory/nested" "$tmp/xrio-widevine-reference-a1B2c3/WidevineCdm" "$tmp/with-socket" "$tmp/with-other-user" "$tmp/reused/nested" \
  "$fixture/bin"
echo profile > "$tmp/earlier-directory/nested/file"
echo leftover > "$tmp/earlier-file"
# A Widevine module's copy the reference case left when its job was
# cancelled before its own cleanup ran: a stand-in, never Google's module.
echo stand-in > "$tmp/xrio-widevine-reference-a1B2c3/WidevineCdm/manifest.json"
touch "$tmp/.earlier-hidden" "$tmp/with-socket/file"
mkfifo "$tmp/runner-pipe"
socket() { python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$1"; }
socket "$tmp/runner-socket"
socket "$tmp/with-socket/socket"
sudo -n touch "$tmp/with-other-user/file"
cp "$(command -v bash)" "$fixture/bin/Runner.Worker"
# Past the two seconds the cleanup allows for the whole seconds it reads.
sleep 4

# The stand-in waits as long again, then makes this job's entries, as a step
# before the cleanup would: new ones, a copy that keeps an earlier file's
# times, and a file in an earlier job's directory.
# shellcheck disable=SC2016 # Expanded by the stand-in, from its arguments.
"$fixture/bin/Runner.Worker" -c '
  sleep 3
  echo checkout > "$1/this-job-file"
  mkdir "$1/this-job-directory"
  cp -p "$1/earlier-file" "$1/this-job-copy"
  echo reused > "$1/reused/nested/this-job-file"
  # Not the last command, which bash would run in its own place.
  bash "$2/cleanup-tmp.sh" "$1"
  exit $?
' stand-in "$tmp" "$here" > "$fixture/log" 2>&1 || { cat "$fixture/log"; fail 'the cleanup failed'; }
cat "$fixture/log"
for entry in earlier-directory earlier-file .earlier-hidden xrio-widevine-reference-a1B2c3; do
  [[ ! -e $tmp/$entry ]] || fail "an earlier job's $entry is still there"
done
for entry in this-job-file this-job-directory this-job-copy reused/nested/this-job-file; do
  [[ -e $tmp/$entry ]] || fail "this job's $entry was removed"
done
[[ -e $tmp/with-other-user/file ]] || fail "another user's file was removed"
[[ -S $tmp/with-socket/socket && -e $tmp/with-socket/file ]] || fail 'a directory holding a socket was removed'
[[ -p $tmp/runner-pipe ]] || fail "the runner's pipe was removed"
[[ -S $tmp/runner-socket ]] || fail "the runner's socket was removed"
grep -qx "Removed 4 entries that earlier jobs left in $tmp." "$fixture/log" || fail 'the log does not count the removals'

# Started outside a runner's job, it finds no Runner.Worker and removes
# nothing, which it says. Run in CI, this test's own ancestors include the
# job's real Runner.Worker, so the cleanup starts orphaned, its parent gone:
# a subshell that waits a second, started in the background by one that
# exits.
# shellcheck disable=SC2016 # Expanded by the inner shell, from its arguments.
bash -c '( (sleep 1; bash "$1/cleanup-tmp.sh" "$2" > "$3" 2>&1; touch "$3.done") & )' \
  outside "$here" "$tmp" "$fixture/outside"
for _ in {1..100}; do
  [[ -e $fixture/outside.done ]] && break
  sleep 0.1
done
[[ -e $fixture/outside.done ]] || fail 'the orphaned cleanup did not finish'
grep -q '::warning::No Runner.Worker' "$fixture/outside" || { cat "$fixture/outside"; fail 'no warning outside a job'; }
! grep -q '^Removed' "$fixture/outside" || fail 'it removed entries outside a job'
echo 'cleanup-tmp.sh tests passed.'
