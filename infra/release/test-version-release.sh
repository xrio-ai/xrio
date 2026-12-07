#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks version-release.sh, and set-python-version.py through it, against
# branches of a workspace made here: the packages' manifests, Changesets'
# configuration and the formatter's, read by this repository's installed
# Changesets, and the Python SDK's pyproject.toml and uv.lock. Each case
# starts from main, with the notes it names added, and runs the release on a
# detached checkout with main made at it, as the release pull request's
# workflow runs it.
set -euo pipefail
unset CDPATH
# Git, here and in the scripts and Changesets, as its defaults have it, so
# that no setting of the machine's changes what a case reads.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")" && pwd)
source_repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo=$work/repo

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
put() { # <file> <text>
  mkdir -p "$(dirname "$repo/$1")"
  printf '%s' "$2" >"$repo/$1"
}
commit() { # <message>
  git -C "$repo" add -A
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$1"
}
# A case's start: main with each note given, as <name>=<head lines>, the
# commit checked out detached and main made at it.
start() { # [<name>=<head lines>...]
  local entry
  git -C "$repo" checkout -q -f main
  git -C "$repo" clean -q -f -d -e /node_modules
  git -C "$repo" checkout -q -B case main
  for entry in "$@"; do put ".changeset/${entry%%=*}.md" "$(printf -- '---\n%s---\n\nThe command reads its settings again.\n' "${entry#*=}")"; done
  commit "notes"
  case_base=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" checkout -q --detach
  git -C "$repo" branch -q -f main-of-case main
  git -C "$repo" branch -q -f main "$case_base"
}
# Puts main back where the workspace's base is, after a case moved it.
end() {
  git -C "$repo" checkout -q -f --detach
  git -C "$repo" branch -q -f main main-of-case
}
run() {
  status=0
  rm -f "$work/version"
  (cd "$repo" && bash "$here/version-release.sh" "$work/version") >"$work/stdout" 2>"$work/stderr" || status=$?
}
writes() { # <version> <the case>
  run
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "not written, with status $status: $2"
  }
  [[ $(<"$work/version") == "$1" ]] || fail "the version file holds $(<"$work/version"), not $1: $2"
  [[ $(git -C "$repo" rev-parse HEAD~1) == "$case_base" ]] || fail "the release is not one commit on the base: $2"
  [[ $(git -C "$repo" log -1 --format=%s) == "chore: release v$1" ]] || fail "the commit's message is not the release's: $2"
  [[ $(git -C "$repo" log -1 --format='%an <%ae>') == "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>" ]] ||
    fail "the commit is not GitHub Actions' bot's: $2"
  [[ -z $(git -C "$repo" status --porcelain) ]] || fail "the checkout has changes left: $2"
  local package found
  for package in "${released[@]}"; do
    found=$(node -p 'require(process.argv[1]).version' "$repo/$package/package.json")
    [[ $found == "$1" ]] || fail "$package is at $found, not $1: $2"
    [[ -f $repo/$package/CHANGELOG.md ]] || fail "$package has no changelog: $2"
  done
  [[ $(node -p 'require(process.argv[1]).version' "$repo/tests/package.json") == 0.0.0 ]] ||
    fail "the tests' package, outside the release, moved: $2"
  python3 -c '
import sys, tomllib
project = tomllib.load(open(sys.argv[1] + "/pyproject.toml", "rb"))["project"]["version"]
locked = [p["version"] for p in tomllib.load(open(sys.argv[1] + "/uv.lock", "rb"))["package"] if p["name"] == "xrio"]
sys.exit(0 if [project, *locked] == [sys.argv[2]] * 2 else 1)
' "$repo/sdks/python" "$1" || fail "the Python SDK is not at $1 in pyproject.toml and uv.lock: $2"
  [[ -z $(git -C "$repo" ls-files -- '.changeset/*.md') ]] || fail "a note is left: $2"
  grep -qF "v$1 written as" "$work/stdout" || fail "it does not say what it wrote: $2"
}
no_release() { # <the case>
  run
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "failed, with status $status: $1"
  }
  grep -qF "no release is planned" "$work/stdout" || fail "it does not say no release is planned: $1"
  [[ ! -e $work/version ]] || fail "it wrote a version file: $1"
  [[ $(git -C "$repo" rev-parse HEAD) == "$case_base" && -z $(git -C "$repo" status --porcelain) ]] ||
    fail "it changed the checkout: $1"
}
refused() { # <what the refusal says> <the case>
  run
  ((status == 1)) || {
    cat "$work/stdout" "$work/stderr" >&2
    fail "not refused with status 1 (status $status): $2"
  }
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "refused without saying \"$1\": $2"
  }
  [[ ! -e $work/version ]] || fail "it wrote a version file: $2"
}
cannot() { # <what it says> <the case>
  run
  { ((status == 2)) && grep -qF -- "$1" "$work/stderr"; } || {
    cat "$work/stderr" >&2
    fail "not stopped with status 2 and \"$1\" (status $status): $2"
  }
}

