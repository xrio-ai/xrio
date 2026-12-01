# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-runtimes.sh and test-check-packed.sh: a program outside the
# workspace that installs the packed contract and SDK as a program outside
# this repository would, and the check of its types against theirs.
#
# make_program <dir> <packed contract> <packed SDK> writes, in a new <dir>:
# - a package.json that depends on both packed files, and on Effect, at the
#   version the packed SDK names as its peer, as an Effect program declares
#   it itself; it pins `@xrio/contract` to the packed file with an override,
#   so that nothing of the scope, which is not ours on the registry, comes
#   from it;
# - runtime-check.mjs, and a tsconfig.json with which TypeScript checks it
#   against the packed files' types, as a TypeScript program would be.
# It installs them with npm run on Node at the SDK's floor of Node, with
# engine checks, so that a package or a dependency that needs a later Node
# fails the install, and with nothing published less than a day ago, as
# the workspace installs nothing so new. It refuses a packed SDK that does
# not depend on the packed contract's own version, before the override can
# hide it. It returns 1 itself on each step that fails, as
# pack.sh's function does, so that a caller that runs it where `set -e` is
# off still sees the failure.
#
# typecheck_program <dir> runs TypeScript on the program, against the
# packed files' own types, as installed.
#
# in_runtime <runtime> <argument>... runs a program in a runtime that pnpm
# fetches, as make_program and check-runtimes.sh do, and says why it failed.
#
# usage: make_program <dir> <packed contract> <packed SDK>; typecheck_program <dir>;
#        in_runtime <runtime> <argument>...

# The workspace's root, and the versions its catalog names, read with its own YAML reader.
program_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
catalog_version() {
  node -e '
    const { parse } = require(require.resolve("yaml", { paths: [process.argv[1]] }))
    const catalog = parse(require("node:fs").readFileSync(process.argv[1] + "/pnpm-workspace.yaml", "utf8")).catalog
    console.log(catalog[process.argv[2]])
  ' "$program_root" "$1"
}

# The SDK's floor of Node, as `engines` in its package.json names it: `>=<major>.<minor>`, as <major>.<minor>.0.
node_floor() {
  local floor
  floor="$(node -e 'console.log(require(process.argv[1]).engines.node.replace(/^>=/, ""))' \
    "$program_root/packages/sdk/package.json")" || return 1
  [[ $floor =~ ^[0-9]+\.[0-9]+$ ]] || { echo "the SDK's floor of Node, $floor, is not >=<major>.<minor>" >&2; return 1; }
  echo "$floor.0"
}

# The value at <keys>, a JSON array of keys, of the manifest the packed file
# <packed> holds, as text, or nothing when it has none there.
#
# usage: packed_manifest <packed> <keys>
packed_manifest() {
  tar -xzOf "$1" package/package.json | node -e '
    let text = ""
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const value = JSON.parse(process.argv[1]).reduce((at, key) => at?.[key], JSON.parse(text))
      console.log(value ?? "")
    })
  ' "$2"
}

# Runs <argument>... in <runtime>, as pnpm names one, such as
# node@runtime:24.15.0, which pnpm fetches at that version. pnpm's own
# errors reach the log, as when it cannot fetch the runtime or the runtime
# is killed by a signal, which pnpm reports and exits 1 for; its progress
# lines do not. On a failure it says so with the status it ended with,
# which is the runtime's own when the runtime exits with one, so that a
# runtime that ended with no output of its own still says how.
#
# usage: in_runtime <runtime> <argument>...
in_runtime() {
  local runtime=$1
  shift
  pnpm --loglevel=error dlx "$runtime" "$@" || {
    echo "FAIL: $runtime, exit status $?" >&2
    return 1
  }
}

make_program() {
  local dir="$1" contract="$2" sdk="$3" effect typescript types floor npm_cli wanted version before
  mkdir "$dir" || return 1
  # The packed SDK must depend on the packed contract's own version, as a registry would serve it, before the
  # program's override pins the contract to the packed file: otherwise the override would hide a dependency that
  # is missing, or names another version, which a program outside the repository would not find.
  wanted="$(packed_manifest "$sdk" '["dependencies", "@xrio/contract"]')" || return 1
  version="$(packed_manifest "$contract" '["version"]')" || return 1
  [[ -n $wanted && $wanted == "$version" ]] || {
    echo "the packed SDK depends on @xrio/contract ${wanted:-not at all}, not the packed contract's $version" >&2
    return 1
  }
  effect="$(packed_manifest "$sdk" '["peerDependencies", "effect"]')" || return 1
  [[ -n $effect ]] || { echo "the packed SDK names no Effect as its peer" >&2; return 1; }
  typescript="$(catalog_version typescript)" || return 1
  types="$(catalog_version @types/node)" || return 1
  floor="$(node_floor)" || return 1
  # shellcheck disable=SC2016 # the `${...}` are JavaScript's template literals, not the shell's.
  node -e '
    const [file, contract, sdk, effect, typescript, types] = process.argv.slice(1)
    const manifest = {
      name: "runtime-check",
      private: true,
      type: "module",
      dependencies: { "@xrio/contract": `file:${contract}`, "@xrio/sdk": `file:${sdk}`, effect },
      devDependencies: { typescript, "@types/node": types },
      overrides: { "@xrio/contract": `file:${contract}` }
    }
    require("node:fs").writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n")
  ' "$dir/package.json" "$contract" "$sdk" "$effect" "$typescript" "$types" || return 1
  cp "$program_root/infra/packages/runtime-check.mjs" "$program_root/infra/packages/program-tsconfig.json" "$dir/" || return 1
  mv "$dir/program-tsconfig.json" "$dir/tsconfig.json" || return 1
  # npm as the runner has it, run on Node at the floor, so that engine checks read that Node's version.
  npm_cli="$(npm root -g)/npm/bin/npm-cli.js"
  [[ -f $npm_cli ]] || { echo "npm's own script is not at $npm_cli" >&2; return 1; }
  # Nothing published less than a day ago, as the workspace installs nothing so new (`minimumReleaseAge`): the
  # program has no lockfile, so a range among its dependencies' own would otherwise take the newest release.
  before="$(node -p 'new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()')" || return 1
  (cd "$dir" && in_runtime "node@runtime:$floor" "$npm_cli" install --engine-strict --no-audit --no-fund \
    --ignore-scripts --loglevel=error --before="$before") || {
    echo "npm on Node $floor did not install the packed files" >&2
    return 1
  }
}

typecheck_program() {
  (cd "$1" && ./node_modules/.bin/tsc --noEmit -p tsconfig.json)
}
