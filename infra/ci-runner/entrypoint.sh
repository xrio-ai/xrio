#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Starts the runner with the registration saved in /state by register.sh.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

readonly state_dir=/state
readonly runner_dir=/home/runner

if [[ ! -f "$state_dir/.runner" ]]; then
  echo "The runner is not registered; run infra/ci-runner/deploy.sh --register <ssh-host>" >&2
  exit 1
fi

cp "$state_dir"/.runner "$state_dir"/.credentials "$state_dir"/.credentials_rsaparams "$runner_dir/"
cd "$runner_dir"
exec ./run.sh
