#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Try a release commit on main, a later commit and a release on a scratch branch.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
cd "$work"
git init -q -b main
mkdir -p apps/xrio

version() {
  printf '{"version":"%s"}\n' "$1" >apps/xrio/package.json
  git add apps/xrio/package.json
  git commit -qm "version $1"
}
refused() {
  local reason=$1
  shift
  if bash "$here/check-package-tag.sh" "$@" 2>"$work/error"; then
    echo "accepted a tag that should be refused: $*" >&2
    exit 1
  fi
  if ! grep -Fq "$reason" "$work/error"; then
    cat "$work/error" >&2
    exit 1
  fi
}

version 0.0.0
version 0.1.0
release=$(git rev-parse HEAD)
git commit -q --allow-empty -m "after the release"
git update-ref refs/remotes/origin/main HEAD
bash "$here/check-package-tag.sh" v0.1.0 "$release" public
refused "must name the commit that introduced 0.1.0" v0.1.0 HEAD public
git switch -qc scratch
version 0.1.1
refused "is not on origin/main" v0.1.1 HEAD public
bash "$here/check-package-tag.sh" v0.1.1 HEAD private
echo "check-package-tag.sh: every case passed"
