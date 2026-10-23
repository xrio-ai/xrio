#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prints a short hash of what a build of Xrio Browser is made from, as a copy
# of this repository describes it: the pinned Chromium version, the settings
# of the build's variant, the patches in the order they apply, to src and
# then to each patched dependency, our own C++ code, and the native test
# list, browser/unit_tests.txt, whose tests a staged build has passed. The
# build server keeps each staged build under this hash, and CI tests a commit
# against the build of its own hash.
#
#   browser-inputs.sh <repo-dir> [<variant>]
#
# <variant> is release, the default, or dcheck, the variants CI stages.
set -euo pipefail

variant=${2:-release}
case $variant in
  release | dcheck) ;;
  *)
    echo "browser-inputs.sh: CI stages release and dcheck builds, not '$variant'" >&2
    exit 2
    ;;
esac
# shellcheck source-path=SCRIPTDIR/../..
# shellcheck source=browser/tools/common.sh
source "${1:?usage: browser-inputs.sh <repo-dir> [<variant>]}/browser/tools/common.sh"
browser_input_hash "$variant"