# The workspace: the packages at the version they have before a release,
# Changesets' configuration and the formatter's as this repository has them,
# so that Changesets formats the changelogs as it will there, and the Python
# SDK's project and lock. pnpm runs the formatter without checking the
# install, which here is this repository's.
git init -q -b main "$repo"
put package.json '{ "name": "xrio-workspace", "private": true }'
put pnpm-workspace.yaml $'packages:\n  - apps/*\n  - packages/*\n  - tests\nverifyDepsBeforeRun: false\n'
put .changeset/config.json "$(cat "$source_repo/.changeset/config.json")"
cp "$source_repo/dprint.json" "$repo/"
released=(apps/xrio packages/contract packages/sdk packages/engine packages/driver packages/content)
packages=(apps/xrio:xrio-dev packages/contract:xrio-contract packages/sdk:xrio-sdk packages/engine:@xrio-dev/engine
  packages/driver:@xrio-dev/driver packages/content:@xrio-dev/content tests:xrio-tests)
for package in "${packages[@]}"; do
  put "${package%%:*}/package.json" "$(printf '{\n  "name": "%s",\n  "version": "0.0.0",\n  "private": true\n}\n' "${package#*:}")"
done
# A description whose text holds a version line, which must not be the one set.
put sdks/python/pyproject.toml $'[project]\nname = "xrio"\ndescription = """\nversion = "0.0.0"\n"""\nversion = "0.0.0"\n'
put sdks/python/uv.lock $'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n[[package]]\nname = "httpx"\nversion = "0.0.0"\nsource = { registry = "https://pypi.org/simple" }\n\n[[package]]\nname = "xrio"\nversion = "0.0.0"\nsource = { editable = "." }\n'
ln -s "$source_repo/node_modules" "$repo/node_modules"
echo /node_modules >>"$repo/.git/info/exclude"
commit base

# No note, an empty note, or a note of a package outside the release: no release.
start
no_release "no note"
end
start "quiet-cats-sit="
no_release "an empty note alone"
end
start "tests-only=\"xrio-tests\": patch"$'\n'
no_release "a note of the tests' package alone"
end

# A patch note: every released package and the Python SDK at 0.0.1, the note
# removed, and the commit read by check-release-note.sh as a release.
start "settings-read-again=\"xrio-dev\": patch"$'\n'
writes 0.0.1 "a patch note"
grep -qF "The command reads its settings again." "$repo/apps/xrio/CHANGELOG.md" || fail "the changelog does not hold the note"
{ grep -qxF 'description = """' "$repo/sdks/python/pyproject.toml" && grep -qxF 'version = "0.0.0"' "$repo/sdks/python/pyproject.toml"; } ||
  fail "the description's text was changed"
grep -qxF 'version = "0.0.0"' "$repo/sdks/python/uv.lock" || fail "another locked package's version was changed"
end

# Two notes, of two packages of the release: the larger move, for all.
start "settings-read-again=\"xrio-sdk\": patch"$'\n' "launch=\"xrio-contract\": minor"$'\n'
writes 0.1.0 "a patch note and a minor one"
end

# An empty note beside one that moves the release: removed with it.
start "quiet-cats-sit=" "settings-read-again=\"@xrio-dev/engine\": patch"$'\n'
writes 0.0.1 "an empty note beside a patch note"
end

# A major note below 1.0.0: refused before anything is written.
start "big=\"xrio-dev\": major"$'\n'
refused "which no note chooses" "a major note below 1.0.0"
[[ $(git -C "$repo" rev-parse HEAD) == "$case_base" && -z $(git -C "$repo" status --porcelain) ]] ||
  fail "the refused major note changed the checkout"
end

# A note Changesets cannot read: refused, its text not printed.
start "broken=\"xrio-dev\" patch"$'\n'
refused "Changesets cannot read a note" "a note Changesets cannot read"
! grep -qF "settings again" "$work/stderr" || fail "the refusal prints the note's text"
end

# A released package that Changesets' fixed group leaves out: the plan moves
# the release to 0.0.1 and that package stays, which is refused.
start "settings-read-again=\"xrio-dev\": patch"$'\n'
node -e '
  const { readFileSync, writeFileSync } = require("node:fs")
  const config = JSON.parse(readFileSync(process.argv[1], "utf8"))
  config.fixed = [["xrio-dev", "xrio-contract", "xrio-sdk", "@xrio-dev/engine", "@xrio-dev/driver"]]
  writeFileSync(process.argv[1], JSON.stringify(config, null, 2) + "\n")
' "$repo/.changeset/config.json"
commit "a package left out of the fixed group"
case_base=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q --detach
git -C "$repo" branch -q -f main "$case_base"
refused "packages/content/package.json is at 0.0.0, not the planned 0.0.1" "a released package outside the fixed group"
end

# A Python SDK whose version line cannot be found: stopped.
start "settings-read-again=\"xrio-dev\": patch"$'\n'
put sdks/python/pyproject.toml $'[project]\nname = "xrio"\nversion = "0.0.0" ; not TOML\n'
commit "a pyproject.toml Python cannot read"
case_base=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q --detach
git -C "$repo" branch -q -f main "$case_base"
cannot "could not be read as TOML" "a pyproject.toml Python cannot read"
end

# What it needs: a clean checkout, a version file that does not exist, and
# Changesets' base branch.
start "settings-read-again=\"xrio-dev\": patch"$'\n'
put stray.txt "stray"
cannot "the checkout has changes" "an untracked file"
rm "$repo/stray.txt"
touch "$work/version-taken"
status=0
(cd "$repo" && bash "$here/version-release.sh" "$work/version-taken") >/dev/null 2>"$work/stderr" || status=$?
{ ((status == 2)) && grep -qF "exists" "$work/stderr"; } || fail "a version file that exists is not refused"
git -C "$repo" branch -q -D main
cannot "which is no commit here" "no branch main"
git -C "$repo" branch -q main "$case_base"
end

# The plan's reader refuses a plan that moves the release to two versions,
# which a fixed group cannot, and prints nothing for a plan that moves none.
printf '%s\n' '{"changesets": [], "releases": [
  {"name": "xrio-dev", "type": "patch", "oldVersion": "0.0.0", "newVersion": "0.0.1", "changesets": []},
  {"name": "xrio-sdk", "type": "minor", "oldVersion": "0.0.0", "newVersion": "0.1.0", "changesets": []}]}' >"$work/plan.json"
