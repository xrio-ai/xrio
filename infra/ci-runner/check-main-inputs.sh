#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks the release build's retention record on main's push runs. It warns
# rather than fails because the post-merge record can still be pending.
#
#   check-main-inputs.sh <repo-dir> [<record>]
#
# CI mounts the build server's record read-only at /opt/xrio/main-inputs.txt.
set -euo pipefail

readonly usage="usage: check-main-inputs.sh <repo-dir> [<record>]"
repo=${1:?$usage}
record=${2:-/opt/xrio/main-inputs.txt}
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
inputs=$(bash "$here/browser-inputs.sh" "$repo" release)

if [[ -f $record && $(<"$record") == "$inputs" ]]; then
  echo "main's release build $inputs is recorded for retention"
else
  echo "::warning::main's release build $inputs is not recorded for retention in $record. On the build server, run <repo-dir>/infra/ci-runner/record-main-inputs.sh <repo-dir>, where <repo-dir> is a copy of current main. Until recorded, staging can eventually remove this build."
fi
