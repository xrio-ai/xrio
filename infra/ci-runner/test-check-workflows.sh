#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks check-workflows.sh in a copy of the repository's layout, with the
# repository's actionlint settings and workflows written here: actionlint,
# fetched as the script fetches it, refuses a job's env that names the runner
# context, which GitHub refuses for the whole file, a run script ShellCheck
# warns on and a label that is not our runners', and passes a workflow on our
# own runners' label; and it passes over concurrency's key queue in
# release-pr.yml alone, as the settings say, with no other key there. Then, with
# stand-ins for curl and a PATH without ShellCheck, that the script runs no
# actionlint whose archive is cut short or differs from the pinned SHA-256,
# and none without ShellCheck.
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
# The variables the script runs with besides the test's, as env takes them.
with=()
# Runs the script; its status is the function's, its output in $work/output.
check() {
  local status=0
  env "${with[@]}" "$bash" "$repo/infra/ci-runner/check-workflows.sh" >"$work/output" 2>&1 || status=$?
  return "$status"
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
rm "$repo/.github/actionlint.yaml"
expect "no settings" 2 "actionlint.yaml is missing"
cp "$here/../../.github/actionlint.yaml" "$repo/.github/"

status=0
"$bash" "$repo/infra/ci-runner/check-workflows.sh" .github/workflows/check.yml >"$work/output" 2>&1 || status=$?
if ((status != 2)) || ! grep -qF "usage: check-workflows.sh" "$work/output"; then
  fail "a file named on the command line is taken: exit $status"
fi

# A stand-in curl: a transfer cut short with XRIO_TEST_CUT, otherwise an
# archive that holds an actionlint other than the release's, which records
# that it ran.
mkdir -p "$work/stand-in/actionlint"
cat >"$work/stand-in/actionlint/actionlint" <<EOF
#!$bash
touch "$work/ran"
EOF
chmod +x "$work/stand-in/actionlint/actionlint"
tar -czf "$work/stand-in/archive.tar.gz" -C "$work/stand-in/actionlint" actionlint
mkdir -p "$work/bin"
cat >"$work/bin/curl" <<EOF
#!$bash
while ((\$# > 1)); do
  if [[ \$1 == --output ]]; then output=\$2; fi
  shift
done
if [[ -n \${XRIO_TEST_CUT:-} ]]; then
  echo "curl: (18) transfer closed with outstanding read data remaining" >&2
  exit 18
fi
cp "$work/stand-in/archive.tar.gz" "\$output"
EOF
chmod +x "$work/bin/curl"

with=("PATH=$work/bin:$PATH")
expect "an archive other than the pinned one" 2 "does not have the SHA-256 pinned here"
[[ ! -e $work/ran ]] || fail "an archive other than the pinned one ran"
with=("PATH=$work/bin:$PATH" XRIO_TEST_CUT=1)
expect "a download cut short" 2 "could not download"

# A PATH with what the script needs before it looks for ShellCheck, and no
# ShellCheck.
mkdir -p "$work/no-shellcheck"
for tool in uname dirname curl sha256sum tar; do
  ln -s "$(command -v "$tool")" "$work/no-shellcheck/$tool"
done
with=("PATH=$work/no-shellcheck")
expect "no ShellCheck" 2 "shellcheck not found"

echo "test-check-workflows.sh: every case passed"
