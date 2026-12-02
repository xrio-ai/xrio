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
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'CI test commands require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
if (($# == 0)); then
  echo 'usage: run-browser-tests.sh <command> [argument...]' >&2
  exit 2
fi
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
if [[ -n $memory_check ]]; then
  memory=$(mktemp -d)
  # The container's own cgroup. The record reads its starting counts, then
  # creates started, which the command waits for.
  python3 "$here/../../browser/tools/asan_resources.py" /sys/fs/cgroup "$memory_check" "$memory/resources.tsv" "$memory" &
  recorder=$!
  until [[ -e $memory/started ]] || ! kill -0 "$recorder" 2>/dev/null; do sleep 0.05; done
  if [[ ! -e $memory/started ]]; then
    echo "::error::Could not read the container's memory from /sys/fs/cgroup for the $memory_check step." >&2
    exit 1
  fi
fi
setsid -- "$@" &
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
