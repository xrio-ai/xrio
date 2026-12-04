#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-packed.sh and program.sh's check of a program's types: the
# contract, packed as it is, passes, and each broken version of it below
# fails the check, with the problem it was made to have:
# its exports map naming a file the package lacks, its own source, or its
# conditions in an order TypeScript does not read, which publint finds; its
# types given as CommonJS's, or not given at all, which only attw finds; and
# its LICENSE or NOTICE left out, or its NOTICE blank, which
# license-files.sh finds. Each is the packed contract with only its
# manifest, or a file of its types or one of those two, changed. Then each
# contract broken past the license boundary fails it, which none of those
# sees: by an entry that is a link, a file of a kind it may not hold, an
# entry outside its package folder, or a header whose size the check cannot
# read; by a license other than MIT, a name no package of the workspace has,
# a dependency at another version than the workspace installs, or one whose
# license is not on the list; by an import of a package it does not declare,
# of a development dependency, of a file outside it, or in a declaration's
# import type; by each loader the lint rules refuse, under a comment that
# turns one of those rules off, or all, too, since the check's copy follows
# none; and by code oxlint does not lint. Its name is held to
# `Published.ts`'s list, as names-check.mjs reads it: packed as
# `xrio-engine`, a name no package is published under, it fails; checked
# against its folder, given by the link pnpm makes to it in the SDK's
# node_modules, by a full path or by relative ones with CDPATH set, it
# passes, and packed as `xrio-sdk`, it fails. Then the SDK, packed as it is,
# passes the check, and a program's types pass against it, and fail against
# one whose `./effect` names another entry's types, which publint and attw
# both take; and a contract that needs a later Node than the SDK's floor,
# and an SDK that does not depend on the packed contract's own version, or
# not at all, each fail a program's install. And a runtime that fails, in
# program.sh's in_runtime and in check-runtimes.sh, says why, and one that
# pnpm fails to fetch is asked for again, a bounded number of times.
set -euo pipefail
# So that a command substitution stops at its first failing step too, as `set -e` alone does not.
shopt -s inherit_errexit
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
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
# shellcheck source=test-packed.sh
source "$here/test-packed.sh"
contract="$(pack_package "$root/packages/contract" "$fixture")" || fail 'the contract does not pack'
bash "$here/check-packed.sh" --packed "$contract" > "$fixture/log" 2>&1 || {
  cat "$fixture/log"
  fail 'the contract, packed as it is, fails the check'
}

# The packed file <file> fails the check, which says <expected>.
#
# usage: fails_check <name> <file> <expected>
fails_check() {
  local name=$1 file=$2 expected=$3
  if bash "$here/check-packed.sh" --packed "$file" > "$fixture/$name.log" 2>&1; then
    cat "$fixture/$name.log"
    fail "the contract packed broken ($name) passes the check"
  fi
  says "$name" "$fixture/$name.log" "$expected" "the check of the contract packed broken"
  echo "ok: $name fails the check, which says: $expected"
}

