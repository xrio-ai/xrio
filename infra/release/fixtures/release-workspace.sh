#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Makes the workspace the release pull request's tests write releases in, a
# repository whose branch main holds one commit:
#
#   release-workspace.sh <repository> <this repository>
#
# The packages at the version they have before a release, with the tests'
# own package outside it, and a test's manifest inside a package, which no
# release moves; Changesets' configuration and the formatter's as this
# repository has them, so that Changesets formats the changelogs as it will
# there, and this repository's install, which git does not see and pnpm runs
# the formatter from without checking it. The Python SDK's
# project, whose description holds a version line that must not be the one
# set and whose version line ends in a comment, and its lock, with another
# package's version beside its own. Git runs as its defaults have it when
# the caller exports GIT_CONFIG_GLOBAL=/dev/null and GIT_CONFIG_NOSYSTEM=1,
# as the tests do.
set -euo pipefail
(($# == 2)) || {
  echo "usage: release-workspace.sh <repository> <this repository>" >&2
  exit 2
}
repo=$1 source_repo=$2
put() { # <file> <text>
  mkdir -p "$(dirname "$repo/$1")"
  printf '%s' "$2" >"$repo/$1"
}
git init -q -b main "$repo"
put package.json '{ "name": "xrio-workspace", "private": true }'
put pnpm-workspace.yaml $'packages:\n  - apps/*\n  - packages/*\n  - tests\nverifyDepsBeforeRun: false\n'
put .changeset/config.json "$(cat "$source_repo/.changeset/config.json")"
cp "$source_repo/dprint.json" "$repo/"
for package in apps/xrio:xrio-dev packages/contract:xrio-contract packages/sdk:xrio-sdk \
  packages/engine:@xrio-dev/engine packages/driver:@xrio-dev/driver packages/content:@xrio-dev/content tests:xrio-tests; do
  put "${package%%:*}/package.json" "$(printf '{\n  "name": "%s",\n  "version": "0.0.0",\n  "private": true\n}\n' "${package#*:}")"
done
# A test's own manifest inside a package, which no release moves.
put packages/engine/test/fixture/package.json $'{\n  "name": "fixture",\n  "version": "9.9.9"\n}\n'
put sdks/python/pyproject.toml \
  $'[project]\nname = "xrio"\ndescription = """\nversion = "0.0.0"\n"""\nversion = "0.0.0" # one version for every package\n'
put sdks/python/uv.lock $'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n[[package]]\nname = "httpx"\nversion = "0.0.0"\nsource = { registry = "https://pypi.org/simple" }\n\n[[package]]\nname = "xrio"\nversion = "0.0.0"\nsource = { editable = "." }\n'
ln -s "$source_repo/node_modules" "$repo/node_modules"
echo /node_modules >>"$repo/.git/info/exclude"
git -C "$repo" add -A
git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m base
