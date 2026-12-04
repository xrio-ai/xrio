#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-command.sh's check of the packed xrio package's files and
# manifest: the package, built and packed as it is, passes, and each broken
# version of it below fails, saying what is wrong with it: a source map, a
# source file, a test or a fixture among its files; a worker script or the
# Persona library missing; a dependency of any kind, a script run at install,
# or a command that is the source's rather than the bundle's. Each is the
# packed package with its manifest, or its files, changed. And the whole
# check refuses to run without a browser to run the command with.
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
# shellcheck source=test-packed.sh
source "$here/test-packed.sh"
command="$(pack_package "$root/apps/xrio" "$fixture")" || fail 'the xrio package does not pack'
bash "$here/check-command.sh" --packed "$command" > "$fixture/log" 2>&1 || {
  cat "$fixture/log"
  fail 'the xrio package, packed as it is, fails the check'
}
echo "ok: the xrio package, packed as it is, passes the check"

# Each case: its name, the change to its manifest, what the check must say, and the change to its files, if any.
cases=(
  'source-map||the package holds a file it may not: package/dist/main.js.map|touch dist/main.js.map'
  'source||the package holds a file it may not: package/src/main.ts|mkdir src && touch src/main.ts'
  'test||the package holds a file it may not: package/dist/Cli.test.js|touch dist/Cli.test.js'
  'fixture||the package holds a file it may not: package/personas/fixtures/phone.json|mkdir personas/fixtures && touch personas/fixtures/phone.json'
  'worker-missing||the package lacks package/dist/Worker.js|rm dist/Worker.js'
  'personas-missing||the package holds no Persona|rm -r personas'
  'dependency|manifest.dependencies = { effect: "4.1.4" }|the package declares dependencies: effect|'
  'peer-dependency|manifest.peerDependencies = { effect: "4.1.4" }|the package declares peerDependencies: effect|'
  'optional-dependency|manifest.optionalDependencies = { "@napi-rs/canvas": "1.0.13" }|the package declares optionalDependencies: @napi-rs/canvas|'
  'install-script|manifest.scripts = { postinstall: "node dist/main.js" }|the package runs a script at install: postinstall|'
  'source-command|manifest.bin = { xrio: "./src/main.ts" }|the command is ./src/main.ts, not ./dist/main.js|'
)
for case in "${cases[@]}"; do
  IFS='|' read -r name edit expected change <<< "$case"
  broken="$(repacked "$command" "$name" "$edit" "$change")"
  if bash "$here/check-command.sh" --packed "$broken" > "$fixture/$name.log" 2>&1; then
    cat "$fixture/$name.log"
    fail "the xrio package packed broken ($name) passes the check"
  fi
  says "$name" "$fixture/$name.log" "$expected" "the check of the xrio package packed broken"
  echo "ok: $name fails the check, which says: $expected"
done

# Without a browser, the whole check stops before it packs anything.
if env -u XRIO_BROWSER_PATH bash "$here/check-command.sh" > "$fixture/no-browser.log" 2>&1; then
  fail 'check-command.sh passes with no browser'
fi
expected='check-command.sh runs the installed command with the browser XRIO_BROWSER_PATH names'
says no-browser "$fixture/no-browser.log" "$expected" 'check-command.sh with no browser'
echo "ok: check-command.sh with no browser fails, saying: $expected"
echo "check-command.sh: all cases passed"
