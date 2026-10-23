#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Removes from /tmp, or the directory given, what earlier jobs left there:
# the directories and files of tests that failed or were cancelled before
# their own cleanup ran, and those of browsers they killed. Nothing else
# removes them while the runner's container runs, and in a /tmp kept in
# memory they would hold memory until it restarts.
#
# Run at a job's start, once the browser cleanup has ended earlier jobs'
# browsers. A runner takes one job at a time, so whatever is there and older
# than this job's Runner.Worker, the runner's process for the job, is an
# earlier job's. Older by the time each file was created or last changed
# (its ctime), which no copy or archive can set back, unlike the time it was
# written. A directory goes only if everything in it is that old and this
# user's, and holds no socket or pipe: the runner's own sockets and pipes
# stay, and so does whatever this job, or another user, has put anywhere in
# /tmp.
set -euo pipefail
directory=${1:-/tmp}

# When this job's Runner.Worker started, in seconds since the epoch: the
# nearest ancestor of that name, since the runner starts each step from it.
worker_start() {
  local pid=$$
  while ((pid > 1)); do
    if [[ $(<"/proc/$pid/comm") == Runner.Worker ]]; then
      echo $(($(date +%s) - $(ps -o etimes= -p "$pid")))
      return
    fi
    pid=$(awk '$1 == "PPid:" { print $2 }' "/proc/$pid/status")
  done
  return 1
}

# Without one, nothing tells an earlier job's files from this job's, so it
# removes nothing.
if ! start=$(worker_start); then
  echo "::warning::No Runner.Worker among this process's ancestors, so nothing in $directory was removed"
  exit 0
fi
# Two seconds earlier, since the elapsed time ps gives is whole seconds, and
# a file's time can fall in the same second as the start.
before=$((start - 2))
uid=$(id -u)

# Whether the entry, or anything in it, is this job's or another user's, or
# a socket, pipe or device.
kept() {
  [[ -n $(find "$1" \( -newerct "@$before" -o ! -user "$uid" -o ! \( -type d -o -type f -o -type l \) \) \
    -print -quit 2>/dev/null) ]]
}

# What cannot be removed is reported, never fatal: it costs memory, not the job.
removed=0
while IFS= read -r -d '' entry; do
  if kept "$entry"; then
    continue
  elif rm -rf -- "$entry"; then
    removed=$((removed + 1))
  else
    echo "::warning::Could not remove $entry, which an earlier job left"
  fi
done < <(find "$directory" -mindepth 1 -maxdepth 1 -user "$uid" \( -type d -o -type f \) \
  ! -newerct "@$before" -print0)
echo "Removed $removed entries that earlier jobs left in $directory."
