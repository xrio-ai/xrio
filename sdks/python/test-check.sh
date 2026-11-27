#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests check.sh: that it passes on the SDK as it is, and fails, saying why, on
# a copy whose wheel would hold a module the SDK does not own, as a copied
# dependency's would be, and on one whose source distribution would hold a
# file not its own. Each runs check.sh in a copy of this folder, so that the
# SDK's own files are never changed.
#
# usage: test-check.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# copy <name>: a copy of the SDK's sources and project, without its environment.
copy() {
  mkdir "$work/$1"
  cp -R "$here/src" "$here/tests" "$here/pyproject.toml" "$here/uv.lock" "$here/README.md" "$here/LICENSE" \
    "$here/check.sh" "$work/$1/"
}

# refused <name> <said>: check.sh fails in the copy <name>, and its output holds <said>.
refused() {
  local output status=0
  output=$(cd "$work/$1" && UV_PROJECT_ENVIRONMENT="$work/$1/.venv" bash check.sh 2>&1) || status=$?
  if ((status == 0)); then
    echo "check.sh passed $1, which it must refuse" >&2
    exit 1
  fi
  if [[ $output != *"$2"* ]]; then
    echo "check.sh refused $1, but its output does not say \"$2\":" >&2
    echo "$output" >&2
    exit 1
  fi
}

copy as-it-is
(cd "$work/as-it-is" && UV_PROJECT_ENVIRONMENT="$work/as-it-is/.venv" bash check.sh > /dev/null)

copy a-copied-module
printf '# SPDX-License-Identifier: MIT\n"""A dependency, copied in."""\n' > "$work/a-copied-module/src/xrio/vendored.py"
refused a-copied-module "The wheel holds other files than the SDK's own"

copy a-stray-file
printf '\n[tool.uv.build-backend]\nsource-include = ["tests/conftest.py"]\n' >> "$work/a-stray-file/pyproject.toml"
refused a-stray-file "The sdist holds other files than the SDK's own"

echo "check.sh passes the SDK and refuses a copied module and a stray file"
