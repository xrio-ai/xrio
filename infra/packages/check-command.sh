#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Packs the xrio package as pack.sh says, its build bundling the command with
# everything it runs, and checks it as a user would install and run it:
# - its packed files are the package's own, those its build writes and those
#   it holds, each of a kind the list below allows, and none else: no test,
#   fixture, source, source map or file from outside the package;
# - its manifest declares no dependency of any kind and no install script,
#   and its command is the bundle's;
# - npm installs it, into a folder of its own, on each Node it is checked on:
#   Node at the floor its `engines` names, and the newest Node 26, each
#   downloaded by pnpm at an exact version, with engine checks;
# - command-check.mjs runs the installed command there, on that Node, with
#   the browser XRIO_BROWSER_PATH names.
# Exits 1 if any of it fails. With --packed, it checks the files and the
# manifest of the packed file named instead, as its test does to files it
# has broken. Nothing is published.
#
# usage: check-command.sh
#        check-command.sh --packed <packed file>
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root
# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=program.sh
source "$here/program.sh"

# Each file the package may hold, as a pattern of its path in the packed
# file; and those it must hold, the command and the two worker scripts it
# starts by path among them.
allowed=(
  'package/package\.json'
  'package/LICENSE'
  'package/NOTICE'
  'package/THIRD_PARTY_NOTICES\.txt'
  'package/dist/[A-Za-z0-9_-]+\.js'
  'package/personas/[a-z0-9-]+\.json'
  'package/cmaps/LICENSE'
  'package/cmaps/[A-Za-z0-9_-]+\.bcmap'
  'package/skill/SKILL\.md'
)
required=(
  package/package.json
  package/dist/main.js
  package/dist/Worker.js
  package/dist/MemoryWatch.js
  package/cmaps/LICENSE
  package/skill/SKILL.md
)
readonly allowed required

# Checks the files and the manifest of the packed file <archive>, saying each
# problem it finds; returns 1 if it found one.
check_packed() {
  local archive=$1 listing file pattern problems=0
  listing="$(tar -tzf "$archive")" || { echo "$archive cannot be read" >&2; return 1; }
  while IFS= read -r file; do
    # A folder's own entry, which pnpm's pack writes none of and tar does.
    [[ $file != */ ]] || continue
    for pattern in "${allowed[@]}"; do [[ $file =~ ^$pattern$ ]] && continue 2; done
    echo "the package holds a file it may not: $file" >&2
    problems=1
  done <<< "$listing"
  for file in "${required[@]}"; do
    grep -qxF "$file" <<< "$listing" || { echo "the package lacks $file" >&2; problems=1; }
  done
  grep -qE '^package/personas/.+\.json$' <<< "$listing" || { echo "the package holds no Persona" >&2; problems=1; }
  # shellcheck disable=SC2016 # the `${...}` are JavaScript's template literals, not the shell's.
  tar -xzOf "$archive" package/package.json | node -e '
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
  return "$problems"
}

if [[ ${1-} == --packed ]]; then
  check_packed "$2"
  exit
fi

browser="${XRIO_BROWSER_PATH:?check-command.sh runs the installed command with the browser XRIO_BROWSER_PATH names}"
out="$(mktemp -d)"
readonly browser out
trap 'rm -rf "$out"' EXIT
archive="$(pack_package "$root/apps/xrio" "$out")"
echo "== the packed files and the manifest"
check_packed "$archive"

floor="$(node_floor "$root/apps/xrio")"
runtimes=("node@runtime:$floor" "node@runtime:26.14.0")
readonly runtimes
npm_cli="$(npm root -g)/npm/bin/npm-cli.js"
[[ -f $npm_cli ]] || { echo "npm's own script is not at $npm_cli" >&2; exit 1; }
failed=0
for runtime in "${runtimes[@]}"; do
  echo "== $runtime"
  folder="$(mktemp -d "$out/install.XXXXXX")"
  echo '{ "name": "command-check", "private": true }' > "$folder/package.json"
  node="$(runtime_executable "$runtime")" || { echo "FAIL: $runtime, which pnpm could not fetch" >&2; failed=1; continue; }
  # npm run on that Node, so that engine checks read its version, and the command found by that Node first on PATH,
  # where its `#!/usr/bin/env node` looks.
  (cd "$folder" && "$node" "$npm_cli" install --engine-strict --no-audit --no-fund --ignore-scripts --loglevel=error \
    "$archive") || { echo "FAIL: npm on $runtime did not install the packed file" >&2; failed=1; continue; }
  PATH="$(dirname "$node"):$PATH" "$node" "$here/command-check.mjs" "$folder" "$browser" || failed=1
done
exit "$failed"
