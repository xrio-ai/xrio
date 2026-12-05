#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Records which staged build is main's release build, so that staging never
# removes it however many builds are staged after it: CI tests main, and
# every pull request that leaves the browser unchanged, against it. Run it on
# the build server after merging a pull request that changes what the
# browser is made from, with a copy of this repository whose browser/ is
# main's:
#
#   record-main-inputs.sh <repo-dir> [<ci-dir>]
#
# It writes the hash of the release build's inputs (browser-inputs.sh) to
# <ci-dir>/main-inputs.txt, ~/xrio/ci/main-inputs.txt if not given, and says
# whether that build is staged. CI looks up a DCHECK build only for a pull
# request that changes its inputs, so main's is never needed.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

readonly usage="usage: record-main-inputs.sh <repo-dir> [<ci-dir>]"
repo=$(cd "${1:?$usage}" && pwd)
ci=${2:-$HOME/xrio/ci}
here=$(cd "$(dirname "$0")" && pwd)

# Hashed before the record is touched, so a failure leaves the old record.
inputs=$(bash "$here/browser-inputs.sh" "$repo" release)
mkdir -p "$ci"
record=$ci/main-inputs.txt
echo "$inputs" >"$record.new"
# In one step, so staging reads the old record or the new one, never half.
mv "$record.new" "$record"
if [[ -f $ci/builds/$inputs/STAGED.txt ]]; then
  echo "main's release build $inputs is staged"
else
  echo "main's release build $inputs is not staged: CI fails on main until it is"
fi
