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
# says why.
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
uninstallable=(
  "engines-past-floor|contract|const [major, minor] = manifest.engines.node.slice(2).split('.').map(Number); manifest.engines.node = '>=' + major + '.' + (minor + 1)|EBADENGINE"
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
# runs npm, says why a runtime failed: pnpm's own error when it cannot fetch
# the runtime or a signal ended it, and the status it ended with, which is
# the runtime's own whenever it exits with one and the only word of a runtime
# that ends with no output of its own.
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
floor="$(node_floor)"
runtime_fails unfetchable node@runtime:0.0.1 --version
says unfetchable "$fixture/unfetchable.log" "ERR_PNPM_NODEJS_VERSION_NOT_FOUND" "a runtime pnpm cannot fetch"
says unfetchable "$fixture/unfetchable.log" "FAIL: node@runtime:0.0.1, exit status 1" "a runtime pnpm cannot fetch"
runtime_fails silent "node@runtime:$floor" -e 'process.exit(3)'
says silent "$fixture/silent.log" "FAIL: node@runtime:$floor, exit status 3" "a runtime that ends with no output"
runtime_fails killed "node@runtime:$floor" -e 'process.kill(process.pid, "SIGKILL")'
says killed "$fixture/killed.log" "was killed with SIGKILL" "a runtime a signal ends"
says killed "$fixture/killed.log" "FAIL: node@runtime:$floor, exit status 1" "a runtime a signal ends"
echo "ok: a runtime that cannot be fetched, ends with no output or is killed says why"

# make_program fetches Node at the SDK's floor the same way: a floor pnpm
# cannot fetch says so. node_floor is replaced in the case's subshell alone.
if (
  node_floor() { echo 0.0.1; }
  make_program "$fixture/floor-unfetchable" "$contract" "$sdk"
) > "$fixture/floor-unfetchable.log" 2>&1; then
  fail "a program installs on a Node pnpm cannot fetch"
fi
says floor-unfetchable "$fixture/floor-unfetchable.log" "ERR_PNPM_NODEJS_VERSION_NOT_FOUND" "the install on a Node pnpm cannot fetch"
says floor-unfetchable "$fixture/floor-unfetchable.log" "npm on Node 0.0.1 did not install the packed files" \
  "the install on a Node pnpm cannot fetch"
echo "ok: a program's install on a Node pnpm cannot fetch says why"

# check-runtimes.sh runs each runtime with in_runtime: a runtime of its own
# that pnpm cannot fetch fails the check, which says why.
if bash "$here/check-runtimes.sh" deno@runtime:0.0.1 > "$fixture/check-runtimes.log" 2>&1; then
  cat "$fixture/check-runtimes.log"
  fail "check-runtimes.sh passes with a runtime pnpm cannot fetch"
fi
says check-runtimes "$fixture/check-runtimes.log" "ERR_PNPM_DENO_MISSING_ASSETS" "the check of a runtime pnpm cannot fetch"
says check-runtimes "$fixture/check-runtimes.log" "FAIL: deno@runtime:0.0.1, exit status 1" \
  "the check of a runtime pnpm cannot fetch"
echo "ok: check-runtimes.sh with a runtime pnpm cannot fetch says why"
echo "check-packed.sh: all cases passed"
