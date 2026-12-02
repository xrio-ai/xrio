#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Its cancellation case ends every browser in the dedicated CI container, so
# it must run before any browser suite starts.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'CI test command tests require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
here="$(cd "$(dirname "$0")" && pwd)"
fixture=$(mktemp -d)
readonly here fixture
pids=()
starts=()
# shellcheck source=../../tests/process-start.sh
source "$here/../../tests/process-start.sh"
# Notes each of its arguments, a process, for the cleanup, with its start read
# now, as it is started or as its ID is read from the file it wrote.
own() {
  local pid
  for pid in "$@"; do
    pids+=("$pid")
    starts+=("$(start_of "$pid")")
  done
}
# Each still running is killed, but only while it has the start noted for it
# (process-start.sh): two are another process's children, whose IDs come from
# files, and the shell collects a child of its own as soon as it ends.
cleanup() {
  local index
  for index in "${!pids[@]}"; do
    signal_if_started KILL "${pids[index]}" "${starts[index]}" 2>/dev/null || true
  done
  if ((${#pids[@]})); then wait "${pids[@]}" 2>/dev/null || true; fi
  rm -rf "$fixture"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# The state `ps` gives process $1, such as S, R or Z, or nothing once it is gone.
state_of() {
  local state
  state=$(ps -o stat= -p "$1") || return 0
  echo "${state// /}"
}
# Whether process $1 still runs. One that has ended stays a zombie until its
# parent reaps it, which an orphan's new parent may do late or never, and
# `kill -0` still finds a zombie.
running() {
  local state
  state=$(state_of "$1")
  [[ -n $state && $state != Z* ]]
}

# A process that has exited stays a zombie while its parent does not reap it.
# The shell starts a child, then replaces its own program with `sleep 10`,
# which never reaps. The child waits for that before it exits, since the shell
# would reap it if it exited earlier, and stops waiting if the shell is gone.
# In the child, `$$` is still the shell's process ID.
bash -c '{ while [[ -e /proc/$$ && $(< "/proc/$$/comm") != sleep ]]; do sleep 0.01; done; } &
  echo "$!" > "$1/zombie.pid"; exec sleep 10' reaper "$fixture" &
own "$!"
zombie=
for _ in {1..50}; do
  [[ -s $fixture/zombie.pid ]] && zombie=$(cat "$fixture/zombie.pid")
  [[ -n $zombie && $(state_of "$zombie") == Z* ]] && break
  sleep 0.1
done
[[ $(state_of "$zombie") == Z* ]] || fail 'the zombie fixture made no zombie'
kill -0 "$zombie" 2>/dev/null || fail "kill -0 did not find zombie $zombie"
! running "$zombie" || fail "zombie $zombie counted as a running process"

# The runner signals its entry process. A shell left above the wrapper would
# absorb that signal instead of reaching the wrapper's cancellation trap.
awk '
  /^      - / { in_run = 0 }
  /^      (- |  )run:/ { in_run = 1 }
  in_run && /^        [[:alnum:]_-]+:/ && $0 !~ /^        run:/ { in_run = 0 }
  in_run && /(pnpm test:(integration|parity|reference|persona)|--project[ =](integration|parity|reference|leaks|persona))/ {
    suites++
    if ($0 !~ /^      (- |  )run: exec bash infra\/ci-runner\/run-browser-tests.sh /) invalid = 1
  }
  END { if (!suites || invalid) exit 1 }
' "$here/../../.github/workflows/ci.yml" || fail 'every browser suite must exec its cancellation wrapper'

mkdir "$fixture/browser"
cp /bin/bash "$fixture/browser/chrome"
cat > "$fixture/command.sh" <<'COMMAND'
#!/usr/bin/env bash
set -euo pipefail
fixture=$1
trap '' TERM
sleep 60 &
echo "$!" > "$fixture/member.pid"
# Detached as the test spawner makes browsers, and unresponsive to SIGTERM.
setsid "$fixture/browser/chrome" -c 'trap "" TERM; echo ready > "$1/browser.ready"; while :; do sleep 0.1; done' fixture "$fixture" &
echo "$!" > "$fixture/browser.pid"
echo ready > "$fixture/command.ready"
wait
COMMAND

# Background shells inherit ignored SIGINT. Restore it before bash starts so
# this exercises the first signal the runner sends to the foreground wrapper.
# With the memory record on, so that cancelling also ends the record.
env --default-signal=INT XRIO_MEMORY_CHECK=cancelled-fixture bash "$here/run-browser-tests.sh" \
  bash "$fixture/command.sh" "$fixture" > "$fixture/log" 2>&1 &
wrapper=$!
own "$wrapper"
wrapper_started=${starts[-1]}
for _ in {1..100}; do
  [[ -f $fixture/command.ready && -f $fixture/browser.ready ]] && break
  sleep 0.1
done
[[ -f $fixture/command.ready && -f $fixture/browser.ready ]] || {
  cat "$fixture/log"
  fail 'the browser command fixture did not start'
}
member=$(cat "$fixture/member.pid")
browser=$(cat "$fixture/browser.pid")
own "$member" "$browser"
signal_if_started INT "$wrapper" "$wrapper_started" || fail 'the wrapper ended before it was cancelled'
status=0
wait "$wrapper" || status=$?
cat "$fixture/log"
for pid in "$member" "$browser"; do
  ! running "$pid" || fail "owned process $pid survived cancellation"
done
[[ $status == 130 ]] || fail "cancelled wrapper returned $status instead of 130"
grep -q "SIGKILL pid=$browser " "$fixture/log" || fail 'the unresponsive browser was not ended'
! pgrep -f 'asan_resources.py /sys/fs/cgroup cancelled-fixture ' > /dev/null || fail 'the memory record survived cancellation'

status=0
bash "$here/run-browser-tests.sh" bash -c 'exit 23' || status=$?
[[ $status == 23 ]] || fail 'the command exit code was not preserved'
bash "$here/run-browser-tests.sh" true

# The memory record: the step's peaks and events are printed, the command's
# own failure stays its result, and without the variable nothing is printed.
XRIO_MEMORY_CHECK=fixture bash "$here/run-browser-tests.sh" true > "$fixture/memory.log" 2>&1 ||
  { cat "$fixture/memory.log"; fail 'a step well under the memory ceiling failed'; }
grep -Eq '^Memory of the fixture step: peak [0-9,]+ MiB, [0-9,]+ MiB less page cache; max [0-9]+, oom 0, oom_kill 0$' \
  "$fixture/memory.log" || { cat "$fixture/memory.log"; fail 'the step did not print its memory'; }
status=0
XRIO_MEMORY_CHECK=fixture bash "$here/run-browser-tests.sh" bash -c 'exit 23' > "$fixture/memory.log" 2>&1 || status=$?
[[ $status == 23 ]] || fail "the command's exit code was not preserved beside the memory record, got $status"
grep -q '^Memory of the fixture step: ' "$fixture/memory.log" || fail 'a failed step did not print its memory'
# A check that fails, here on a record that a newline in the step's name
# splits, fails a step whose command passed.
status=0
XRIO_MEMORY_CHECK=$'fixture\nsplit' bash "$here/run-browser-tests.sh" true > "$fixture/memory.log" 2>&1 || status=$?
[[ $status == 1 ]] || fail "a failed memory check did not fail a passing step, got $status"
grep -q 'must hold a header and one row' "$fixture/memory.log" || fail 'the failed memory check did not say why'
bash "$here/run-browser-tests.sh" true > "$fixture/memory.log" 2>&1
! grep -q 'Memory of' "$fixture/memory.log" || fail 'a step without XRIO_MEMORY_CHECK printed its memory'
# XRIO_MEMORY_CEILING=none reaches the check, which then fails on an oom or
# an oom_kill alone and says so; any other value, or one with no step to
# check, is refused before the command runs.
XRIO_MEMORY_CHECK=fixture XRIO_MEMORY_CEILING=none bash "$here/run-browser-tests.sh" true > "$fixture/memory.log" 2>&1 ||
  { cat "$fixture/memory.log"; fail 'a step with no memory ceiling failed'; }
grep -Eq '^Memory of the fixture step: .*, oom 0, oom_kill 0 \(no ceiling: an oom or an oom_kill alone fails it\)$' \
  "$fixture/memory.log" || { cat "$fixture/memory.log"; fail 'the step with no ceiling did not say so'; }
# Runs the wrapper with the settings given as arguments, which it must refuse.
refused() {
  local status=0
  env "$@" bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/memory.log" 2>&1 || status=$?
  [[ $status == 2 ]] || fail "$* was not refused, got $status"
  grep -q '^XRIO_MEMORY_CEILING ' "$fixture/memory.log" || fail "$* was refused without saying why"
  [[ ! -e $fixture/ran ]] || fail "the command ran with $*"
}
refused XRIO_MEMORY_CHECK=fixture XRIO_MEMORY_CEILING=12288
refused XRIO_MEMORY_CHECK=fixture XRIO_MEMORY_CEILING=
refused XRIO_MEMORY_CEILING=none
echo 'CI test command wrapper tests passed.'
