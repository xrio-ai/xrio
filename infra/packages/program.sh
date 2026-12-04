# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-runtimes.sh, check-command.sh and test-check-packed.sh: a
# program outside the workspace that installs the packed contract and SDK as
# a program outside this repository would, and the check of its types against
# theirs; and the steps a check of a packed file shares.
#
# make_program <dir> <packed contract> <packed SDK> writes, in a new <dir>:
# - a package.json that depends on both packed files, and on Effect, at the
#   version the packed SDK names as its peer, as an Effect program declares
#   it itself; it pins `xrio-contract` to the packed file with an override,
#   so that the packed SDK's dependency on it resolves to the packed contract
#   and never to a package of that name and version on the registry;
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
# fetches, as check-runtimes.sh does, and says why it failed. It asks pnpm
# for the runtime three times at most, XRIO_RUNTIME_FETCH_PAUSE seconds
# apart, 30 unless set, and runs the program once.
#
# npm_install <node> <dir> <argument>... runs npm install in <dir> on the
# Node executable <node>, as make_program and check-command.sh install.
#
# usage: make_program <dir> <packed contract> <packed SDK>; typecheck_program <dir>;
#        in_runtime <runtime> <argument>...; npm_install <node> <dir> <argument>...

# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# The workspace's root, and the versions its catalog names, read with its own YAML reader.
program_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
catalog_version() {
  node -e '
    const { parse } = require(require.resolve("yaml", { paths: [process.argv[1]] }))
    const catalog = parse(require("node:fs").readFileSync(process.argv[1] + "/pnpm-workspace.yaml", "utf8")).catalog
    console.log(catalog[process.argv[2]])
  ' "$program_root" "$1"
}

