#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs a CI step's test command: the browser suites', and the static part's
# pnpm check. Its name is older than that use, from when it ran the browser
# suites alone.
#
# The workflow must exec this wrapper so the runner's cancellation signal
# reaches it. The test spawner gives each browser a separate group, so browser
# cleanup selects this job's browser processes by executable name afterward.
#
# With XRIO_MEMORY_CHECK set to the step's name, it also records how much
# memory the container held while the command ran, with
# browser/tools/asan_resources.py, then prints that and fails the step when it
# came too close to the runner's limit (check-memory.py). With
# XRIO_MEMORY_CEILING set to none as well, it fails the step on an oom or an
# oom_kill alone, for a step whose peak the ceiling does not fit; any other
# value of it, an empty one included, is refused.
#
# The command runs in a turn of the server's (turn.sh), which it takes first
# and holds until it ends: one turn, or XRIO_SUITE_TURNS of them, 1 or 2, as
# the static part's pnpm check takes. The runner reads the turns, and the
# deployed turn.sh, through read-only mounts (remote.sh). A job's steps
# together wait at most turn_wait_minutes for their turns, and no command
# starts after that; a step that would wait longer fails, saying so in a line
# of its own, and the job's timeout-minutes is its tests' time plus that
# bound. A runner without the mounts, as one started before them, runs the
# command without a turn and says so.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'CI test commands require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
if (($# == 0)); then
  echo 'usage: run-browser-tests.sh <command> [argument...]' >&2
  exit 2
fi
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
readonly here
memory_check=${XRIO_MEMORY_CHECK:-}
check_options=()
if [[ -v XRIO_MEMORY_CEILING ]]; then
  if [[ $XRIO_MEMORY_CEILING != none ]]; then
    echo "XRIO_MEMORY_CEILING must be unset or none, not '$XRIO_MEMORY_CEILING'." >&2
    exit 2
  fi
  check_options=(--no-ceiling)
fi
if ((${#check_options[@]})) && [[ -z $memory_check ]]; then
  echo 'XRIO_MEMORY_CEILING needs XRIO_MEMORY_CHECK, the step whose memory is checked.' >&2
  exit 2
fi
memory=
recorder=0
command_process=0
# shellcheck disable=SC2329 # Only the runner's signal traps invoke this handler.
cancel() {
  trap '' INT TERM
  # Cover cancellation between starting the command and assigning its PID.
  if ((command_process == 0)) && [[ ${!:-0} != "$recorder" ]]; then command_process=${!:-0}; fi
  if ((command_process > 0)); then
    echo "Stopping cancelled test command group $command_process"
    # The leader may not have called setsid yet. Stop it as well as its group,
    # then prevent any worker from starting browsers during browser cleanup.
    kill -TERM -- "$command_process" "-$command_process" 2>/dev/null || true
    sleep 0.1
    kill -KILL -- "$command_process" "-$command_process" 2>/dev/null || true
    wait "$command_process" 2>/dev/null || true
  fi
  if ((recorder > 0)); then
    touch "$memory/stopped"
    wait "$recorder" 2>/dev/null || true
    rm -rf "$memory"
  fi
  bash "$here/cleanup-browsers.sh"
  exit 130
}
trap 'cancel' INT TERM

readonly turn_wait_minutes=20
readonly turn_script=${XRIO_TURN_SCRIPT:-/opt/xrio-ci-runner/turn.sh}
suite_turns=${XRIO_SUITE_TURNS:-1}
if [[ $suite_turns != 1 && $suite_turns != 2 ]]; then
  echo "XRIO_SUITE_TURNS must be 1 or 2, not '$suite_turns'." >&2
  exit 2
fi
turn_locks=()
if [[ -f $turn_script ]]; then
  export XRIO_TURNS=${XRIO_TURNS:-/opt/xrio-turns}
  # shellcheck source=turn.sh
  source "$turn_script"
  # What the job's earlier steps waited, in whole seconds: each step passes
  # its wait on rounded down, so a job's three wrapped steps can wait up to
  # about 3 s more than the bound in all.
  waited_file=${RUNNER_TEMP:-/tmp}/xrio-turn-waited
  waited=$(cat "$waited_file" 2>/dev/null || echo 0)
  [[ $waited =~ ^[0-9]+$ ]] || waited=0
  asked=$(date +%s%N)
  # This step's own wait is held to the bound in microseconds: whole seconds
  # would let it take its turns up to a second after the bound.
  started=${EPOCHREALTIME/[.,]/}
  deadline=$((started + (turn_wait_minutes * 60 - waited) * 1000000))
  # Microseconds left of the bound, and a count of them as seconds.
  left_now() { left=$((deadline - ${EPOCHREALTIME/[.,]/})); }
  as_seconds() { printf '%d.%06d' $(($1 / 1000000)) $(($1 % 1000000)); }
  said=''
  taken=0
  turn_why='its earlier steps waited the whole bound'
  # Each try, and the wait for the queue's lock within it, starts only while
  # the bound has time left, and that wait is held to the time left. A try
  # that started in time can still end after the bound on a slow machine, so
  # the bound is read again once the turns are taken, and turns taken after
  # it are given back: no step is given its turns after the bound. What the
  # step does from then until its command starts (the log lines, and the
  # memory recorder's start) is its own running, inside the 30 minutes its
  # job keeps for the tests; the bound is not read again before the command.
  while left_now && ((left > 0)); do
    turn_lock_seconds=$(as_seconds "$left")
    if turn_try "$suite_turns" "$asked"; then
      left_now
      if ((left > 0)); then
        taken=1
      else
        turn_release
        turn_why='its turns came only after the bound'
      fi
      break
    fi
    if [[ $turn_why != "$said" ]]; then echo "Waiting for a turn of the server's: $turn_why."; fi
    said=$turn_why
    left_now
    if ((left >= 2000000)); then sleep 2; elif ((left > 0)); then sleep "$(as_seconds "$left")"; fi
  done
  waited_now=$((waited + (${EPOCHREALTIME/[.,]/} - started) / 1000000))
  echo "$waited_now" >"$waited_file"
  if ((!taken)); then
    echo "::error::This job waited $turn_wait_minutes minutes for the server's turns and gives up: $turn_why." >&2
    exit 1
  fi
  echo "Took $( ((suite_turns == 1)) && echo "turn ${turn_numbers[*]}" || echo "turns ${turn_numbers[*]}") of $turn_count after $((waited_now - waited)) s."
else
  echo "::warning::This runner has no turns of the server's ($turn_script): the command runs without one."
fi
# Runs its arguments without this wrapper's turns, so that nothing the
# command leaves running holds them.
without_turns() {
  local fd
  for fd in "${turn_locks[@]}"; do exec {fd}<&-; done
  exec "$@"
}
if [[ -n $memory_check ]]; then
  memory=$(mktemp -d)
  # The container's own cgroup. The record reads its starting counts, then
  # creates started, which the command waits for.
  without_turns python3 "$here/../../browser/tools/asan_resources.py" /sys/fs/cgroup "$memory_check" "$memory/resources.tsv" "$memory" &
  recorder=$!
  until [[ -e $memory/started ]] || ! kill -0 "$recorder" 2>/dev/null; do sleep 0.05; done
  if [[ ! -e $memory/started ]]; then
    echo "::error::Could not read the container's memory from /sys/fs/cgroup for the $memory_check step." >&2
    exit 1
  fi
fi
without_turns setsid -- "$@" &
command_process=$!
status=0
wait "$command_process" || status=$?
if ((recorder > 0)); then
  touch "$memory/stopped"
  memory_status=0
  wait "$recorder" || memory_status=$?
  # Nothing of the record is left for a cancellation to stop.
  recorder=0
  if ((memory_status != 0)); then
    echo "::error::The memory record of the $memory_check step failed." >&2
  elif ! python3 "$here/check-memory.py" "${check_options[@]}" "$memory/resources.tsv"; then
    memory_status=1
  fi
  rm -rf "$memory"
  if ((status == 0)); then status=$memory_status; fi
fi
exit "$status"
