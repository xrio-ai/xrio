#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-command.sh's check of the packed xrio package's files and
# manifest: the package, built with a release list and packed, passes and
# holds the pin of the list's first build; built and packed as it is, it
# holds no pin and passes; given a release list in dist/, which it removes
# before the build, as a file or a link, pack_package refuses it and leaves
# it there; and each broken version of it below fails, saying what is wrong
# with it: a source map, a source file, a test or a fixture among its files,
# nested or not; the third-party notices, a worker script, the character
# maps' license, the README, LICENSE or NOTICE, one Persona or the whole library
# missing, or a file beside a Persona named like one; the score of complete
# reads missing, cut short, or beside a file of its folder named like it;
# the NOTICE without its
# text, the third-party notices cut to their heading, or without each
# package's `License:` line, or with no text under each license or notice
# file's heading; the character maps' license without its text, or with
# Adobe's copyright lines alone; a folder of pdf.js's data that the package
# leaves out, its standard fonts, its ICC profile or its WebAssembly
# decoders; the location
# database's notice missing, or without DB-IP's credit or its license's link;
# a string of the code, the startup snapshot's bundle's among it, in a
# template or in quotes, or a line of Markdown, that names a script or
# a folder of the repository, with Windows'
# separators in a raw template, a separator written twice, or a file at its
# top from its root, through a `..` too, though a comment that names one
# passes; code that does not parse; code that names Google's component update
# server, or the SHA-256 of Widevine's key, as only the Widevine download
# does; a dependency of any kind, a script run at
# install, a command that is the source's rather than the bundle's, or a name
# other than `xrio-ai`, the one it is published under. Each is the packed
# package with its manifest, or its files, changed. And the package as it is
# fails where it cannot be unpacked to be read. Then the package installs and
# runs, on Node at its floor, as `xrio-ai`, given by a relative path: its
# command is `xrio`, and `xrio --version` and `xrio browser path` pass, while
# the fetches fail, given a browser that is not there; as it runs without a
# startup snapshot, and once its first command has built one; and the check
# of an install whose command is missing ends, failing, without waiting on
# it. And the whole check refuses to run without a browser to run the command
# with.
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
# The pin a build given a release list leaves in the package's folder, which the source's command would read too,
# and the list put among the build's outputs below, should the build not have removed it.
list="$root/apps/xrio/personas/releases.json"
in_dist="$root/apps/xrio/dist/releases.json"
readonly list in_dist
trap 'rm -rf "$fixture"; rm -f "$root/apps/xrio/pinned-build.json" "$list" "$in_dist"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# The check reads the repository's paths from Git's list of its files, which a copy without Git's data, as one a
# test run on another machine makes, does not have. Outside CI, such a copy skips this test, saying so; CI runs it in
# a checkout, where a Git that cannot list the files fails it.
top="$(git -C "$root" rev-parse --show-toplevel 2> /dev/null)" || top=""
if [[ $top != "$(cd "$root" && pwd -P)" && ${GITHUB_ACTIONS:-} != true ]]; then
  echo "skipped: $root is no Git checkout, whose list of files the check of the repository's paths reads; CI runs this test in one"
  exit 0
fi

# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=program.sh
source "$here/program.sh"
# shellcheck source=test-packed.sh
source "$here/test-packed.sh"
# Built with a release list, the package holds the pin of the list's first build, and passes the check. The list
# is one of the Persona library's version, which the build checks this release runs; the pin it must hold is the
# first build's version, and per platform its identifier and SHA-256, with its location database's. The list lies
# in personas/, among the outputs the build removes before it writes them again, so that the build must have read
# it before then.
mkdir -p "${list%/*}"
node -e "
  const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
  const [personas, list, pin] = process.argv.slice(1)
  const [version] = readdirSync(personas).filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(personas + '/' + name, 'utf8')).device.browserVersion)
  const download = { url: 'https://releases.example/a.tar.xz', sha256: 'a'.repeat(64), size: 10, executable: 'chrome',
    build: '0123456789abcdef', personaSchema: 1 }
  const database = { url: 'https://releases.example/d.mmdb.gz', sha256: 'c'.repeat(64), size: 20, buildEpoch: 1764547200 }
  const first = { version, security: true, downloads: { 'linux-x64': download }, locationDatabase: database }
  const earlier = { ...first, version: '1.0.0.0', downloads: { 'linux-x64': { ...download, sha256: 'b'.repeat(64) } } }
  writeFileSync(list, JSON.stringify({ issuedAt: Date.UTC(2026, 11, 4), builds: [first, earlier] }))
  writeFileSync(pin, JSON.stringify({ version, downloads: { 'linux-x64': { build: download.build, sha256: download.sha256 } },
    locationDatabase: { sha256: database.sha256, size: database.size, buildEpoch: database.buildEpoch } }))
