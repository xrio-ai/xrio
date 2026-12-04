#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-command.sh's check of the packed xrio package's files and
# manifest: the package, built and packed as it is, passes, and each broken
# version of it below fails, saying what is wrong with it: a source map, a
# source file, a test or a fixture among its files, nested or not; the
# third-party notices, a worker script, one Persona or the whole library
# missing, or a file beside a Persona named like one; the location
# database's notice missing, or without DB-IP's credit or its license's link;
# a string of the code, in a template or in quotes, or a line of the skill
# file, that names a script or a folder of the repository, with Windows'
# separators in a raw template, a separator written twice, or a file at its
# top from its root, through a `..` too, though a comment that names one
# passes; code that does not parse; a dependency of any kind, a script run at
# install, a command that is the source's rather than the bundle's, or a name
# other than `xrio-dev`, the one it is published under. Each is the packed
# package with its manifest, or its files, changed. And the package as it is
# fails where it cannot be unpacked to be read. Then the package installs and
# runs, on Node at its floor, as `xrio-dev`, given by a relative path: its
# command is `xrio`, and `xrio --version` and `xrio browser path` pass, while
# the fetches fail, given a browser that is not there. And the whole check
# refuses to run without a browser to run the command with.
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
# shellcheck source=test-packed.sh
source "$here/test-packed.sh"
command="$(pack_package "$root/apps/xrio" "$fixture")" || fail 'the xrio package does not pack'
bash "$here/check-command.sh" --packed "$command" > "$fixture/log" 2>&1 || {
  cat "$fixture/log"
  fail 'the xrio package, packed as it is, fails the check'
}
echo "ok: the xrio package, packed as it is, passes the check"

# A comment that names a path of the repository is no message: the bundle keeps the comments that name each module's
# source, and the check reads strings alone.
commented="$(repacked "$command" commented '' "echo '// packages/engine/tools/fetch-location-database.sh' >> dist/main.js")"
bash "$here/check-command.sh" --packed "$commented" > "$fixture/commented.log" 2>&1 || {
  cat "$fixture/commented.log"
  fail 'the xrio package with a comment that names a path of the repository fails the check'
}
echo "ok: a comment that names a path of the repository passes the check"

# Code a case adds to the bundle, written here, apart from the cases' quoting: a raw template that prints a path
# written with Windows' separators; strings that name a file at the repository's top from its root, as `./` and
# `.//` write it and as a folder and `..` resolve to it; and a path with a separator written twice.
# shellcheck disable=SC2016 # the backticks are JavaScript's template, not the shell's.
printf '%s\n' 'console.log(String.raw`Run packages\engine\tools\fetch-location-database.sh`)' > "$fixture/windows-path.js"
printf '%s\n' 'console.log("Edit ./pnpm-workspace.yaml first.")' > "$fixture/rooted-path.js"
printf '%s\n' 'console.log("Edit .//pnpm-workspace.yaml first.")' > "$fixture/rooted-twice.js"
printf '%s\n' 'console.log("Edit packages/../pnpm-workspace.yaml first.")' > "$fixture/rooted-parent.js"
printf '%s\n' 'console.log("Run packages//engine/tools/fetch-location-database.sh")' > "$fixture/separator-twice.js"

