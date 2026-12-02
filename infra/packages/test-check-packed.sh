#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-packed.sh and program.sh's check of a program's types: the
# contract, packed as it is, passes, and each broken version of it below
# fails the check, with the problem it was made to have:
# its exports map naming a file the package lacks, its own source, or its
# conditions in an order TypeScript does not read, which publint finds; and
# its types given as CommonJS's, or not given at all, which only attw finds.
# Each is the packed contract with only its manifest, and for the last two a
# file of its types, changed. Then a program's types pass against the SDK as
# packed, and fail against one whose `./effect` names another entry's types,
# which publint and attw both take; and a contract that needs a later Node
# than the SDK's floor, and an SDK that does not depend on the packed
# contract's own version, or not at all, each fail a program's install. And
# a runtime that fails, in program.sh's in_runtime and in check-runtimes.sh,
# says why, and one that pnpm fails to fetch is asked for again, a bounded
# number of times.
set -euo pipefail
# So that a command substitution stops at its first failing step too, as `set -e` alone does not.
shopt -s inherit_errexit
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
fixture="$(mktemp -d)"
readonly here root fixture
trap 'rm -rf "$fixture"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=program.sh
source "$here/program.sh"
contract="$(pack_package "$root/packages/contract" "$fixture")" || fail 'the contract does not pack'
bash "$here/check-packed.sh" --packed "$contract" > "$fixture/log" 2>&1 || {
  cat "$fixture/log"
  fail 'the contract, packed as it is, fails the check'
}

# Writes the packed file <packed> again, as `$fixture/<name>.tgz`, with its
# manifest changed by <manifest change>, JavaScript that changes `manifest`,
# and after running the command <change>, if given, in the unpacked
# package's folder. Prints the new file's path.
#
# usage: repacked <packed> <name> <manifest change> [<change>]
repacked() {
  local original=$1 name=$2 edit=$3 change=${4-}
  rm -rf "$fixture/unpacked" || return 1
  mkdir "$fixture/unpacked" || return 1
  tar -xzf "$original" -C "$fixture/unpacked" || return 1
  node -e "
    const { readFileSync, writeFileSync } = require('node:fs')
    const file = process.argv[1]
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    $edit
    writeFileSync(file, JSON.stringify(manifest, null, 2))
  " "$fixture/unpacked/package/package.json" || return 1
  if [[ -n $change ]]; then (cd "$fixture/unpacked/package" && eval "$change") || return 1; fi
  tar -czf "$fixture/$name.tgz" -C "$fixture/unpacked" package || return 1
  echo "$fixture/$name.tgz"
}

# Whether the log <log> of the case <name>, without the colors the tools add
# when CI is set, which split a message's words, says <expected>: the test
# fails when it does not, saying which of <what> it was.
says() {
  local name=$1 log=$2 expected=$3 what=$4
  # Matched without a pipe, as literal text, so that no reader can stop early and leave sed writing to a closed pipe,
  # which `pipefail` would take for a log that does not say it.
  [[ $(sed $'s/\x1b\[[0-9;]*m//g' "$log") == *"$expected"* ]] || {
    cat "$log"
    fail "$what ($name) does not say: $expected"
  }
}

# Each case: its name, the contract's entry for ".", what the check must say, and the change to make, if any.
cases=(
  'types-missing|{"types":"./dist/missing.d.ts","default":"./dist/index.js"}|types is ./dist/missing.d.ts but the file does not exist|'
  'code-missing|{"types":"./dist/index.d.ts","default":"./dist/missing.js"}|default is ./dist/missing.js but the file does not exist|'
  'source-left|"./src/index.ts"|is ./src/index.ts but the file does not exist|'
  'types-after-code|{"default":"./dist/index.js","types":"./dist/index.d.ts"}|types should be the first in the object|'
  'types-as-commonjs|{"types":"./dist/index.d.cts","default":"./dist/index.js"}|Masquerading as CJS|cp dist/index.d.ts dist/index.d.cts'
  'untyped|{"default":"./dist/index.js"}|No types|rm dist/index.d.ts'
)
for case in "${cases[@]}"; do
  IFS='|' read -r name entry expected change <<< "$case"
  broken="$(repacked "$contract" "$name" "manifest.exports = { '.': $entry }" "$change")"
  if bash "$here/check-packed.sh" --packed "$broken" > "$fixture/$name.log" 2>&1; then
    cat "$fixture/$name.log"
    fail "the contract packed broken ($name) passes the check"
  fi
  says "$name" "$fixture/$name.log" "$expected" "the check of the contract packed broken"
  echo "ok: $name fails the check, which says: $expected"