" "$root/packages/engine/personas" "$list" "$fixture/expected-pin.json"
pinned="$(pack_package "$root/apps/xrio" "$fixture" --release-list "$list")" ||
  fail 'the xrio package does not pack with a release list'
bash "$here/check-command.sh" --packed "$pinned" > "$fixture/pinned.log" 2>&1 || {
  cat "$fixture/pinned.log"
  fail 'the xrio package, packed with a release list, fails the check'
}
tar -xzOf "$pinned" package/pinned-build.json > "$fixture/packed-pin.json" || fail 'the xrio package packed with a release list holds no pin'
node -e "
  const { deepStrictEqual } = require('node:assert')
  const { readFileSync } = require('node:fs')
  const [packed, expected] = process.argv.slice(1).map((file) => JSON.parse(readFileSync(file, 'utf8')))
  deepStrictEqual(packed, expected)
" "$fixture/packed-pin.json" "$fixture/expected-pin.json" || fail 'the packed pin is not the first build of the release list'
echo "ok: the xrio package, packed with a release list, holds the pin of its first build and passes the check"

# A list in dist/, which pack_package removes before the build runs, is refused before anything is removed: a file
# named by its full path, from the package's folder, or after the = of --release-list=, through a .. too; and a
# link in dist/ to a list outside it, which the removal takes though what it names stays.
for given in "file|--release-list|$in_dist" "file|--release-list|dist/releases.json" \
  "file|--release-list=../xrio/dist/releases.json|" "link|--release-list|dist/releases.json"; do
  IFS='|' read -r kind flag path <<< "$given"
  rm -f "$in_dist"
  mkdir -p "${in_dist%/*}"
  if [[ $kind == link ]]; then
    printf '{"issuedAt":0,"builds":[]}\n' > "$fixture/linked-releases.json"
    ln -s "$fixture/linked-releases.json" "$in_dist"
  else
    printf '{"issuedAt":0,"builds":[]}\n' > "$in_dist"
  fi
  arguments=("$flag")
  [[ -z $path ]] || arguments+=("$path")
  if pack_package "$root/apps/xrio" "$fixture" "${arguments[@]}" > "$fixture/in-dist.log" 2>&1; then
    cat "$fixture/in-dist.log"
    fail "pack_package packs with a release list in dist/ (${arguments[*]}, a $kind)"
  fi
  says in-dist "$fixture/in-dist.log" "names a path in" "pack_package given a release list in dist/"
  [[ -e $in_dist || -L $in_dist ]] ||
    fail "pack_package removed the release list in dist/ it was given (${arguments[*]}, a $kind)"
  echo "ok: pack_package refuses a release list in dist/ given as ${arguments[*]}, a $kind, and removes nothing"
done
rm -f "$in_dist"

# Built with none, as below, it removes that pin and holds none.
command="$(pack_package "$root/apps/xrio" "$fixture")" || fail 'the xrio package does not pack'
# The whole listing first, so that no reader stops early and leaves tar writing to a closed pipe.
listing="$(tar -tzf "$command")" || fail 'the xrio package, packed with no release list, cannot be read'
[[ $'\n'$listing$'\n' != *$'\n'package/pinned-build.json$'\n'* ]] ||
  fail 'the xrio package, packed with no release list, holds a pin'