# The floor of Node of the package in <package directory>, the SDK unless given: the oldest release the range
# `engines` in its package.json names takes, read as npm reads a range, as <major>.<minor>.<patch>.
#
# usage: node_floor [<package directory>]
node_floor() {
  # shellcheck disable=SC2016 # the `${...}` is JavaScript's template literal, not the shell's.
  node -e '
    const semver = require(require.resolve("semver", { paths: [process.argv[1]] }))
    const manifest = require(process.argv[2] + "/package.json")
    const range = manifest.engines?.node
    const floor = semver.validRange(range) === null ? null : semver.minVersion(range)
    if (floor === null) {
      console.error(`${manifest.name} names no Node range a release can satisfy: ${range}`)
      process.exit(1)
    }
    console.log(floor.version)
  ' "$program_root" "${1:-$program_root/packages/sdk}"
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

# How many times runtime_executable asks pnpm for a runtime, and the seconds
# between two asks.
readonly runtime_fetch_attempts=3
runtime_fetch_pause=${XRIO_RUNTIME_FETCH_PAUSE:-30}

# Prints the executable of <runtime>, as pnpm names one, such as
# node@runtime:24.22.1, which pnpm fetches at that version into its store,
# where the executable stays. It asks the runtime itself for its path, with
# `pnpm dlx`, and asks again when that fails or prints no executable, three
# times at most. pnpm resolves a runtime on every `dlx`, its cache of
# packages notwithstanding (`dlx`'s handler in pnpm 11.22.0's
# dist/pnpm.mjs resolves each spec, then finds the cache entry by what that
# resolved). Its resolvers, in the same file, make these requests: for Deno,
# the release from GitHub's API, then the checksum of every platform's
# build, which its resolution names, so a Linux runner asks for macOS's and
# Windows's too; for Bun, one file of checksums from GitHub's releases; for
# Node, one from nodejs.org, with its signature. pnpm retries a request on a
# network error or a status of 5xx, 408, 409, 420 or 429, two more times,
# 10 s then 60 s apart; any other failed answer fails the `dlx` at once. On
# 2026-12-01 GitHub's release host failed one checksum's request, the same
# URL answering 200 a minute later, and pnpm's message named no status. So
# the runtime is resolved once a call here, with a bounded wait, and run by
# its path.
# pnpm's own errors reach the log; its progress lines do not.
#
# usage: runtime_executable <runtime>
runtime_executable() {
  local runtime=$1 attempt printed print_path=(-e 'console.log(process.execPath)')
  [[ $runtime != deno@* ]] || print_path=(eval 'console.log(Deno.execPath())')
  for ((attempt = 1; attempt <= runtime_fetch_attempts; attempt++)); do
    if printed=$(pnpm --loglevel=error dlx "$runtime" "${print_path[@]}"); then
      [[ -f $printed && -x $printed ]] && echo "$printed" && return 0
      echo "pnpm printed \"$printed\" for $runtime, not an executable" >&2
    fi
    echo "pnpm could not fetch $runtime, or start it, on attempt $attempt of $runtime_fetch_attempts" >&2
    ((attempt == runtime_fetch_attempts)) || sleep "$runtime_fetch_pause"
  done
  return 1
}

# Runs <argument>... in <runtime>, by the executable runtime_executable
# prints, so that pnpm reaches the runtime's release host for it once, in
# that fetch. On a failure it says so with the status the runtime ended
# with, so that a runtime that ended with no output of its own still says
# how; a status past 128 is what a signal gives, and the line names that
# signal as a likely end.
#
# usage: in_runtime <runtime> <argument>...
in_runtime() {
  local runtime=$1 executable status
  shift
  executable=$(runtime_executable "$runtime") || {
    echo "FAIL: $runtime, which pnpm could not fetch" >&2
    return 1
  }
  "$executable" "$@" && return 0
  status=$?
  if ((status > 128)); then
    echo "FAIL: $runtime, exit status $status, as signal $((status - 128)) ending it gives" >&2
  else
    echo "FAIL: $runtime, exit status $status" >&2
  fi
  return 1
}

make_program() {
  local dir="$1" contract="$2" sdk="$3" effect typescript types floor node wanted version before
  mkdir "$dir" || return 1
  # The packed SDK must depend on the packed contract's own version, as a registry would serve it, before the
  # program's override pins the contract to the packed file: otherwise the override would hide a dependency that
  # is missing, or names another version, which a program outside the repository would not find.
  wanted="$(packed_manifest "$sdk" '["dependencies", "xrio-contract"]')" || return 1
  version="$(packed_manifest "$contract" '["version"]')" || return 1
  [[ -n $wanted && $wanted == "$version" ]] || {
    echo "the packed SDK depends on xrio-contract ${wanted:-not at all}, not the packed contract's $version" >&2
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
      dependencies: { "xrio-contract": `file:${contract}`, "xrio-sdk": `file:${sdk}`, effect },
      devDependencies: { typescript, "@types/node": types },
      overrides: { "xrio-contract": `file:${contract}` }
    }
    require("node:fs").writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n")
  ' "$dir/package.json" "$contract" "$sdk" "$effect" "$typescript" "$types" || return 1
  cp "$program_root/infra/packages/runtime-check.mjs" "$program_root/infra/packages/program-tsconfig.json" "$dir/" || return 1
  mv "$dir/program-tsconfig.json" "$dir/tsconfig.json" || return 1
  # Nothing published less than a day ago, as the workspace installs nothing so new (`minimumReleaseAge`): the
  # program has no lockfile, so a range among its dependencies' own would otherwise take the newest release.
  before="$(node -p 'new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()')" || return 1
  if ! node="$(runtime_executable "node@runtime:$floor")" || ! npm_install "$node" "$dir" --before="$before"; then
    echo "npm on Node $floor did not install the packed files" >&2
    return 1
  fi
}

# npm as the runner has it, run on <node> so that engine checks read that Node's version: an install with engine
# checks, no audit or funding message, and no install script, of <argument>....
npm_install() {
  local node=$1 dir=$2 npm_cli
  shift 2
  npm_cli="$(npm root -g)/npm/bin/npm-cli.js"
  [[ -f $npm_cli ]] || { echo "npm's own script is not at $npm_cli" >&2; return 1; }
  (cd "$dir" && "$node" "$npm_cli" install --engine-strict --no-audit --no-fund --ignore-scripts --loglevel=error "$@")
}

typecheck_program() {
  (cd "$1" && ./node_modules/.bin/tsc --noEmit -p tsconfig.json)
}