done

# What only a program of the packed files finds (program.sh), which installs
# and type-checks against the SDK and the contract as packed.
sdk="$(pack_package "$root/packages/sdk" "$fixture")" || fail 'the SDK does not pack'
make_program "$fixture/sound" "$contract" "$sdk" > "$fixture/sound.log" 2>&1 || {
  cat "$fixture/sound.log"
  fail 'the packed files do not install in a program'
}
typecheck_program "$fixture/sound" > "$fixture/sound.log" 2>&1 || {
  cat "$fixture/sound.log"
  fail "a program's types fail against the SDK as packed"
}

# An SDK whose `./effect` names the index's types, which publint and attw
# take, as each file it names exists and resolves: a program that imports
# `XrioClient` from `@xrio/sdk/effect` compiles against the SDK as packed,
# and not against this one.
broken="$(repacked "$sdk" effect-types-elsewhere "manifest.exports['./effect'].types = './dist/index.d.ts'")"
make_program "$fixture/effect-types-elsewhere" "$contract" "$broken" > "$fixture/effect-types-elsewhere.log" 2>&1 || {
  cat "$fixture/effect-types-elsewhere.log"
  fail 'the SDK packed broken (effect-types-elsewhere) does not install in a program'
}
if typecheck_program "$fixture/effect-types-elsewhere" > "$fixture/effect-types-elsewhere.log" 2>&1; then
  fail "a program's types pass against the SDK packed broken (effect-types-elsewhere)"
fi
expected="has no exported member 'XrioClient'"
says effect-types-elsewhere "$fixture/effect-types-elsewhere.log" "$expected" "a program's types against the SDK packed broken"
echo "ok: effect-types-elsewhere fails a program's types, which say: $expected"

# Each case of a program that must not install: its name, the packed file to
# change, the change to its manifest, and what the install must say. A
# contract that needs a later Node than the SDK's floor, which the runner's
# Node installs and Node at that floor with engine checks does not; and an
# SDK that does not depend on the packed contract's own version, or not at
# all, which the program's override of the contract would otherwise hide.
floor="$(node_floor)"
IFS=. read -r floor_major floor_minor floor_patch <<< "$floor"
uninstallable=(
  "engines-past-floor|contract|manifest.engines.node = '>=$floor_major.$floor_minor.$((floor_patch + 1))'|EBADENGINE"
  "contract-elsewhere|sdk|manifest.dependencies['@xrio/contract'] = '99.0.0'|the packed SDK depends on @xrio/contract 99.0.0, not the packed contract's"
  "contract-missing|sdk|delete manifest.dependencies['@xrio/contract']|the packed SDK depends on @xrio/contract not at all"
)
declare -A label=([contract]=contract [sdk]=SDK)
for case in "${uninstallable[@]}"; do
  IFS='|' read -r name which edit expected <<< "$case"
  if [[ $which == contract ]]; then
    broken="$(repacked "$contract" "$name" "$edit")"
    pair=("$broken" "$sdk")
  else
    broken="$(repacked "$sdk" "$name" "$edit")"
    pair=("$contract" "$broken")
  fi
  if make_program "$fixture/$name" "${pair[@]}" > "$fixture/$name.log" 2>&1; then
    fail "the ${label[$which]} packed broken ($name) installs in a program"
  fi
  says "$name" "$fixture/$name.log" "$expected" "the install of the ${label[$which]} packed broken"
  echo "ok: $name fails the install, which says: $expected"
done

