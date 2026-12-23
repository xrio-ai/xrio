#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Packs the xrio package as pack.sh says, its build bundling the command with
# everything it runs, and checks it as a user would install and run it:
# - its LICENSE and NOTICE at its root have text, its third-party notices
#   list at least one bundled package with its license's text, and its
#   character maps' LICENSE is the one pdf.js ships with them;
# - its packed files are each one the list below allows, and none else: the
#   manifest, README and notices; in dist/, the command and the five worker
#   scripts it starts by path, and chunks named with rolldown's hash; the
#   Persona library, file for file as the Engine holds it; the score that
#   decides whether `auto` may return a read early, byte for byte the
#   Engine's, which the bundled Engine reads with completeReadsInAuto on;
#   pdf.js's character
#   maps and their license, Adobe's, and none of pdf.js's other data, which
#   pdf.js reads only from a folder the Engine never names to it: not its
#   standard fonts, which only draw text, partly under the GPL, nor its ICC
#   profile or its wasm/ folder, which convert colors, decode images and run
#   a PDF's scripts, none of which reading a PDF's text needs; the skill
#   file; and the pin of the build of Xrio Browser it installs, which a build
#   given a release list writes. So a source, a source map, a test, a fixture
#   or another file from outside the package fails, unless it lies in one of
#   those places under one of those names: a stray file named as a chunk or
#   as a character map is what this list cannot tell from the build's own;
# - the location database's notice gives DB-IP's credit and its license's
#   link, which a release gives with the database;
# - no string of its code or line of its Markdown tells a user to rely on a
#   path of the repository, which an install does not have. The README can
#   link to files on GitHub (repository-paths.mjs);
# - no file of it holds what only the Widevine download names
#   (widevine-marks.sh): no package carries that download, whatever
#   widevineShips in apps/xrio/src/WidevineRelease.ts says, until the change
#   that turns it on changes this check too;
# - its manifest declares no dependency of any kind and no install script,
#   and its command is the bundle's;
# - its name is the one the package is published under, `xrio-ai`, as
#   names-check.mjs reads it from `Published.ts`'s list;
# - npm installs it, into a folder of its own, on each Node it is checked on:
#   Node at the floor its `engines` names, and the newest Node 26, 26.15.1,
#   published on 2026-12-17, each downloaded by pnpm at that exact version,
#   with engine checks;
# - command-check.mjs runs the installed command there, on that Node, by the
#   package name its manifest gives, with the browser XRIO_BROWSER_PATH names:
#   once as it runs with no startup snapshot, and once, in an install of its
#   own, from the startup snapshot its first command has built, but on
#   Windows, where the command builds none.
# Exits 1 if any of it fails. With --packed, it checks the files and the
# manifest of the packed file named instead; with --installed, it checks
# those and installs and runs it, on the runtimes given, as pnpm names them,
# or on the two above; as its test does to files it has broken or renamed.
# Nothing is published.
#
# usage: check-command.sh
#        check-command.sh --packed <packed file>
#        check-command.sh --installed <packed file> [<runtime>...]
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=program.sh
source "$here/program.sh"
# shellcheck source=license-files.sh
source "$here/license-files.sh"
# shellcheck source=widevine-marks.sh
source "$here/widevine-marks.sh"

