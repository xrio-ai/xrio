#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Its cancellation case ends every browser in the dedicated CI container, so
# it must run before any browser suite starts.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ! -f /.dockerenv ]]; then
  echo 'Browser command tests require GitHub Actions in a dedicated Docker runner container.' >&2
  exit 1
fi
here="$(cd "$(dirname "$0")" && pwd)"
fixture=$(mktemp -d)
readonly here fixture
pids=()
cleanup() {
  if ((${#pids[@]})); then
    kill -KILL "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
  rm -rf "$fixture"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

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
env --default-signal=INT bash "$here/run-browser-tests.sh" bash "$fixture/command.sh" "$fixture" > "$fixture/log" 2>&1 &
wrapper=$!
pids+=("$wrapper")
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
pids+=("$member" "$browser")
kill -INT "$wrapper"
status=0
wait "$wrapper" || status=$?
cat "$fixture/log"
for pid in "$member" "$browser"; do
  ! kill -0 "$pid" 2>/dev/null || fail "owned process $pid survived cancellation"
done
[[ $status == 130 ]] || fail "cancelled wrapper returned $status instead of 130"
grep -q "SIGKILL pid=$browser " "$fixture/log" || fail 'the unresponsive browser was not ended'

status=0
bash "$here/run-browser-tests.sh" bash -c 'exit 23' || status=$?
[[ $status == 23 ]] || fail 'the command exit code was not preserved'
bash "$here/run-browser-tests.sh" true
echo 'Browser command cancellation tests passed.'