# in_runtime, with which check-runtimes.sh runs each runtime and make_program
# runs npm, says why a runtime failed: pnpm's own error, and that pnpm could
# not fetch it, after three asks; or the status it ended with, the only word
# of a runtime that ends with no output of its own. A case runs with no
# pause between its asks, in its own subshell, only when every fetch of it
# goes to a stand-in for pnpm, which makes no request. Every real fetch keeps
# the pause it has in the check, 30 s.
#
# usage: runtime_fails <name> <runtime> <argument>...
runtime_fails() {
  local name=$1
  shift
  if (cd "$fixture" && in_runtime "$@") > "$fixture/$name.log" 2>&1; then
    cat "$fixture/$name.log"
    fail "the runtime case $name succeeded"
  fi
}
[[ $runtime_fetch_pause == 30 ]] || fail "a real fetch pauses $runtime_fetch_pause s between asks, not 30"
runtime_fails silent "node@runtime:$floor" -e 'process.exit(3)'
says silent "$fixture/silent.log" "FAIL: node@runtime:$floor, exit status 3" "a runtime that ends with no output"
runtime_fails killed "node@runtime:$floor" -e 'process.kill(process.pid, "SIGKILL")'
says killed "$fixture/killed.log" "FAIL: node@runtime:$floor, exit status 137, as signal 9 ending it gives" \
  "a runtime a signal ends"
echo "ok: a runtime that ends with no output or is killed says why"

# A stand-in for pnpm in <folder>, put first on PATH, which answers each call
# as <how> says: fail-first fails its first call, as pnpm fails when GitHub's
# release host fails one request; fail-all fails every call; fail-deno fails
# each call for Deno, with no request to GitHub's API; print-nothing exits 0
# and prints nothing; print-folder prints a folder, which can be searched as
# an executable can be run. Otherwise a call that asks Node at a version for
# its path is answered with the Node that runs this test (XRIO_TEST_NODE),
# and any other `dlx` fails, so that no stand-in's case can fetch a real
# runtime; any other call, as pack.sh's, goes to pnpm itself
# (XRIO_TEST_PNPM). It counts its calls in <folder>/calls, and writes the
# time of each in <folder>/times.
#
# usage: pnpm_standin <folder> <how>
pnpm_standin() {
  mkdir "$1" || return 1
  echo "$2" > "$1/how"
  cat > "$1/pnpm" <<'STANDIN'
#!/usr/bin/env bash
here=$(dirname "$0")
calls=$(($(cat "$here/calls" 2>/dev/null || echo 0) + 1))
echo "$calls" > "$here/calls"
echo "$EPOCHREALTIME" >> "$here/times"
failure() {
  echo "[ERR_PNPM_DENO_GITHUB_FAILURE] the stand-in's failure, call $calls" >&2
  exit 1
}
case $(<"$here/how") in
  fail-first) ((calls > 1)) || failure ;;
  fail-all) failure ;;
  fail-deno) [[ $* != *deno@* ]] || failure ;;
  print-nothing) exit 0 ;;
  print-folder) echo "$here" && exit 0 ;;
esac
if [[ $1 == --loglevel=error && $2 == dlx && $3 == node@runtime:* && $* == *process.execPath* ]]; then
  echo "$XRIO_TEST_NODE"
  exit 0
fi
if [[ ${2-} == dlx ]]; then
  echo "the stand-in would hand a fetch to pnpm itself: $*" >&2
  exit 1
fi
exec "$XRIO_TEST_PNPM" "$@"
STANDIN
  chmod +x "$1/pnpm"
}
export XRIO_TEST_PNPM XRIO_TEST_NODE
XRIO_TEST_PNPM="$(command -v pnpm)"
XRIO_TEST_NODE="$(command -v node)"

# Failed once, a runtime is asked for again after the pause, and runs: the
# stand-in's own Node, so that the case takes two calls whatever the network.
pnpm_standin "$fixture/once" fail-first
(
  runtime_fetch_pause=2
  cd "$fixture" && PATH="$fixture/once:$PATH" in_runtime "node@runtime:$floor" -e 'console.log("ran")'
) > "$fixture/once.log" 2>&1 || {
  cat "$fixture/once.log"
  fail "a runtime pnpm failed to fetch once did not run"
}
says once "$fixture/once.log" "the stand-in's failure, call 1" "a runtime pnpm failed to fetch once"
says once "$fixture/once.log" "on attempt 1 of 3" "a runtime pnpm failed to fetch once"
says once "$fixture/once.log" "ran" "a runtime pnpm failed to fetch once"
[[ $(<"$fixture/once/calls") == 2 ]] || fail "a runtime pnpm failed to fetch once took $(<"$fixture/once/calls") calls, not 2"
awk 'NR == 1 { first = $1 } NR == 2 { exit !($1 - first >= 2) }' "$fixture/once/times" ||
  fail "a runtime pnpm failed to fetch once was asked for again before the pause: $(tr '\n' ' ' < "$fixture/once/times")"

