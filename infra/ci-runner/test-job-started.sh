#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests job-started.sh, the runner's job-started hook, on payloads of its own:
# it must let a push, a request, a schedule and a pull request from a branch of this
# repository run, and refuse a fork's pull request, any other event, and a
# payload it cannot read. It also checks that the runner image sets the hook.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
readonly here work
trap 'rm -rf "$work"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

readonly repository=owner/project
# A pull request's payload whose head branch is in the repository $1.
pull_request() { printf '{"pull_request":{"head":{"repo":{"full_name":"%s"}}}}\n' "$1"; }
pull_request "$repository" > "$work/same.json"
pull_request someone/project > "$work/fork.json"
echo '{"pull_request":{"head":{"repo":null}}}' > "$work/deleted.json"
echo '{"ref":"refs/heads/main"}' > "$work/push.json"
echo 'not json' > "$work/broken.json"

# Runs the hook for the event $2 with the payload $3, and checks that it
# exits as $1 says: pass or refuse.
expect() {
  local status=0
  GITHUB_EVENT_NAME=$2 GITHUB_REPOSITORY=$repository GITHUB_EVENT_PATH=$3 \
    bash "$here/job-started.sh" > "$work/log" 2>&1 || status=$?
  case $1 in
    pass) [[ $status == 0 ]] || { cat "$work/log"; fail "$2 with $3 was refused"; } ;;
    refuse)
      [[ $status != 0 ]] || fail "$2 with $3 was let run"
      grep -q '^::error::This runner refuses the job' "$work/log" || { cat "$work/log"; fail "$2 with $3 failed without saying why"; }
      ;;
  esac
}

expect pass push "$work/push.json"
expect pass workflow_dispatch "$work/push.json"
expect pass schedule "$work/push.json"
expect pass pull_request "$work/same.json"
expect refuse pull_request "$work/fork.json"
expect refuse pull_request "$work/deleted.json"
expect refuse pull_request_target "$work/same.json"
expect refuse pull_request_review "$work/same.json"
expect refuse release "$work/push.json"
expect refuse pull_request "$work/broken.json"
expect refuse pull_request "$work/missing.json"
expect refuse pull_request ""

# Under the runner's worker, a refusal ends the worker before it runs another
# step, so that no step a fork marks `if: always()` runs; a job let through
# leaves it running. The stand-in worker runs the hook as the runner does, as
# its child, then a step whatever the hook said. Ending its parent makes this
# a test that signals, so it runs only in a container, as CI runs it.
if [[ -f /.dockerenv ]]; then
  cat > "$work/Runner.Worker" <<'EOF'
#!/bin/bash
bash "$1" || true
echo ran > "$2"
EOF
  chmod +x "$work/Runner.Worker"
  # Runs the stand-in worker for the event $2 with the payload $3, and checks
  # that its step runs, or that it is ended before it, as $1 says: pass or
  # refuse.
  expect_worker() {
    local status=0
    rm -f "$work/step"
    GITHUB_EVENT_NAME=$2 GITHUB_REPOSITORY=$repository GITHUB_EVENT_PATH=$3 \
      "$work/Runner.Worker" "$here/job-started.sh" "$work/step" > "$work/log" 2>&1 || status=$?
    case $1 in
      pass) [[ $status == 0 && -f $work/step ]] || { cat "$work/log"; fail "the worker's step did not run for $2"; } ;;
      refuse) [[ $status == 137 && ! -e $work/step ]] || { cat "$work/log"; fail "the worker ran a step after $2 was refused (status $status)"; } ;;
    esac
  }
  expect_worker pass pull_request "$work/same.json"
  expect_worker refuse pull_request "$work/fork.json"
  expect_worker refuse create "$work/push.json"
else
  echo 'job-started.sh: the worker cases skipped, outside a container'
fi

# The image runs the hook: the Dockerfile copies it where its setting points.
grep -qx 'COPY job-started.sh /usr/local/bin/xrio-runner-job-started.sh' "$here/Dockerfile" \
  || fail 'the Dockerfile does not copy the hook'
grep -qx 'ENV ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/bin/xrio-runner-job-started.sh' "$here/Dockerfile" \
  || fail 'the Dockerfile does not set the hook'
echo 'job-started.sh: ok'
