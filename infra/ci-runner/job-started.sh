#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED, set in the
# Dockerfile): it runs before any step of every job, and a job it refuses
# runs nothing. It lets a job run only for the events this runner's jobs are
# written for, and for a pull request only when its head branch is in this
# repository. A pull request's run takes its workflow files from the pull
# request itself, so a fork's could remove the condition that keeps its jobs
# off this runner; this hook is on the runner, out of a workflow's reach.
# It reads what the runner gives every job: GITHUB_EVENT_NAME,
# GITHUB_REPOSITORY, and the event's payload at GITHUB_EVENT_PATH.
set -euo pipefail

# A failed hook fails the job, but the runner still runs each of the job's
# steps whose condition holds after a failure, as `if: always()`, and a
# fork's workflow chooses its steps' conditions. So a refusal also ends the
# runner's worker, the hook's parent, which runs those steps, before any
# runs: the runner then reports the job failed and takes the next. A parent
# that is not the worker, as when a test runs the hook, is left alone.
refuse() {
  echo "::error::This runner refuses the job: $*" >&2
  if [[ $(cat "/proc/$PPID/comm" 2>/dev/null) == Runner.Worker ]]; then
    kill -KILL "$PPID"
  fi
  exit 1
}

event=${GITHUB_EVENT_NAME:-}
repository=${GITHUB_REPOSITORY:-}
[[ -n $repository ]] || refuse 'GITHUB_REPOSITORY is not set.'

case $event in
  # Each runs the workflow files of a branch or tag of this repository.
  push | workflow_dispatch | schedule) exit 0 ;;
  pull_request) ;;
  *) refuse "it was started by the event '$event', which no job of this runner is written for." ;;
esac

# The head branch's repository, empty when the payload has none, as when a
# fork was deleted.
head=$(node -e '
  const event = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  process.stdout.write(event.pull_request?.head?.repo?.full_name ?? "")
' "${GITHUB_EVENT_PATH:?}") || refuse "its event payload could not be read."
[[ $head == "$repository" ]] || refuse "its pull request's head branch is not in $repository."