echo "ok: the xrio package, packed with no release list, holds no pin"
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
  'readme-missing||the package lacks package/README.md|rm README.md'
  'notices-missing||the package lacks package/THIRD_PARTY_NOTICES.txt|rm THIRD_PARTY_NOTICES.txt'
  "notices-heading||THIRD_PARTY_NOTICES.txt lists no bundled package with its license's text|awk '/^=+\$/ { exit } { print }' THIRD_PARTY_NOTICES.txt > cut && mv cut THIRD_PARTY_NOTICES.txt"
  "notices-no-license-line||THIRD_PARTY_NOTICES.txt lists no bundled package with its license's text|sed -i '/^License: /d' THIRD_PARTY_NOTICES.txt"
  "notices-no-text||THIRD_PARTY_NOTICES.txt lists no bundled package with its license's text|awk '/^---- .+ ----\$/ { skip = 1; print; next } /^=+\$/ { skip = 0 } !skip' THIRD_PARTY_NOTICES.txt > cut && mv cut THIRD_PARTY_NOTICES.txt"
  'worker-missing||the package lacks package/dist/Worker.js|rm dist/Worker.js'
  'entry-calls-worker-missing||the package lacks package/dist/EntryCallsWorker.js|rm dist/EntryCallsWorker.js'
  'directory-calls-worker-missing||the package lacks package/dist/WindowsDirectoryWorker.js|rm dist/WindowsDirectoryWorker.js'
  'output-writer-missing||the package lacks package/dist/OutputWriter.js|rm dist/OutputWriter.js'
  'cmaps-license-missing||the package lacks package/cmaps/LICENSE|rm cmaps/LICENSE'
  "cmaps-license-empty||the package's cmaps/LICENSE is not|: > cmaps/LICENSE"
  "cmaps-license-copyright-only||the package's cmaps/LICENSE is not|grep -m 3 Copyright cmaps/LICENSE > copyright && mv copyright cmaps/LICENSE"
  'license-missing||holds no LICENSE at its root|rm LICENSE'
  'notice-missing||holds no NOTICE at its root|rm NOTICE'
  'notice-empty||holds a NOTICE without text|: > NOTICE'
  'standard-fonts||the package holds a file it may not: package/standard_fonts/LiberationSans-Regular.ttf|mkdir standard_fonts && touch standard_fonts/LiberationSans-Regular.ttf'
  'icc-profile||the package holds a file it may not: package/iccs/CGATS001Compat-v2-micro.icc|mkdir iccs && touch iccs/CGATS001Compat-v2-micro.icc'
  'wasm-decoder||the package holds a file it may not: package/wasm/openjpeg.wasm|mkdir wasm && touch wasm/openjpeg.wasm'
  "persona-missing||the package lacks package/personas/$persona|rm personas/$persona"
  "persona-lookalike||the package holds a file it may not: package/personas/${persona%.json}-json|touch personas/${persona%.json}-json"
  "personas-missing||the package lacks package/personas/$persona|rm -r personas"
  'score-missing||the package lacks package/score/complete-read.json|rm score/complete-read.json'
  "score-cut||the package's score/complete-read.json is not|head -c 100 score/complete-read.json > cut && mv cut score/complete-read.json"
  'score-lookalike||the package holds a file it may not: package/score/complete-read.test.json|touch score/complete-read.test.json'
  'dependency|manifest.dependencies = { effect: "4.1.4" }|the package declares dependencies: effect|'
  'peer-dependency|manifest.peerDependencies = { effect: "4.1.4" }|the package declares peerDependencies: effect|'
  'optional-dependency|manifest.optionalDependencies = { "@napi-rs/canvas": "1.0.13" }|the package declares optionalDependencies: @napi-rs/canvas|'
  'install-script|manifest.scripts = { postinstall: "node dist/main.js" }|the package runs a script at install: postinstall|'
  'source-command|manifest.bin = { xrio: "./src/main.ts" }|the command is ./src/main.ts, not ./dist/main.js|'
  'unlisted-name|manifest.name = "xrio"|the package is named xrio, which is not a name it may be published under: xrio-ai, xrio-contract, xrio-sdk|'
  'another-package-name|manifest.name = "xrio-sdk"|the package of apps/xrio is named xrio-sdk, not xrio-ai|'
  'location-notice-missing||the package lacks package/LOCATION_DATABASE_NOTICE.txt|rm LOCATION_DATABASE_NOTICE.txt'
  'credit-missing||package/LOCATION_DATABASE_NOTICE.txt does not give: IP Geolocation by DB-IP (https://db-ip.com)|sed -i "/IP Geolocation by DB-IP/d" LOCATION_DATABASE_NOTICE.txt'
  'license-link-missing||package/LOCATION_DATABASE_NOTICE.txt does not give: https://creativecommons.org/licenses/by/4.0/|sed -i "/creativecommons/d" LOCATION_DATABASE_NOTICE.txt'
  "script-path||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|echo 'console.log(\`run packages/engine/tools/fetch-location-database.sh\`)' >> dist/main.js"
  "folder-path||package/dist/Worker.js: a string names the repository's browser/tools|echo 'console.log(\"see ./browser/tools/.\")' >> dist/Worker.js"
  "snapshot-path||package/dist/snapshot.cjs: a string names the repository's packages/engine/tools/fetch-location-database.sh|printf '\\nconsole.log(\`run packages/engine/tools/fetch-location-database.sh\`)\\n' >> dist/snapshot.cjs"
  "readme-path||package/README.md: a line names the repository's packages/engine/tools/fetch-location-database.sh|echo '[Link](https://github.com/xrio-ai/xrio/blob/main/apps/xrio/LICENSE) Run packages/engine/tools/fetch-location-database.sh' >> README.md"
  "skill-path||package/skill/SKILL.md: a line names the repository's packages/engine/tools/fetch-location-database.sh|echo 'Run packages/engine/tools/fetch-location-database.sh first.' >> skill/SKILL.md"
  "windows-path||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|cat \"\$fixture/windows-path.js\" >> dist/main.js"
  "rooted-path||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-path.js\" >> dist/main.js"
  "rooted-twice||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-twice.js\" >> dist/main.js"
  "rooted-parent||package/dist/main.js: a string names the repository's pnpm-workspace.yaml|cat \"\$fixture/rooted-parent.js\" >> dist/main.js"
  "separator-twice||package/dist/main.js: a string names the repository's packages/engine/tools/fetch-location-database.sh|cat \"\$fixture/separator-twice.js\" >> dist/main.js"
  'unparsable||package/dist/main.js cannot be read as JavaScript|echo "const = 1" >> dist/main.js'
  "widevine-server||the package holds the Widevine download, which names update.googleapis.com/service/update2: package/dist/main.js|echo 'fetch(\"https://update.googleapis.com/service/update2/json\")' >> dist/main.js"
  "widevine-key||the package holds the Widevine download, which names e8cecf4206d093496dd989e14104864a8fbd8612b9589bfb4fbb1ba9d38537ef: package/dist/Worker.js|echo 'console.log(\"e8cecf4206d093496dd989e14104864a8fbd8612b9589bfb4fbb1ba9d38537ef\")' >> dist/Worker.js"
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
expected='the package cannot be unpacked to read its code and Markdown'
says unpack "$fixture/unpack.log" "$expected" 'the check of the xrio package that cannot be unpacked'
echo "ok: a package that cannot be unpacked to be read fails the check, which says: $expected"

