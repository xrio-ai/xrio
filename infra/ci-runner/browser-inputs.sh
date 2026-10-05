#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prints a short hash of what a release build of Xrio Browser is made from,
# as a copy of this repository describes it: the pinned Chromium version, the
# release build's settings, the patches in the order they apply, and our own
# C++ code. The build server keeps each staged build under this hash, and CI
# tests a commit against the build of its own hash.
#
#   browser-inputs.sh <repo-dir>
set -euo pipefail

# shellcheck source-path=SCRIPTDIR/../..
# shellcheck source=browser/tools/common.sh
source "${1:?usage: browser-inputs.sh <repo-dir>}/browser/tools/common.sh"
browser_input_hash release