# The files the package may hold, as patterns of their paths in the packed
# file; and those it must hold, each one also a file it may hold, by its path
# as written, not as a pattern: the manifest, README, third-party notices the
# build writes, the location database's notice, the command, the five worker
# scripts it starts by path, the bundle its startup snapshot is built from
# and the script that builds it, the score of complete reads, the character
# maps' license and the skill file, and each Persona of the Engine's library,
# added below.
allowed=(
  'package/package\.json'
  'package/LICENSE'
  'package/NOTICE'
  'package/dist/(main|Worker|MemoryWatch|EntryCallsWorker|WindowsDirectoryWorker|OutputWriter|SnapshotBuild)\.js'
  'package/dist/snapshot\.cjs'
  'package/dist/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.js'
  'package/cmaps/LICENSE'
  'package/cmaps/[A-Za-z0-9_-]+\.bcmap'
  'package/skill/SKILL\.md'
  'package/pinned-build\.json'
)
required=(
  package/package.json
  package/README.md
  package/THIRD_PARTY_NOTICES.txt
  package/LOCATION_DATABASE_NOTICE.txt
  package/dist/main.js
  package/dist/Worker.js
  package/dist/MemoryWatch.js
  package/dist/EntryCallsWorker.js
  package/dist/WindowsDirectoryWorker.js
  package/dist/OutputWriter.js
  package/dist/snapshot.cjs
  package/dist/SnapshotBuild.js
  package/score/complete-read.json
  package/cmaps/LICENSE
  package/skill/SKILL.md
)
for persona in "$root"/packages/engine/personas/*.json; do required+=("package/personas/${persona##*/}"); done
# What the location database's notice must hold, each as written: the credit
# DB-IP asks for, with its link, and the link of the license, CC BY 4.0.
credit=(
  'IP Geolocation by DB-IP (https://db-ip.com)'
  'https://creativecommons.org/licenses/by/4.0/'
)
readonly allowed required credit
# The license of pdf.js's character maps, as the content package's pdf.js ships it.
adobe_license="$(node -e '
  const { dirname, join } = require("node:path")
  console.log(join(dirname(require.resolve("pdfjs-dist/package.json", { paths: [process.argv[1]] })), "cmaps", "LICENSE"))
' "$root/packages/content")"
readonly adobe_license
# The score the build copies, which the package's must be byte for byte.
readonly engine_score="$root/packages/engine/score/complete-read.json"

# Checks the files, the manifest and the code's strings of the packed file
# <tarball>, saying each problem it finds; returns 1 if it found one.
check_packed() {
  local tarball=$1 listing file pattern line notice code problems=0
  listing="$(tar -tzf "$tarball")" || { echo "$tarball cannot be read" >&2; return 1; }
  while IFS= read -r file; do
    # A folder's own entry, which pnpm's pack writes none of and tar does.
    [[ $file != */ ]] || continue
    for pattern in "${allowed[@]}"; do [[ $file =~ ^$pattern$ ]] && continue 2; done
    for pattern in "${required[@]}"; do [[ $file == "$pattern" ]] && continue 2; done
    echo "the package holds a file it may not: $file" >&2
    problems=1
  done <<< "$listing"
  for file in "${required[@]}"; do
    grep -qxF "$file" <<< "$listing" || { echo "the package lacks $file" >&2; problems=1; }
  done
  check_license_files "$tarball" || problems=1
  if grep -qxF package/THIRD_PARTY_NOTICES.txt <<< "$listing"; then
    check_third_party_notices "$tarball" || problems=1
  fi
  # The character maps' license is Adobe's, whose whole notice a copy of the
  # maps must carry: the package's must be, byte for byte, the one pdf.js
  # ships beside the maps the build copies.
  if grep -qxF package/cmaps/LICENSE <<< "$listing" && ! cmp -s <(tar -xzOf "$tarball" package/cmaps/LICENSE) "$adobe_license"; then
    echo "the package's cmaps/LICENSE is not $adobe_license" >&2
    problems=1
  fi
  if grep -qxF package/score/complete-read.json <<< "$listing" &&
    ! cmp -s <(tar -xzOf "$tarball" package/score/complete-read.json) "$engine_score"; then
    echo "the package's score/complete-read.json is not $engine_score" >&2
    problems=1
  fi
  if grep -qxF package/LOCATION_DATABASE_NOTICE.txt <<< "$listing"; then
    notice="$(tar -xzOf "$tarball" package/LOCATION_DATABASE_NOTICE.txt)" || notice=""
    for line in "${credit[@]}"; do
      [[ $notice == *"$line"* ]] || {
        echo "package/LOCATION_DATABASE_NOTICE.txt does not give: $line" >&2
        problems=1
      }
    done
  fi
  # What the package tells a user: its code and Markdown, which the script reads of the files unpacked.
  code="$(mktemp -d)" || return 1
  if tar -xzf "$tarball" -C "$code"; then
    # The folder above package/, so that each file is named by its path in the packed file.
    node "$here/repository-paths.mjs" "$root" "$code" || problems=1
    check_no_widevine_download "$code/package" || problems=1
  else
    echo "the package cannot be unpacked to read its code and Markdown" >&2
    problems=1
  fi
  rm -rf "$code"
  # shellcheck disable=SC2016 # the `${...}` are JavaScript's template literals, not the shell's.
  tar -xzOf "$tarball" package/package.json | node -e '
    let text = ""
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const manifest = JSON.parse(text)
      const problems = [
        ...["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]
          .filter((field) => Object.keys(manifest[field] ?? {}).length > 0)
          .map((field) => `the package declares ${field}: ${Object.keys(manifest[field]).join(", ")}`),
        ...["preinstall", "install", "postinstall", "prepare"]
          .filter((script) => manifest.scripts?.[script] !== undefined)
          .map((script) => `the package runs a script at install: ${script}`),
        ...(manifest.bin?.xrio === "./dist/main.js" ? [] : [`the command is ${manifest.bin?.xrio}, not ./dist/main.js`])
      ]
      for (const problem of problems) console.error(problem)
      process.exit(problems.length === 0 ? 0 : 1)
    })
  ' || problems=1
  node "$here/names-check.mjs" "$tarball" apps/xrio || problems=1
  return "$problems"
}

