#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Registers the runner once and saves the registration in /state. Runs in a
# short-lived container that is removed afterwards, so the registration token
# never stays in the configuration of the long-running runner container.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

readonly state_dir=/state
readonly runner_dir=/home/runner

: "${RUNNER_URL:?set RUNNER_URL to the repository URL}"
: "${RUNNER_TOKEN:?set RUNNER_TOKEN to a registration token}"
: "${RUNNER_NAME:?set RUNNER_NAME}"

cd "$runner_dir"
# Updates come from rebuilding the image; a runner updating itself inside the
# container would lose the update whenever the container is recreated.
./config.sh \
  --unattended \
  --disableupdate \
  --url "$RUNNER_URL" \
  --token "$RUNNER_TOKEN" \
  --name "$RUNNER_NAME" \
  --labels "${RUNNER_LABELS:-xrio-bench}" \
  --work _work \
  --replace

rm -f "$state_dir"/.runner "$state_dir"/.credentials "$state_dir"/.credentials_rsaparams
cp .runner .credentials .credentials_rsaparams "$state_dir/"
