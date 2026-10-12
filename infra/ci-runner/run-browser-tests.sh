#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The workflow must exec this wrapper so the runner's cancellation signal
# reaches it. The test spawner gives each browser a separate group, so browser
# cleanup selects this job's browser processes by executable name afterward.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'Browser test commands require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
if (($# == 0)); then
  echo 'usage: run-browser-tests.sh <command> [argument...]' >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
readonly here
command_process=0
# shellcheck disable=SC2329 # Only the runner's signal traps invoke this handler.
cancel() {
  trap '' INT TERM
  # Cover cancellation between starting the command and assigning its PID.
  if ((command_process == 0)); then command_process=${!:-0}; fi
  if ((command_process > 0)); then
    echo "Stopping cancelled browser test command group $command_process"
    # The leader may not have called setsid yet. Stop it as well as its group,
    # then prevent any worker from starting browsers during browser cleanup.
    kill -TERM -- "$command_process" "-$command_process" 2>/dev/null || true
    sleep 0.1
    kill -KILL -- "$command_process" "-$command_process" 2>/dev/null || true
    wait "$command_process" 2>/dev/null || true
  fi
  bash "$here/cleanup-browsers.sh"
  exit 130
}
trap 'cancel' INT TERM
setsid -- "$@" &
command_process=$!
status=0
wait "$command_process" || status=$?
exit "$status"