# Installs the packed file <tarball> on each <runtime>, in a folder of its own
# under <folder> for each start command-check.mjs checks, and runs it there
# with the browser; returns 1 if any runtime failed, having tried each.
#
# usage: install_and_run <tarball> <folder> <runtime>...
install_and_run() {
  local tarball=$1 under=$2 name runtime folder node failed=0
  shift 2
  name="$(packed_manifest "$tarball" '["name"]')" || return 1
  local starts=(today snapshot) start
  # Windows has no execve, so the command never starts from a snapshot there.
  [[ $(uname -s) != MINGW* && $(uname -s) != MSYS* && $(uname -s) != CYGWIN* ]] || starts=(today)
  for runtime in "$@"; do
    for start in "${starts[@]}"; do
      echo "== $name on $runtime, $start"
      folder="$(mktemp -d "$under/install.XXXXXX")" || return 1
      echo '{ "name": "command-check", "private": true }' > "$folder/package.json"
      node="$(runtime_executable "$runtime")" || { echo "FAIL: $runtime, which pnpm could not fetch" >&2; failed=1; continue; }
      npm_install "$node" "$folder" "$tarball" || {
        echo "FAIL: npm on $runtime did not install the packed file" >&2
        failed=1
        continue
      }
      # On that Node, found first on PATH too, where the command's `#!/usr/bin/env node` looks.
      PATH="$(dirname "$node"):$PATH" "$node" "$here/command-check.mjs" "$folder" "$name" "$browser" "$start" || failed=1
    done
  done
  return "$failed"
}

if [[ ${1-} == --packed ]]; then
  check_packed "$2"
  exit
fi

browser="${XRIO_BROWSER_PATH:?check-command.sh runs the installed command with the browser XRIO_BROWSER_PATH names}"
out="$(mktemp -d)"
readonly browser out
trap 'rm -rf "$out"' EXIT
runtimes=("node@runtime:$(node_floor "$root/apps/xrio")" "node@runtime:26.15.1")
if [[ ${1-} == --installed ]]; then
  # By its full path, since npm reads it from the install's own folder.
  archive="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
  shift 2
  (($# == 0)) || runtimes=("$@")
else
  archive="$(pack_package "$root/apps/xrio" "$out")"
fi
readonly archive runtimes
echo "== the packed files and the manifest"
check_packed "$archive"
install_and_run "$archive" "$out" "${runtimes[@]}"