# Installed and run on Node at its floor, as `xrio-ai`, the name it is published under. The browser is a path no
# browser is at: `xrio browser path` only names it, and each fetch fails, which shows the check runs them. The packed
# file is given by a path relative to the folder the check starts in, which npm would read from the install's own
# folder unless the check made it full.
floor="$(node_floor "$root/apps/xrio")"
[[ $(packed_manifest "$command" '["name"]') == xrio-ai ]] || fail "the command's package is not packed as xrio-ai"
cp "$command" "$fixture/installed.tgz"
if (cd "$fixture" && XRIO_BROWSER_PATH="$fixture/no-browser" bash "$here/check-command.sh" --installed installed.tgz \
  "node@runtime:$floor") > "$fixture/installed.log" 2>&1; then
  cat "$fixture/installed.log"
  fail "the command's package passes the check with no browser"
fi
for expected in "== xrio-ai on node@runtime:$floor, today" "ok: xrio --version" "ok: xrio browser path" \
  "FAIL: xrio fetch of an article, in http mode" "== xrio-ai on node@runtime:$floor, snapshot" \
  "ok: the startup snapshot was built"; do
  says installed "$fixture/installed.log" "$expected" "the command's package installed as xrio-ai"
done
echo "ok: the command's package installed as xrio-ai runs xrio --version and xrio browser path, and tries each fetch, with and without a startup snapshot"

# An install whose command is missing, so that no command can start: the check ends, failing, rather than wait on a
# command that never ran, within its bound.
mkdir -p "$fixture/no-command/node_modules/xrio-ai"
echo '{ "name": "xrio-ai", "version": "0.0.0" }' > "$fixture/no-command/node_modules/xrio-ai/package.json"
status=0
timeout 300 node "$here/command-check.mjs" "$fixture/no-command" xrio-ai "$fixture/no-browser" today \
  > "$fixture/no-command.log" 2>&1 || status=$?
if ((status == 0 || status == 124)); then
  cat "$fixture/no-command.log"
  fail "the check of an install with no command ended with $status, not failing within its bound"
fi
says no-command "$fixture/no-command.log" 'FAIL: xrio --version' 'the check of an install with no command'
echo "ok: the check of an install with no command ends, failing, with $status"

# Without a browser, the whole check stops before it packs anything.
if env -u XRIO_BROWSER_PATH bash "$here/check-command.sh" > "$fixture/no-browser.log" 2>&1; then
  fail 'check-command.sh passes with no browser'
fi
expected='check-command.sh runs the installed command with the browser XRIO_BROWSER_PATH names'
says no-browser "$fixture/no-browser.log" "$expected" 'check-command.sh with no browser'
echo "ok: check-command.sh with no browser fails, saying: $expected"
echo "check-command.sh: all cases passed"
