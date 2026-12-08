#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Try a release commit on main, a later commit and a release on a scratch branch.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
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
fail() {
  echo "$*" >&2
  exit 1
}
run() {
  bash "$here/check-package-tag.sh" "$@" >"$work/stdout" 2>"$work/stderr"
}

version 0.0.0
version 0.1.0
release=$(git rev-parse HEAD)
git commit -q --allow-empty -m "after the release"
git update-ref refs/remotes/origin/main HEAD
bash "$here/check-package-tag.sh" v0.1.0 "$release" public
refused "must name the commit that introduced 0.1.0" "a commit after the version change" v0.1.0 HEAD public
bash "$here/check-package-tag.sh" v0.1.1-next.20261208 HEAD private
bash "$here/check-package-tag.sh" v0.1.1-next.20261208 HEAD public
refused "must use the next patch version" "a nightly tag at the already released patch" v0.1.0-next.20261208 HEAD private
refused "is not v<version>" "a malformed nightly tag" v0.1.1-next.2026128 HEAD private
refused "is not v<version>" "an impossible day in February" v0.1.1-next.20260230 HEAD private
refused "is not v<version>" "February 29 in a common year" v0.1.1-next.20260229 HEAD private
refused "is not v<version>" "a thirteenth month" v0.1.1-next.20261301 HEAD private
bash "$here/check-package-tag.sh" v0.1.1-next.20280229 HEAD private
refused "is not v<version>" "a nightly date with a leading zero" v0.1.1-next.02061208 HEAD private
git switch -qc scratch
version 0.1.1
refused "is not on origin/main" "a public release from a scratch branch" v0.1.1 HEAD public
bash "$here/check-package-tag.sh" v0.1.1 HEAD private
refused "is not on origin/main" "a nightly rehearsal from a scratch branch" v0.1.2-next.20261208 HEAD private
echo "check-package-tag.sh: every case passed"