# Failed every time, or answered with no executable, it is asked for three times, then fails.
for how in fail-all print-nothing print-folder; do
  pnpm_standin "$fixture/$how" "$how"
  (
    runtime_fetch_pause=0
    PATH="$fixture/$how:$PATH" runtime_fails "$how" "node@runtime:$floor" -e 'console.log("ran")'
  )
  says "$how" "$fixture/$how.log" "on attempt 3 of 3" "a runtime pnpm never fetches"
  says "$how" "$fixture/$how.log" "FAIL: node@runtime:$floor, which pnpm could not fetch" "a runtime pnpm never fetches"
  ! grep -q "the stand-in would hand a fetch" "$fixture/$how.log" || fail "the stand-in ($how) was asked for a real fetch"
  [[ $(<"$fixture/$how/calls") == 3 ]] || fail "a runtime pnpm never fetches ($how) took $(<"$fixture/$how/calls") calls, not 3"
done
says fail-all "$fixture/fail-all.log" "[ERR_PNPM_DENO_GITHUB_FAILURE] the stand-in's failure, call 3" \
  "pnpm's own error, from a runtime pnpm never fetches"
says print-nothing "$fixture/print-nothing.log" "pnpm printed \"\" for node@runtime:$floor, not an executable" \
  "a runtime pnpm answers with no executable"
says print-folder "$fixture/print-folder.log" "pnpm printed \"$fixture/print-folder\" for node@runtime:$floor, not an executable" \
  "a runtime pnpm answers with a folder"
echo "ok: a runtime pnpm fails to fetch once runs after the pause, and one it never fetches is asked for three times"

# make_program fetches Node at the SDK's floor the same way: a floor pnpm
# never fetches, as the stand-in that fails every call, says so.
if (
  runtime_fetch_pause=0
  PATH="$fixture/fail-all:$PATH" make_program "$fixture/floor-unfetchable" "$contract" "$sdk"
) > "$fixture/floor-unfetchable.log" 2>&1; then
  fail "a program installs on a Node pnpm cannot fetch"
fi
says floor-unfetchable "$fixture/floor-unfetchable.log" "the stand-in's failure" "the install on a Node pnpm cannot fetch"
says floor-unfetchable "$fixture/floor-unfetchable.log" "npm on Node $floor did not install the packed files" \
  "the install on a Node pnpm cannot fetch"
echo "ok: a program's install on a Node pnpm cannot fetch says why"

# check-runtimes.sh runs each runtime with in_runtime: Deno, which the
# stand-in fails, with no request to GitHub's API, fails the check, which says
# why. The stand-in answers Node, for the program's install, with this
# test's Node, so that no fetch of the case is real and none waits.
pnpm_standin "$fixture/deno" fail-deno
if PATH="$fixture/deno:$PATH" XRIO_RUNTIME_FETCH_PAUSE=0 bash "$here/check-runtimes.sh" deno@runtime:2.9.6 \
  > "$fixture/check-runtimes.log" 2>&1; then
  cat "$fixture/check-runtimes.log"
  fail "check-runtimes.sh passes with a runtime pnpm cannot fetch"
fi
says check-runtimes "$fixture/check-runtimes.log" "the stand-in's failure" "the check of a runtime pnpm cannot fetch"
says check-runtimes "$fixture/check-runtimes.log" "on attempt 3 of 3" "the check of a runtime pnpm cannot fetch"
says check-runtimes "$fixture/check-runtimes.log" "FAIL: deno@runtime:2.9.6, which pnpm could not fetch" \
  "the check of a runtime pnpm cannot fetch"
echo "ok: check-runtimes.sh with a runtime pnpm cannot fetch says why"
echo "check-packed.sh: all cases passed"
