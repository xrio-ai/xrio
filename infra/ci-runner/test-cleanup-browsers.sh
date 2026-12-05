#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Ends every browser in its container while testing real process cleanup.
# Run only in CI, in a part of the check that starts no browser suite.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'Browser cleanup tests run only in GitHub Actions inside a dedicated Docker runner container.' >&2
  exit 1
fi

# Every job must clean up before it can start a browser, even a job that
# otherwise skips its browser checks. Keep this assertion independent of names,
# but for check, the required check, whose one step reads its parts' results:
# it checks nothing out, as test-ci-workflow.mjs holds it, and starts no
# browser.
awk '
  /^jobs:$/ { jobs = 1; next }
  !jobs { next }
  /^  [[:alnum:]_-]+:$/ {
    if (job && !cleaned) exit 1
    job = $1; step = 0; cleaned = (job == "check:")
  }
  job == "check:" { next }
  /^      - / {
    step++
    if (step == 1 && $0 !~ /uses: actions\/checkout@/) exit 1
    if (step > 2 && !cleaned) exit 1
    if (step == 2 && $0 ~ /run: bash infra\/ci-runner\/cleanup-browsers.sh$/) cleaned = 1
  }
  /^        run: bash infra\/ci-runner\/cleanup-browsers.sh$/ && step == 2 { cleaned = 1 }
  step == 2 && /^      (- |  )(if|continue-on-error):/ { exit 1 }
  END { if (!job || !cleaned) exit 1 }
' "$here/../../.github/workflows/ci.yml" || {
  echo 'FAIL: every CI job must run browser cleanup immediately after checkout' >&2
  exit 1
}

fixture="$(mktemp -d)"
readonly here fixture
fail() { echo "FAIL: $*" >&2; exit 1; }
pids=()
starts=()
# shellcheck source=../../tests/process-start.sh
source "$here/../../tests/process-start.sh"
# Notes process $1 for the cleanup, with its start read now, as it is started.
own() {
  pids+=("$1")
  starts+=("$(start_of "$1")")
}
# Each still running is killed, on success too, as the `sleep` the cleanup
# under test leaves is, but only while it has the start noted for it
# (process-start.sh): the cleanup under test ends three of these first, and
# the shell collects each as soon as it ends.
cleanup() {
  local index
  for index in "${!pids[@]}"; do
    signal_if_started KILL "${pids[index]}" "${starts[index]}" 2>/dev/null || true
  done
  if ((${#pids[@]})); then wait "${pids[@]}" 2>/dev/null || true; fi
  rm -rf "$fixture"
}
trap cleanup EXIT

# Executable names match the shipped browsers, but these processes cannot
# touch the network or launch Chromium's sandbox. Each runs until it is ended,
# however long the machine takes to get the test to the cleanup.
cp /bin/sleep "$fixture/chrome"
cp /bin/sleep "$fixture/chrome_crashpad_handler"
mkdir "$fixture/stubborn"
cp /bin/bash "$fixture/stubborn/chrome"
# The browser fixture executes its command half a second late, as a job
# started first can on a busy machine, so that a run without the wait for it
# below fails, unless the test itself is held up longer than that: without
# it, 5 runs of 5 failed.
{
  sleep 0.5
  exec "$fixture/chrome" infinity
} &
browser=$!
own "$browser"
"$fixture/chrome_crashpad_handler" infinity &
crashpad=$!
own "$crashpad"
# shellcheck disable=SC2016 # The fixture shell expands its positional argument.
"$fixture/stubborn/chrome" -c 'trap "" TERM; echo ready > "$1"; while :; do sleep 0.1; done' fixture "$fixture/ready" &
stubborn=$!
own "$stubborn"
sleep infinity &
unrelated=$!
own "$unrelated"
# The cleanup lists browsers by the name ps gives a process's executable, and a
# background job is a copy of this shell, with its name, until it executes
# its command. So the cleanup runs only once each fixture runs the executable
# it names, and once the TERM-ignoring one has set its trap; on a busy
# machine, a job started first can be the last to run. The bound only ends a
# run that cannot get there.
# Runs the command in $2 onward until it succeeds, 600 tries 0.1 s apart,
# then fails with $1.
wait_until() {
  local failure=$1
  shift
  for _ in {1..600}; do
    "$@" && return 0
    sleep 0.1
  done
  fail "$failure"
}
# Succeeds once process $1 runs the executable ps names $2.
runs() { [[ $(cat "/proc/$1/comm" 2>/dev/null) == "$2" ]]; }
wait_until 'the browser fixture did not start' runs "$browser" chrome
# comm holds the first 15 characters of the executable's name.
wait_until 'the crash handler fixture did not start' runs "$crashpad" chrome_crashpad
wait_until 'the TERM-ignoring browser fixture did not start' test -f "$fixture/ready"

if ! bash "$here/cleanup-browsers.sh" > "$fixture/log" 2>&1; then
  cat "$fixture/log"
  fail 'the cleanup command failed'
fi
cat "$fixture/log"
for pid in "$browser" "$crashpad" "$stubborn"; do
  if kill -0 "$pid" 2>/dev/null; then
    echo "FAIL: browser process $pid survived job-start cleanup" >&2
    exit 1
  fi
  grep -q "SIGTERM pid=$pid " "$fixture/log" || fail "cleanup did not log SIGTERM for browser process $pid"
done
grep -q "SIGKILL pid=$stubborn " "$fixture/log" || fail 'cleanup did not escalate the TERM-ignoring browser to SIGKILL'
kill -0 "$unrelated" || fail 'cleanup ended an unrelated process'
if ! bash "$here/cleanup-browsers.sh" > "$fixture/empty" 2>&1; then
  cat "$fixture/empty"
  fail 'the empty second cleanup failed'
fi
grep -qx 'No browser processes to end.' "$fixture/empty" || fail 'the empty second cleanup did not log an empty process list'
echo 'Browser cleanup tests passed.'
