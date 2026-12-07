#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks check-workflows.sh in a copy of the repository's layout, with the
# repository's actionlint settings and workflows written here. A stand-in curl
# fetches the release's archive from GitHub once, at the script's first call,
# and serves that copy to each later one. With it, actionlint refuses a job's
# env that names the runner context, which GitHub refuses for the whole file,
# a run script ShellCheck warns on and a label that is not our runners', and
# passes a workflow on our own runners' label; it passes over concurrency's key
# queue in release-pr.yml alone, as the settings say, with no other key there;
# and settings it cannot read give its status 3. Then that the script runs no
# actionlint whose archive is cut short or differs from the pinned SHA-256,
# and stops with status 2 without ShellCheck, on a system other than Linux on
# x64, and with no folder to fetch into.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bash=$(command -v bash)
fail() {
  cat "$work/output" >&2 2>/dev/null || true
  echo "test-check-workflows.sh: $*" >&2
  exit 1
}

repo=$work/repo
mkdir -p "$repo/infra/ci-runner" "$repo/.github/workflows"
cp "$here/check-workflows.sh" "$repo/infra/ci-runner/"
cp "$here/../../.github/actionlint.yaml" "$repo/.github/"

# Writes the workflow the test reads, as check.yml or the file named, in
# place of any other.
workflow() { # <text> [<file name>]
  rm -f "$repo/.github/workflows/"*
  printf '%s\n' "$1" >"$repo/.github/workflows/${2:-check.yml}"
}
# The stand-in curl, which records each fetch from GitHub in $work/fetched.
# With XRIO_TEST_CUT, a transfer cut short; with XRIO_TEST_OTHER, an archive
# that holds an actionlint other than the release's, which records that it
# ran in $work/ran.
real_curl=$(command -v curl)
mkdir -p "$work/bin" "$work/other/actionlint"
printf '#!%s\ntouch %q\n' "$bash" "$work/ran" >"$work/other/actionlint/actionlint"
chmod +x "$work/other/actionlint/actionlint"
tar -czf "$work/other/archive.tar.gz" -C "$work/other/actionlint" actionlint
cat >"$work/bin/curl" <<EOF
#!$bash
set -euo pipefail
arguments=("\$@")
while ((\$# > 1)); do
  if [[ \$1 == --output ]]; then output=\$2; fi
  shift
done
if [[ -n \${XRIO_TEST_CUT:-} ]]; then
  echo "curl: (18) transfer closed with outstanding read data remaining" >&2
  exit 18
elif [[ -n \${XRIO_TEST_OTHER:-} ]]; then
  cp "$work/other/archive.tar.gz" "\$output"
elif [[ -f "$work/release.tar.gz" ]]; then
  cp "$work/release.tar.gz" "\$output"
else
  echo "\$1" >>"$work/fetched"
  "$real_curl" "\${arguments[@]}"
  cp "\$output" "$work/release.tar.gz"
fi
EOF
chmod +x "$work/bin/curl"

# The variables the script runs with besides the test's, as env takes them.
path=PATH=$work/bin:$PATH
with=("$path")
# Runs the script; its status is the function's, its output in $work/output.
check() {
  env "${with[@]}" "$bash" "$repo/infra/ci-runner/check-workflows.sh" >"$work/output" 2>&1
}
# The script exits with <status>, and its output holds <text>.
expect() { # <case> <status> <text>
  local status=0
  check || status=$?
  ((status == $2)) || fail "$1: exit $status, not $2"
  grep -qF -- "$3" "$work/output" || fail "$1: the output does not say: $3"
}

# shellcheck disable=SC2016 # the workflow's own expressions and variables
passing='on: push
permissions: {}
jobs:
  check:
    runs-on: [self-hosted, linux, x64, xrio-bench]
    env:
      FOLDER: ${{ github.workspace }}/x
    steps:
      - run: echo "$FOLDER" "$RUNNER_TEMP"'

workflow "$passing"
check || fail "a workflow on our own runners' label is refused"

# GitHub refuses the whole file, and runs none of its jobs.
workflow "${passing/github.workspace/runner.temp}"
expect "a job's env that names the runner context" 1 'context "runner" is not allowed here'

workflow "${passing/echo/CI= echo}"
expect "a run script ShellCheck warns on" 1 SC1007

workflow "${passing/xrio-bench/xrio-bnech}"
expect "a label that is not our runners'" 1 'label "xrio-bnech" is unknown'

# concurrency's key queue, which the settings pass over in release-pr.yml
# alone, and no other key there.
queued="concurrency:
  group: one
  cancel-in-progress: false
  queue: max
$passing"
workflow "$queued" release-pr.yml
check || fail "concurrency's key queue is refused in release-pr.yml"
workflow "${queued/queue:/queued:}" release-pr.yml
expect "another key concurrency does not take, in release-pr.yml" 1 'unexpected key "queued" for "concurrency" section'
workflow "$queued"
expect "concurrency's key queue in a file other than release-pr.yml" 1 'unexpected key "queue" for "concurrency" section'

workflow "$passing"
cp "$repo/.github/actionlint.yaml" "$work/actionlint.yaml"
# The settings' own ignore entry, as an expression that does not compile.
sed -i "s/- 'unexpected key .*'/- '('/" "$repo/.github/actionlint.yaml"
grep -qF -- "- '('" "$repo/.github/actionlint.yaml" || fail "the settings hold no ignore entry to replace"
expect "settings actionlint cannot read" 3 "invalid regular expression"
rm "$repo/.github/actionlint.yaml"
expect "no settings" 2 "actionlint.yaml is missing"
cp "$work/actionlint.yaml" "$repo/.github/"

status=0
"$bash" "$repo/infra/ci-runner/check-workflows.sh" .github/workflows/check.yml >"$work/output" 2>&1 || status=$?
if ((status != 2)) || ! grep -qF "usage: check-workflows.sh" "$work/output"; then
  fail "a file named on the command line is taken: exit $status"
fi

with=("$path" XRIO_TEST_OTHER=1)
expect "an archive other than the pinned one" 2 "does not have the SHA-256 pinned here"
[[ ! -e $work/ran ]] || fail "an archive other than the pinned one ran"
with=("$path" XRIO_TEST_CUT=1)
expect "a download cut short" 2 "could not download"
with=("$path" TMPDIR=/dev/null)
expect "no folder to fetch into" 2 "could not make a folder for actionlint"

mkdir -p "$work/other-system"
# shellcheck disable=SC2016 # the stand-in's own argument
printf '#!%s\ncase $1 in -s) echo Darwin ;; -m) echo arm64 ;; *) exit 1 ;; esac\n' "$bash" >"$work/other-system/uname"
chmod +x "$work/other-system/uname"
with=("PATH=$work/other-system:$work/bin:$PATH")
expect "a system other than Linux on x64" 2 "not for Darwin on arm64"

# A PATH with what the script needs before it looks for ShellCheck, and no
# ShellCheck.
mkdir -p "$work/no-shellcheck"
for tool in uname dirname curl sha256sum tar; do
  ln -s "$(command -v "$tool")" "$work/no-shellcheck/$tool"
done
with=("PATH=$work/no-shellcheck")
expect "no ShellCheck" 2 "shellcheck not found"

fetches=$(wc -l <"$work/fetched")
((fetches == 1)) || fail "the archive was fetched from GitHub $fetches times, not once"

echo "test-check-workflows.sh: every case passed"
