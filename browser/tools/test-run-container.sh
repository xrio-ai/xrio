#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks run_container against a stand-in for docker: the container gets the
# shell's input and its status comes back, and stopping the shell removes the
# container.
set -euo pipefail
[[ $(uname -s) == Linux ]] || { echo 'This test requires Linux.' >&2; exit 1; }
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../tests/process-start.sh
source "$here/../../tests/process-start.sh"
work=$(mktemp -d)
# A stand-in client or container left by a failed check would run until killed.
# Each is killed only while it has the start the stand-in wrote beside its ID
# as it began (process-start.sh), so that an ID the system has given another
# process since the stand-in ended is not signalled.
cleanup() {
  local process
  for process in "$work"/*.pid "$work"/*.container; do
    [[ -s $process && -s $process.start ]] || continue
    signal_if_started KILL "$(<"$process")" "$(<"$process.start")" 2>/dev/null || true
  done
  rm -rf "$work"
}
trap cleanup EXIT
mkdir "$work/bin"
# docker's stand-in, which writes its own ID, and its container's, each with its
# start beside it. `run --name <name>` reads its input, then exits with the
# status the input names, or, given "wait", runs until `rm --force <name>`,
# ignoring signals, as a client that passes them on to a container's bash
# does. Given "slow", it first takes a second to create the container. Given
# "orphan", it takes a second, starts a container that runs until removed, and
# ends, and a removal that looked before the container existed answers only
# once the client has ended.
cat >"$work/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
dir=$STAND_IN_DIR
# shellcheck source=/dev/null
source "$PROCESS_START"
case $1 in
  run)
    [[ $2 == --name ]] || exit 125
    name=$3
    trap '' HUP INT TERM
    input=$(cat)
    printf '%s\n' "$input" >"$dir/$name.input"
    echo $$ >"$dir/$name.pid"
    start_of $$ >"$dir/$name.pid.start"
    if [[ $input == slow || $input == orphan ]]; then sleep 1; fi
    : >"$dir/$name.created"
    case $input in
      wait | slow)
        until [[ -e $dir/$name.removed ]]; do sleep 0.1; done
        exit 137
        ;;
      orphan)
        (
          trap '' HUP INT TERM
          until [[ -e $dir/$name.removed ]]; do sleep 0.1; done
        ) </dev/null >/dev/null 2>&1 &
        echo $! >"$dir/$name.container"
        start_of $! >"$dir/$name.container.start"
        exit 0
        ;;
      *) exit "$input" ;;
    esac
    ;;
  rm)
    [[ $2 == --force ]] || exit 125
    name=$3
    if [[ ! -e $dir/$name.created ]]; then
      if [[ $(<"$dir/$name.input") == orphan ]]; then
        while kill -0 "$(<"$dir/$name.pid")" 2>/dev/null; do sleep 0.1; done
      fi
      exit 1
    fi
    [[ ! -e $dir/$name.removed ]] || exit 1
    : >"$dir/$name.removed"
    ;;
esac
SH
chmod +x "$work/bin/docker"
export PATH="$work/bin:$PATH" STAND_IN_DIR=$work PROCESS_START=$here/../../tests/process-start.sh

fail() {
  echo "test-run-container: $*" >&2
  exit 1
}
# Runs run_container in a shell of its own, as run-asan.sh does, for the
# container named $1; exec, so that a job started with it is that shell.
container() { exec bash -c 'source "$1/common.sh" && run_container "$2" --rm' _ "$here" "$1"; }

status=0
(container passing <<<3) || status=$?
[[ $status -eq 3 ]] || fail "the container's status 3 came back as $status"
[[ $(<"$work/passing.input") == 3 ]] || fail "the container did not get the shell's input"
[[ ! -e $work/passing.removed ]] || fail "a container that ended by itself was removed"
echo "Passing: the container got the shell's input and its status came back"

# Each signal once the container runs; TERM while docker still creates it; and
# TERM while the client starts the container and ends, after a removal has
# looked for it.
for stop in HUP:wait INT:wait TERM:wait TERM:slow TERM:orphan; do
  signal=${stop%:*} input=${stop#*:}
  name=stopped-$signal-$input
  ready=$name.created
  if [[ $input != wait ]]; then ready=$name.pid; fi
  # In monitor mode, so that the shell does not start with INT ignored, as a
  # background job otherwise does.
  set -m
  container "$name" <<<"$input" &
  shell=$!
  shell_started=$(start_of "$shell")
  set +m
  for _ in $(seq 100); do
    [[ -e $work/$ready ]] && break
    sleep 0.1
  done
  [[ -e $work/$ready ]] || fail "the container named $name did not start"
  # Only while it is still the job started above, which bash collects as soon as it ends (process-start.sh).
  signal_if_started "$signal" "$shell" "$shell_started" || fail "the shell for $name ended before $signal reached it"
  status=0
  wait "$shell" || status=$?
  [[ $status -eq $((128 + $(kill -l "$signal"))) ]] || fail "the shell stopped by $signal ($input) exited with $status"
  [[ -e $work/$name.removed ]] || fail "the shell stopped by $signal ($input) left its container"
  if kill -0 "$(<"$work/$name.pid")" 2>/dev/null; then fail "the docker client stopped by $signal ($input) still runs"; fi
done
echo "Stopping: a shell stopped by HUP, INT or TERM removed its container, also one docker was still creating or its client started after a removal looked, and its client ended before the shell exited"
