#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Fails when a browser process hit a native fatal assertion, even one no test
# noticed.
#
#   check-browser-logs.sh <directory> [<suite>...]
#
# <directory> holds one stderr file per browser, <suite>-<id>.log, which the
# test launchers write when XRIO_BROWSER_LOG_DIR names it. A renderer or GPU
# process that fails a CHECK or DCHECK prints a FATAL line there and dies, and
# a test can still pass: its page reloads, or it never needed that process.
# Each <suite> named must have left at least one file, and each file must end
# with the line the launchers write once they have read and written all of a
# browser's stderr, so that a launcher that stopped keeping it, or lost some
# of it, cannot pass for a clean run.
set -euo pipefail
if (($# < 1)); then
  echo "usage: $0 <directory> [<suite>...]" >&2
  exit 2
fi
directory=$1
shift
shopt -s nullglob
logs=("$directory"/*.log)
if ((${#logs[@]} == 0)); then
  echo "::error::No browser stderr in $directory: the launchers kept none, so nothing could be checked."
  exit 1
fi
for suite in "$@"; do
  kept=("$directory/$suite"-*.log)
  if ((${#kept[@]} == 0)); then
    echo "::error::No $suite browser stderr in $directory: its launcher kept none."
    exit 1
  fi
done
# Chromium's fatal log lines read [pid:tid:time:FATAL:file:line], for CHECK,
# DCHECK, NOTREACHED and LOG(FATAL) alike. "DCHECK failed" also catches a
# DCHECK logged below FATAL, as a build with configurable DCHECKs does. The
# dangling-pointer check reports with [DanglingPtr] lines under an ERROR line,
# then crashes the process without a FATAL one.
failed=false
status=0
fatal=$(grep -a -n -E ':FATAL:|DCHECK failed|\[DanglingPtr\]' "${logs[@]}") || status=$?
if ((status == 0)); then
  echo "::error::A browser process hit a native fatal assertion:"
  printf '%s\n' "$fatal"
  failed=true
elif ((status != 1)); then
  echo "::error::Could not read the browser stderr in $directory."
  failed=true
fi
complete="[xrio] stderr kept in full"
for log in "${logs[@]}"; do
  last=$(tail -n 1 "$log")
  if [[ $last != "$complete" ]]; then
    echo "::error::$log does not end with \"$complete\", so it may be missing lines: ${last:-it is empty}"
    failed=true
  fi
done
if [[ $failed == true ]]; then
  exit 1
fi
echo "${#logs[@]} browser stderr files, each kept in full, with no native fatal assertion"