# One Persona of the Engine's library, which the package must hold.
personas=("$root"/packages/engine/personas/*.json)
persona="${personas[0]##*/}"
# Each case: its name, the change to its manifest, what the check must say, and the change to its files, if any.
cases=(
  'source-map||the package holds a file it may not: package/dist/main.js.map|touch dist/main.js.map'
  'source||the package holds a file it may not: package/src/main.ts|mkdir src && touch src/main.ts'
  'test||the package holds a file it may not: package/dist/Cli.test.js|touch dist/Cli.test.js'
  'fixture||the package holds a file it may not: package/personas/fixtures/phone.json|mkdir personas/fixtures && touch personas/fixtures/phone.json'
  'flat-test||the package holds a file it may not: package/dist/test.js|touch dist/test.js'
  'flat-fixture||the package holds a file it may not: package/personas/test-phone.json|touch personas/test-phone.json'
  'notices-missing||the package lacks package/THIRD_PARTY_NOTICES.txt|rm THIRD_PARTY_NOTICES.txt'
  'worker-missing||the package lacks package/dist/Worker.js|rm dist/Worker.js'
  "persona-missing||the package lacks package/personas/$persona|rm personas/$persona"
  "persona-lookalike||the package holds a file it may not: package/personas/${persona%.json}-json|touch personas/${persona%.json}-json"
  "personas-missing||the package lacks package/personas/$persona|rm -r personas"
  'dependency|manifest.dependencies = { effect: "4.1.4" }|the package declares dependencies: effect|'
  'peer-dependency|manifest.peerDependencies = { effect: "4.1.4" }|the package declares peerDependencies: effect|'
  'optional-dependency|manifest.optionalDependencies = { "@napi-rs/canvas": "1.0.13" }|the package declares optionalDependencies: @napi-rs/canvas|'
  'install-script|manifest.scripts = { postinstall: "node dist/main.js" }|the package runs a script at install: postinstall|'
  'source-command|manifest.bin = { xrio: "./src/main.ts" }|the command is ./src/main.ts, not ./dist/main.js|'
  'unlisted-name|manifest.name = "xrio"|the package is named xrio, which is not a name it may be published under: xrio-dev, xrio-contract, xrio-sdk|'
  'another-package-name|manifest.name = "xrio-sdk"|the package of apps/xrio is named xrio-sdk, not xrio-dev|'
  'location-notice-missing||the package lacks package/LOCATION_DATABASE_NOTICE.txt|rm LOCATION_DATABASE_NOTICE.txt'
  'credit-missing||package/LOCATION_DATABASE_NOTICE.txt does not give: IP Geolocation by DB-IP (https://db-ip.com)|sed -i "/IP Geolocation by DB-IP/d" LOCATION_DATABASE_NOTICE.txt'
  'license-link-missing||package/LOCATION_DATABASE_NOTICE.txt does not give: https://creativecommons.org/licenses/by/4.0/|sed -i "/creativecommons/d" LOCATION_DATABASE_NOTICE.txt'
  "script-path||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|echo 'console.log(\`run packages/engine/tools/fetch-location-database.sh\`)' >> dist/main.js"
  "folder-path||package/dist/Worker.js: a string names the repository's browser/tools|echo 'console.log(\"see ./browser/tools/.\")' >> dist/Worker.js"
  "skill-path||package/skill/SKILL.md: a line names the repository's packages/engine/tools/fetch-location-database.sh|echo 'Run packages/engine/tools/fetch-location-database.sh first.' >> skill/SKILL.md"
  "windows-path||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|cat \"\$fixture/windows-path.js\" >> dist/main.js"
  "rooted-path||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-path.js\" >> dist/main.js"
  "rooted-twice||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-twice.js\" >> dist/main.js"
  "rooted-parent||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-parent.js\" >> dist/main.js"
  "separator-twice||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|cat \"\$fixture/separator-twice.js\" >> dist/main.js"
  'unparsable||package/dist/main.js cannot be read as JavaScript|echo "const = 1" >> dist/main.js'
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

# The package as it is, with a tar that lists and reads its files but fails to unpack it, as a full disk would: the
# check fails rather than pass with its code unread.
mkdir "$fixture/failing-tar"
printf '%s\n' '#!/usr/bin/env bash' \
  "if [[ \$1 == -xzf && \$3 == -C ]]; then echo 'tar: write error' >&2; exit 2; fi" \
  "exec '$(command -v tar)' \"\$@\"" > "$fixture/failing-tar/tar"
chmod +x "$fixture/failing-tar/tar"
if PATH="$fixture/failing-tar:$PATH" bash "$here/check-command.sh" --packed "$command" > "$fixture/unpack.log" 2>&1; then
  cat "$fixture/unpack.log"
  fail 'the xrio package passes the check when it cannot be unpacked to be read'
fi
expected='the package cannot be unpacked to read its code and its skill file'
says unpack "$fixture/unpack.log" "$expected" 'the check of the xrio package that cannot be unpacked'
echo "ok: a package that cannot be unpacked to be read fails the check, which says: $expected"

# Installed and run on Node at its floor, as `xrio-dev`, the name it is published under. The browser is a path no
# browser is at: `xrio browser path` only names it, and each fetch fails, which shows the check runs them. The packed
# file is given by a path relative to the folder the check starts in, which npm would read from the install's own
# folder unless the check made it full.
floor="$(node_floor "$root/apps/xrio")"
[[ $(packed_manifest "$command" '["name"]') == xrio-dev ]] || fail "the command's package is not packed as xrio-dev"
cp "$command" "$fixture/installed.tgz"
if (cd "$fixture" && XRIO_BROWSER_PATH="$fixture/no-browser" bash "$here/check-command.sh" --installed installed.tgz \
  "node@runtime:$floor") > "$fixture/installed.log" 2>&1; then
  cat "$fixture/installed.log"
  fail "the command's package passes the check with no browser"
fi
for expected in "== xrio-dev on node@runtime:$floor" "ok: xrio --version" "ok: xrio browser path" \
  "FAIL: xrio fetch of an article, in http mode"; do
  says installed "$fixture/installed.log" "$expected" "the command's package installed as xrio-dev"
done
echo "ok: the command's package installed as xrio-dev runs xrio --version and xrio browser path, and tries each fetch"

# Without a browser, the whole check stops before it packs anything.
if env -u XRIO_BROWSER_PATH bash "$here/check-command.sh" > "$fixture/no-browser.log" 2>&1; then
  fail 'check-command.sh passes with no browser'
fi
expected='check-command.sh runs the installed command with the browser XRIO_BROWSER_PATH names'
says no-browser "$fixture/no-browser.log" "$expected" 'check-command.sh with no browser'
echo "ok: check-command.sh with no browser fails, saying: $expected"
echo "check-command.sh: all cases passed"
