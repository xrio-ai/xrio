#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises the CI warning with real browser inputs and the recording script.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/repo"
cp -R "$repo/browser" "$work/repo/browser"
check() { bash "$here/check-main-inputs.sh" "$work/repo" "$work/ci/main-inputs.txt" >"$work/check.log" 2>&1; }
fail() { cat "$work/check.log" >&2; echo "$*" >&2; exit 1; }
warning() {
  check || fail "A retention warning failed the step"
  grep -qF '::warning::' "$work/check.log" || fail "No retention warning"
  grep -qF '<repo-dir>/infra/ci-runner/record-main-inputs.sh <repo-dir>' "$work/check.log" || fail "No repair command"
  grep -qF 'where <repo-dir> is a copy of current main' "$work/check.log" || fail "No instruction to use current main"
}
current() {
  check || fail "A current record failed the step"
  grep -qx "main's release build $1 is recorded for retention" "$work/check.log" || fail "A current record was not recognized"
}

# An absent record warns without failing the step.
warning
[[ ! -e $work/ci/main-inputs.txt ]] || fail "The check wrote a missing record"

# The writer's current release record passes, including without a newline.
bash "$here/record-main-inputs.sh" "$work/repo" "$work/ci" >"$work/record.log"
recorded=$(<"$work/ci/main-inputs.txt")
current "$recorded"
printf '%s' "$recorded" >"$work/ci/main-inputs.txt"
current "$recorded"

# A merge that changes the browser makes the old record stale. The check
# warns and leaves the record alone; only the build server's writer owns it.
printf '\n# Changed build input\n' >>"$work/repo/browser/args/common.gn"
warning
[[ $(<"$work/ci/main-inputs.txt") == "$recorded" ]] || fail "The check changed the stale record"
bash "$here/record-main-inputs.sh" "$work/repo" "$work/ci" >"$work/record.log"
current "$(<"$work/ci/main-inputs.txt")"

# Empty, malformed and wrong-variant records must not look current.
for record in '' not-a-build "$(bash "$here/browser-inputs.sh" "$work/repo" dcheck)"; do
  printf '%s\n' "$record" >"$work/ci/main-inputs.txt"
  warning
  [[ $(<"$work/ci/main-inputs.txt") == "$record" ]] || fail "The check changed an invalid record"
done

# Failure to hash the checkout must not be reported as a retention warning.
rm "$work/repo/browser/chromium_version.txt"
if check; then
  fail "Checking a checkout with a missing build input succeeded"
fi
if grep -qE '::warning::|is recorded for retention' "$work/check.log"; then
  fail "A hashing error was reported as a completed retention check"
fi

# The workflow checks main's record only on a push to main, even if an earlier
# step failed, while leaving cancelled runs alone.
awk '/^      - name: Check main build retention$/ { print; getline; print; getline; print }' \
  "$repo/.github/workflows/ci.yml" >"$work/step"
cat >"$work/expected-step" <<'YAML'
      - name: Check main build retention
        if: ${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}
        run: bash infra/ci-runner/check-main-inputs.sh .
YAML
diff -u "$work/expected-step" "$work/step"

echo "check-main-inputs.sh: current records pass, missing or stale records warn, and hashing errors fail"