status=0
node "$here/release-plan.mjs" --version "$work/plan.json" "$source_repo/.changeset/config.json" >"$work/stdout" 2>"$work/stderr" ||
  status=$?
{ ((status == 1)) && grep -qF "more than one version" "$work/stderr" && [[ ! -s $work/stdout ]]; } ||
  fail "a plan of two versions is not refused (status $status)"
echo '{"changesets": [], "releases": []}' >"$work/plan.json"
[[ -z $(node "$here/release-plan.mjs" --version "$work/plan.json" "$source_repo/.changeset/config.json") ]] ||
  fail "an empty plan prints a version"

# set-python-version.py alone: a version that is not MAJOR.MINOR.PATCH, and a
# project already at the version, left as it is.
for version in 0.1 1.0.0-next.1 01.0.0 v0.1.0; do
  status=0
  python3 -B "$here/set-python-version.py" "$repo/sdks/python" "$version" >/dev/null 2>"$work/stderr" || status=$?
  { ((status == 2)) && grep -qF "is not a release's version" "$work/stderr"; } || fail "$version is not refused"
done
git -C "$repo" checkout -q -f main
before=$(stat -c %Y "$repo/sdks/python/pyproject.toml")
sleep 1
python3 -B "$here/set-python-version.py" "$repo/sdks/python" 0.0.0 >/dev/null
[[ $(stat -c %Y "$repo/sdks/python/pyproject.toml") == "$before" ]] || fail "a project already at its version was written"

echo "version-release.sh writes each release as its notes plan it, and refuses or stops where it must"
