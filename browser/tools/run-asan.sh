#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Runs a built ASan variant, keeping raw output and symbolized reports.
#
#   XRIO_LOCATION_DATABASE=/path/to/location.mmdb \
#     browser/tools/run-asan.sh CHROMIUM_SRC RESULTS_DIRECTORY
#
# Uses the existing runner image, or XRIO_ASAN_IMAGE, with a runner's limits
# (infra/ci-runner/limits.sh). It never stages a build. Stopping it with HUP, INT
# or TERM stops its container too.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"
# shellcheck source=../../infra/ci-runner/limits.sh
source "$browser_dir/../infra/ci-runner/limits.sh"
(( $# == 2 )) || die 'usage: run-asan.sh CHROMIUM_SRC RESULTS_DIRECTORY'
[[ $(uname -s) == Linux ]] || die 'ASan runs require Linux'
src=$(chromium_src "$1")
repo=$(cd "$browser_dir/.." && pwd)
out=$src/out/xrio-asan
location=${XRIO_LOCATION_DATABASE:?set XRIO_LOCATION_DATABASE to the location database}
[[ -s $location ]] || die 'the location database is missing or empty'
location=$(realpath "$location")
require_patched_checkout "$src" "$(pinned_version)"
# The build's records name this directory's input hash, which covers the patch
# files, but the build compiled the checkout's commits: a run's record says
# what it ran only where those are the series' patches.
bash "$browser_dir/tools/check-series.sh" "$src" >/dev/null ||
  die "the checkout does not hold exactly the patches of $browser_dir/patches: export its commits, or import, then build again"
require_unchanged_xrio_copy "$src"
diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null || die 'build this worktree before running ASan'
[[ -x $out/chrome && -x $out/xrio_persona_validator_fixture ]] || die 'build the ASan default targets first'
expected_persona_record=$(persona_validator_build_record "$src" "$out" asan)
[[ -f $out/XRIO_PERSONA_VALIDATOR_BUILD.txt && $(<"$out/XRIO_PERSONA_VALIDATOR_BUILD.txt") == "$expected_persona_record" ]] ||
  die 'the ASan build record is missing or stale'
inputs=$(browser_input_hash asan)
revisions=$(source_revisions "$src")
native_record=$out/XRIO_NATIVE_TESTS_BUILD.txt
expected_native_record=$(browser_native_tests_record "$src" "$out" asan)
[[ -f $native_record && $(<"$native_record") == "$expected_native_record" ]] ||
  die 'the ASan native-test build record is missing or stale'
chrome_record=$out/XRIO_CHROME_BUILD.txt
expected_chrome_record=$(chrome_build_record "$src" "$out" asan)
[[ -f $chrome_record && $(<"$chrome_record") == "$expected_chrome_record" ]] ||
  die 'the ASan chrome build record is missing or stale'
mkdir -p "$2"
results=$(mktemp -d "$(realpath "$2")/asan.XXXXXX")
image=${XRIO_ASAN_IMAGE:-xrio-ci-runner}
{
  printf 'inputs %s\n' "$inputs"
  printf '%s\n' "$revisions"
  printf 'started %s\n' "$(date -u +%FT%TZ)"
  docker image inspect --format 'image {{.Id}}' "$image"
  printf 'limits %s\n' "${runner_limits[*]}"
} > "$results/RUN.txt"
cp "$out/args.gn" "$results/args.gn"
cp "$browser_dir/unit_tests.txt" "$results/unit_tests.txt"
cp "$chrome_record" "$native_record" "$out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$results/"
set +e
run_container "xrio-${results##*/}" --rm --interactive "${runner_limits[@]}" --user "$(id -u):$(id -g)" \
  --security-opt "seccomp=$repo/infra/ci-runner/seccomp.json" \
  --env HOME=/tmp/xrio-asan-home --env CI=true \
  --env XRIO_BROWSER_PATH=/tmp/xrio-asan/chrome/chrome \
  --env XRIO_BROWSER_VARIANT=asan \
  --env XRIO_PERSONA_VALIDATOR_PATH=/tmp/xrio-asan/validator/xrio_persona_validator_fixture \
  --env XRIO_LOCATION_DATABASE=/location.mmdb \
  --volume "$out:/browser:ro" --volume "$src:/chromium:ro" \
  --volume "$repo:/work:ro" --volume "$results:/reports" \
  --volume "$location:/location.mmdb:ro" --workdir /work \
  --entrypoint bash "$image" -s <<'CONTAINER'
set -euo pipefail
# The container's own cgroup, which each phase's resource record samples.
cgroup=/sys/fs/cgroup
for file in memory.current memory.stat memory.events memory.max cpu.max; do
  if [[ ! -r $cgroup/$file ]]; then
    printf 'The container has no %s: the resource record needs cgroup v2\n' "$cgroup/$file" >&2
    exit 1
  fi
done
# The limits the container got, which the results check compares with the
# ones RUN.txt says it asked for.
printf 'memory.max %s\ncpu.max %s\n' "$(<"$cgroup/memory.max")" "$(<"$cgroup/cpu.max")" > /reports/limits.txt
mkdir -p "$HOME" /reports/raw /reports/symbolized
scratch=/tmp/xrio-asan
trap 'rm -rf "$scratch"' EXIT
prepare() {
  local binary=$1 directory=$scratch/$2 file
  mkdir -p "$directory"
  for file in /browser/*; do
    [[ $(basename "$file") == "$binary" || $(basename "$file") == personas ]] || ln -s "$file" "$directory/"
  done
  cp --reflink=auto "/browser/$binary" "$directory/$binary.real"
  cp /work/browser/tools/asan-executable.sh "$directory/$binary"
  printf '/reports/raw\n' > "$directory/asan-report-directory"
}
prepare chrome chrome
# The Engine reads a build's Persona library beside its executable, where its
# archive holds it; an output directory holds none, so the browser's folder
# takes this repository's.
ln -s /work/packages/engine/personas "$scratch/chrome/personas"
prepare xrio_persona_validator_fixture validator
# An existing host install can name a pnpm store unavailable in this container.
# Install in a temporary copy so the caller's dependencies remain usable.
rsync -a --exclude=.git --exclude=node_modules --exclude=.pnpm-store --exclude=.env /work/ "$scratch/repo/"
cd "$scratch/repo"
pnpm install --frozen-lockfile </dev/null
export ASAN_OPTIONS=symbolize=0:handle_abort=1
export G_SLICE=always-malloc NSS_DISABLE_ARENA_FREE_LIST=1 NSS_DISABLE_UNLOAD=1
failed=0
printf 'phase\tseconds\texit\n' > /reports/phases.tsv
phase() {
  local name=$1 start result directory resources control=$scratch/resources
  shift
  mkdir -p "/reports/raw/$name"
  # The driver filters environment variables; the sidecar carries this phase.
  for directory in "$scratch/chrome" "$scratch/validator"; do
    printf '/reports/raw/%s\n' "$name" > "$directory/asan-report-directory"
  done
  rm -rf "$control" && mkdir "$control"
  python3 /work/browser/tools/asan_resources.py "$cgroup" "$name" /reports/resources.tsv "$control" &
  resources=$!
  # The phase starts once the record has its starting counts, or has failed.
  until [[ -e $control/started ]] || ! kill -0 "$resources" 2>/dev/null; do sleep 0.05; done
  start=$(date +%s)
  set +e
  "$@" </dev/null > "/reports/$name.log" 2>&1
  result=$?
  touch "$control/stopped"
  # A record that failed is missing from resources.tsv, which fails validation.
  wait "$resources"
  set -e
  printf '%s\t%s\t%s\n' "$name" "$(( $(date +%s) - start ))" "$result" >> /reports/phases.tsv
  if (( result != 0 )); then failed=1; fi
}
while read -r binary filter extra || [[ -n ${binary:-} ]]; do
  [[ -n ${binary:-} && $binary != \#* ]] || continue
  if [[ -z ${filter:-} || -n ${extra:-} || ! -x /browser/$binary ]]; then
    printf 'Invalid native test entry: %s %s %s\n' "$binary" "${filter:-}" "${extra:-}" >&2
    exit 1
  fi
  name=native-${binary//\//_}
  phase "$name" bash /work/browser/tools/run-native-tests.sh "/browser/$binary" "$filter" "/reports/$name.json"
done < /work/browser/unit_tests.txt
# ASan browser processes exceed the runner's memory limit at the default file
# concurrency. Some Persona files read many Sessions at once in one browser,
# and two of those side by side exceed it too, so Persona runs one file at a
# time. Two integration files side by side passed 12 GiB less page cache and
# reached the memory limit, so integration runs one file at a time as well.
for run in parity:2 persona:1 integration:1; do
  suite=${run%:*}
  phase "$suite" pnpm "test:$suite" --maxWorkers="${run#*:}" \
    --reporter=json --outputFile="/reports/$suite.json"
done
cat "$cgroup/memory.events" > /reports/memory.events
# A caller can ignore a browser's exit, so a report also fails the whole run.
if ! python3 /work/browser/tools/asan_results.py /reports /chromium /browser; then failed=1; fi
cat /reports/phases.tsv /reports/resources.tsv
exit "$failed"
CONTAINER
result=$?
set -e
[[ $(<"$chrome_record") == "$expected_chrome_record" ]] || die 'chrome changed during the ASan run'
[[ $(<"$native_record") == "$expected_native_record" ]] || die 'a native test binary changed during the ASan run'
[[ $(<"$out/XRIO_PERSONA_VALIDATOR_BUILD.txt") == "$expected_persona_record" ]] || die 'the Persona validator changed during the ASan run'
{
  printf 'finished %s\n' "$(date -u +%FT%TZ)"
  printf 'exit %s\n' "$result"
} >> "$results/RUN.txt"
[[ -f $results/counts.json ]] || die "the ASan run did not finish result validation: $results"
[[ $inputs == "$(browser_input_hash asan)" ]] || die 'browser inputs changed during the run'
printf 'ASan results: %s\n' "$results"
exit "$result"
