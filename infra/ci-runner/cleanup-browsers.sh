#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run at job start or after the cancellation wrapper stops this job's command.
# A runner container takes one job at a time, so every browser here belongs to
# this job or an earlier one. The wrapper prevents further browser starts.
# Never use this on the build host, where other tasks have live browsers.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'Browser cleanup runs only in GitHub Actions inside a dedicated Docker runner container.' >&2
  exit 1
fi

browser_processes() {
  # comm is the executable name, truncated to 15 characters. Crashpad is
  # detached from Chrome, and sandboxed Chrome children may have other groups.
  # Zombies have already ended and are left for the runner to reap.
  ps -eo pid=,ppid=,pgid=,etimes=,stat=,comm= | awk '
    $5 !~ /^Z/ && ($6 == "chrome" || $6 == "chrome_crashpad") {
      print $1, $6, $2, $3, $4
    }
  '
}

signal_browsers() {
  local signal=$1 processes=$2 pid name parent group age
  while read -r pid name parent group age; do
    [[ -n $pid ]] || continue
    echo "$signal pid=$pid executable=$name parent=$parent group=$group age-seconds=$age"
    # A process may have exited between the snapshot and the signal. The
    # final scan below still fails the job if anything could not be stopped.
    kill -s "$signal" "$pid" 2>/dev/null || true
  done <<< "$processes"
}

processes=$(browser_processes)
if [[ -z $processes ]]; then
  echo 'No browser processes to end.'
  exit 0
fi
signal_browsers SIGTERM "$processes"
sleep 2
# Rescan because shutdown may have started children after the first snapshot.
signal_browsers SIGKILL "$(browser_processes)"
for _ in {1..20}; do
  processes=$(browser_processes)
  if [[ -z $processes ]]; then
    echo 'All browser processes ended.'
    exit 0
  fi
  sleep 0.1
done
echo "::error::Browser processes survived cleanup. Restart this runner's container before running another job." >&2
echo "$processes" >&2
exit 1
