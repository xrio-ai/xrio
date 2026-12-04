#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Its cancellation case ends every browser in the dedicated CI container, so
# it must run before any browser suite starts.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'CI test command tests require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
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
# Every run of the wrapper here takes its turns from turns of the test's own,
# two of them, never the server's.
export XRIO_TURN_SCRIPT=$here/turn.sh XRIO_TURNS=$fixture/turns XRIO_TURN_COUNT=2 RUNNER_TEMP=$fixture/runner-temp
mkdir "$RUNNER_TEMP"
(
  # shellcheck source=turn.sh
  source "$XRIO_TURN_SCRIPT"
  turn_prepare
)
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

# The command runs in its turns, and holds none of them itself, so that
# nothing it leaves running keeps them.
rm -f "$RUNNER_TEMP/xrio-turn-waited"
XRIO_SUITE_TURNS=2 bash "$here/run-browser-tests.sh" bash -c '
  ! ls -l /proc/$$/fd | grep -q /slots/ || exit 3
  for k in 1 2; do exec {f}<"$1/slots/$k"; ! flock -n "$f" || exit 4; done' command "$XRIO_TURNS" \
  > "$fixture/turn.log" 2>&1 || { cat "$fixture/turn.log"; fail "the command did not run in its two turns, holding none itself"; }
grep -qx 'Took turns 1 2 of 2 after [0-9]* s.' "$fixture/turn.log" || { cat "$fixture/turn.log"; fail 'the step did not say which turns it took'; }
# While the turns are taken, the step waits, saying why, and gives up once
# the job's steps have waited the bound together, saying so in a line of its
# own; the command does not run.
(
  # shellcheck source=turn.sh
  source "$XRIO_TURN_SCRIPT"
  turn_try 2 "$(date +%s%N)" || exit 1
  touch "$fixture/turns-taken"
  while [[ -e $fixture/turns-taken ]]; do sleep 0.1; done
) &
own "$!"
for _ in {1..100}; do [[ -e $fixture/turns-taken ]] && break; sleep 0.1; done
[[ -e $fixture/turns-taken ]] || fail 'the test could not take the turns'
echo $((20 * 60 - 3)) > "$RUNNER_TEMP/xrio-turn-waited"
status=0
bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1 || status=$?
rm -f "$fixture/turns-taken"
[[ $status == 1 && ! -e $fixture/ran ]] || { cat "$fixture/turn.log"; fail "a step that waited past the bound ran or did not fail, with $status"; }
grep -qx 'Waiting for a turn of the server.s: all 2 turns are taken.' "$fixture/turn.log" || { cat "$fixture/turn.log"; fail 'the waiting step did not say why'; }
grep -qx "::error::This job waited 20 minutes for the server's turns and gives up: all 2 turns are taken." "$fixture/turn.log" ||
  { cat "$fixture/turn.log"; fail 'the step that gave up did not say so in a line of its own'; }
# No command starts after the bound: with a second of it left, a step that
# finds the turns taken, which end while it sleeps, gives up and does not run
# its command.
# Takes both turns in a process of the test's own, which holds them until the
# test removes turns-taken; the holder of an earlier case may still be
# letting them go.
turns_taken() {
  (
    # shellcheck source=turn.sh
    source "$XRIO_TURN_SCRIPT"
    for _ in {1..100}; do turn_try 2 "$(date +%s%N)" && break; sleep 0.1; done
    ((${#turn_numbers[@]} == 2)) || exit 1
    touch "$fixture/turns-taken"
    while [[ -e $fixture/turns-taken ]]; do sleep 0.05; done
  ) &
  own "$!"
  for _ in {1..100}; do [[ -e $fixture/turns-taken ]] && break; sleep 0.1; done
  [[ -e $fixture/turns-taken ]] || fail 'the test could not take the turns'
}
turns_taken
echo $((20 * 60 - 1)) > "$RUNNER_TEMP/xrio-turn-waited"
status=0
timeout 30 bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1 &
step=$!
for _ in {1..100}; do grep -q '^Waiting for a turn' "$fixture/turn.log" && break; sleep 0.05; done
rm -f "$fixture/turns-taken"
wait "$step" || status=$?
[[ $status == 1 && ! -e $fixture/ran ]] || { cat "$fixture/turn.log"; fail "a step whose turns were free only after the bound ran or did not fail, with $status"; }
grep -q '^::error::This job waited 20 minutes' "$fixture/turn.log" || { cat "$fixture/turn.log"; fail 'the step past the bound did not say it gave up'; }
# Nor does a try that started in time and ended after the bound, as on a
# machine too slow to end it in time: turn.sh itself, each try made 2 s late,
# gives the turns of a step with a second of the bound left only after it,
# and the step gives them back and does not run its command.
cat >"$fixture/slow-turn.sh" <<SH
source "$here/turn.sh"
eval "on_time_turn_try() \$(declare -f turn_try | tail -n +2)"
turn_try() { sleep 2; on_time_turn_try "\$@"; }
SH
echo $((20 * 60 - 1)) > "$RUNNER_TEMP/xrio-turn-waited"
status=0
XRIO_TURN_SCRIPT=$fixture/slow-turn.sh timeout 30 bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1 || status=$?
[[ $status == 1 && ! -e $fixture/ran ]] || { cat "$fixture/turn.log"; fail "a step whose turns came after the bound ran or did not fail, with $status"; }
grep -qx "::error::This job waited 20 minutes for the server's turns and gives up: its turns came only after the bound." "$fixture/turn.log" ||
  { cat "$fixture/turn.log"; fail 'the step whose turns came after the bound did not say so'; }
# Nor does a step wait past the bound for the queue's lock: it gives up at
# the bound and says why, in its own line.
exec {queue}<"$XRIO_TURNS/queue.lock"
flock "$queue"
echo $((20 * 60 - 2)) > "$RUNNER_TEMP/xrio-turn-waited"
status=0
timeout 30 bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1 || status=$?
exec {queue}<&-
[[ $status == 1 && ! -e $fixture/ran ]] || { cat "$fixture/turn.log"; fail "a step waited past the bound for the queue's lock, or ran, with $status"; }
grep -qx "::error::This job waited 20 minutes for the server's turns and gives up: the turns' queue stayed locked." "$fixture/turn.log" ||
  { cat "$fixture/turn.log"; fail 'the step that waited for the lock did not say why it gave up'; }
# A count of turns but 1 or 2 is refused; a runner without the deployed
# turn.sh runs the command without a turn, and says so.
status=0
XRIO_SUITE_TURNS=3 bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1 || status=$?
[[ $status == 2 && ! -e $fixture/ran ]] || fail "three turns were not refused, got $status"
XRIO_TURN_SCRIPT=$fixture/none bash "$here/run-browser-tests.sh" touch "$fixture/ran" > "$fixture/turn.log" 2>&1
[[ -e $fixture/ran ]] || fail 'a runner without turns did not run the command'
grep -q '^::warning::This runner has no turns' "$fixture/turn.log" || fail 'a runner without turns did not say so'
echo 'CI test command wrapper tests passed.'