# The contract with its manifest changed by <manifest change>, and <change>
# run in its folder, fails the check, which says <expected>.
#
# usage: broken_contract <name> <manifest change> <change> <expected>
broken_contract() {
  local broken
  # Made apart from the call, so that a repack that fails stops the test, as it does in an assignment.
  broken="$(repacked "$contract" "$1" "$2" "$3")"
  fails_check "$1" "$broken" "$4"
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
  broken_contract "$name" "manifest.exports = { '.': $entry }" "$change" "$expected"
done

# Each case of the license files: its name, the change to the unpacked
# package, and what the check must say.
license_cases=(
  'license-missing|rm LICENSE|license-missing.tgz holds no LICENSE at its root'
  'notice-missing|rm NOTICE|notice-missing.tgz holds no NOTICE at its root'
  'notice-blank|printf "\n \n" > NOTICE|notice-blank.tgz holds a NOTICE without text'
)
for case in "${license_cases[@]}"; do
  IFS='|' read -r name change expected <<< "$case"
  broken_contract "$name" '' "$change" "$expected"
done

# What only the license boundary finds in a packed MIT package. First, the
# archive's entries.
broken_contract link '' 'ln -s index.js dist/alias.js' 'package/dist/alias.js: a symbolic link'
# Which of the two names tar stores as the link follows the order it reads
# the folder in, so the case expects either.
broken_contract hard-link '' 'ln dist/Batch.js dist/Copy.js' 'js: a hard link, where a file or a folder belongs'
broken_contract data-file '' "echo '{}' > dist/data.json" 'dist/data.json: a file a packed MIT package may not hold'
rm -rf "$fixture/unpacked"
mkdir -p "$fixture/unpacked/build"
tar -xzf "$contract" -C "$fixture/unpacked"
echo '{}' > "$fixture/unpacked/build/unexpected.json"
tar -czf "$fixture/outside-package.tgz" -C "$fixture/unpacked" package build
fails_check outside-package "$fixture/outside-package.tgz" \
  "build/unexpected.json: outside the archive's package folder"
# A first header whose size is in tar's base-256 form, which the reader does
# not read: the check stops there rather than skip what follows.
node -e "
  const { gunzipSync, gzipSync } = require('node:zlib')
  const { readFileSync, writeFileSync } = require('node:fs')
  const archive = gunzipSync(readFileSync(process.argv[1]))
  archive.fill(0, 124, 136)
  archive[124] = 0x80
  writeFileSync(process.argv[2], gzipSync(archive))
" "$contract" "$fixture/unread-size.tgz"
fails_check unread-size "$fixture/unread-size.tgz" "the archive's header at byte 0 gives a size the check cannot read"
# Its manifest.
broken_contract not-mit "manifest.license = 'AGPL-3.0-only'" '' 'xrio-contract: its license is AGPL-3.0-only, not MIT'
broken_contract not-ours "manifest.name = 'xrio-elsewhere'" '' 'xrio-elsewhere: no package of the workspace has this name'
broken_contract unlisted-name "manifest.name = 'xrio-engine'" '' \
  'the package is named xrio-engine, which is not a name it may be published under: xrio-dev, xrio-contract, xrio-sdk'
# Checked against the folder it is packed from: given by the link pnpm makes to it in the SDK's node_modules, the
# contract passes, and packed under the SDK's name, it fails.
bash "$here/check-packed.sh" --packed-from "$root/packages/sdk/node_modules/xrio-contract" "$contract" \
  > "$fixture/linked.log" 2>&1 || {
  cat "$fixture/linked.log"
  fail 'the contract, checked against the link to its folder, fails the check'
}
echo 'ok: the contract, checked against the link to its folder, passes the check'
# The same, by paths relative to the repository's root, with CDPATH naming the folder they start in.
(cd "$root" && CDPATH=. bash infra/packages/check-packed.sh --packed-from packages/sdk/node_modules/xrio-contract \
  "$contract") > "$fixture/linked-cdpath.log" 2>&1 || {
  cat "$fixture/linked-cdpath.log"
  fail 'the contract, checked against the link to its folder by relative paths with CDPATH set, fails the check'
}
echo 'ok: the contract, checked against the link to its folder by relative paths with CDPATH set, passes the check'
misnamed="$(repacked "$contract" misnamed "manifest.name = 'xrio-sdk'")"
if bash "$here/check-packed.sh" --packed-from "$root/packages/contract" "$misnamed" > "$fixture/misnamed.log" 2>&1; then
  cat "$fixture/misnamed.log"
  fail 'the contract packed as xrio-sdk passes the check against its folder'
fi
expected='the package of packages/contract is named xrio-sdk, not xrio-contract'
says misnamed "$fixture/misnamed.log" "$expected" 'the check of the contract against its folder'
echo "ok: misnamed fails the check against its folder, which says: $expected"
broken_contract other-version "manifest.peerDependencies = { effect: 'file:../engine' }" '' \
  'xrio-contract: its peerDependencies give effect as "file:../engine", while the workspace installs'
broken_contract dependency-off-the-list "manifest.dependencies = { '@xrio-dev/engine': '0.0.0' }" '' \
  'xrio-contract: its dependencies give @xrio-dev/engine, which declares no license, or is not installed'
# Its imports.
broken_contract undeclared-import '' "echo 'import \"xrio-sdk\"' >> dist/index.js" \
  "xrio-contract's package.json does not declare \`xrio-sdk\`"
broken_contract development-import '' "echo 'import type { Ajv } from \"ajv\"' >> dist/index.d.ts" \
  "xrio-contract declares \`ajv\` only as a development dependency"
broken_contract outside-import '' "echo 'import \"../../engine/dist/index.js\"' >> dist/index.js" \
  "\`../../engine/dist/index.js\` names a file that is not xrio-contract's own"
broken_contract declaration-import-type '' "echo 'export type Parsed = import(\"yaml\").Document' >> dist/index.d.ts" \
  "xrio-contract's package.json does not declare \`yaml\`"
# Each loader the lint rules refuse.
broken_contract commonjs '' "echo 'const fs = require(\"node:fs\")' >> dist/index.js" \
  'Expected import instead of require'
broken_contract eval '' "echo 'eval(\"1\")' >> dist/index.js" 'eval can be harmful'
broken_contract implied-eval '' "echo 'setTimeout(\"globalThis.ran = true\", 1)' >> dist/index.js" 'Implied eval'
broken_contract function-property '' "echo 'globalThis.Function(\"\")' >> dist/index.js" \
  '[Error/eslint(no-restricted-properties)]'
broken_contract function-global '' "echo 'Function(\"\")' >> dist/index.js" \
  '[Error/eslint(no-restricted-globals)]'
broken_contract module-import '' "echo 'import { createRequire } from \"node:module\"' >> dist/index.js" \
  '[Error/eslint(no-restricted-imports)]'
# What stands under a comment that turns a rule of the boundary off, or
# every rule, however the comment is written: the rule reports it all the
# same, since the check lints a copy whose directives oxlint does not follow.
broken_contract rule-off '' \
  "echo '// oxlint-disable-next-line xrio/declared-imports' >> dist/index.js && echo 'import \"yaml\"' >> dist/index.js" \
  "xrio-contract's package.json does not declare \`yaml\`"
broken_contract rules-off '' "printf '/* eslint-disable */\\neval(\"1\")\\n' >> dist/index.js" 'eval can be harmful'
broken_contract rule-off-over-lines '' \
  "printf '/* oxlint-disable no-control-regex,\\n * no-eval */\\neval(\"1\")\\n' >> dist/index.js" \
  'eval can be harmful'
broken_contract rule-off-reason-unspaced '' \
  "printf '/* oxlint-disable no-eval-- explanation */\\neval(\"1\")\\n' >> dist/index.js" 'eval can be harmful'
broken_contract rule-off-carriage-return '' "printf '// oxlint-disable\\reval(\"1\")\\n' >> dist/index.js" \
  'eval can be harmful'
# Code oxlint does not lint, so that no rule reads it: it never reads a .git folder.
broken_contract unlinted '' "mkdir .git && echo 'import \"yaml\"' > .git/hidden.js" \
  '.git/hidden.js: code oxlint does not lint'

# What only a program of the packed files finds (program.sh), which installs
# and type-checks against the SDK and the contract as packed.
sdk="$(pack_package "$root/packages/sdk" "$fixture")" || fail 'the SDK does not pack'
bash "$here/check-packed.sh" --packed "$sdk" > "$fixture/log" 2>&1 || {
  cat "$fixture/log"
  fail 'the SDK, packed as it is, fails the check'
}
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
# `XrioClient` from `xrio-sdk/effect` compiles against the SDK as packed,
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
  "contract-elsewhere|sdk|manifest.dependencies['xrio-contract'] = '99.0.0'|the packed SDK depends on xrio-contract 99.0.0, not the packed contract's"
  "contract-missing|sdk|delete manifest.dependencies['xrio-contract']|the packed SDK depends on xrio-contract not at all"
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
