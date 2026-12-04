#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Packs the contract and the SDK as pack.sh says, installs the packed files
# into a program of their own as program.sh says, on Node at the SDK's floor
# with engine checks, checks the program's types against the packed files',
# and runs runtime-check.mjs there in each runtime the SDK is checked on:
# Node at the SDK's floor, the oldest release the range `engines` names in its
# package.json takes, and Bun and Deno.
# pnpm downloads each runtime at the exact version named below, a release at
# least a day old, as the workspace's dependencies are. Deno runs with the
# network to 127.0.0.1 alone, and reads and writes the program's folder
# alone; the environment and the system's information it may read whole.
# Exits 1 if the install, the types or any runtime fails. Runtimes given as
# arguments, as pnpm names them, are run in place of the three, as
# test-check-packed.sh runs one that pnpm cannot fetch.
#
# usage: check-runtimes.sh [<runtime>...]
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$(mktemp -d)"
readonly here root out
trap 'rm -rf "$out"' EXIT
# shellcheck source=pack.sh
source "$here/pack.sh"
# shellcheck source=program.sh
source "$here/program.sh"

floor="$(node_floor)"
runtimes=("node@runtime:$floor" "bun@runtime:1.4.5" "deno@runtime:2.9.6")
(($# == 0)) || runtimes=("$@")
readonly runtimes

contract="$(pack_package "$root/packages/contract" "$out")"
sdk="$(pack_package "$root/packages/sdk" "$out")"
make_program "$out/program" "$contract" "$sdk"
echo "== the program's types, against the packed files'"
typecheck_program "$out/program"

# The check's clients read a key file, which a client sends only where no proxy could carry it: so that a proxy in
# this shell's environment does not refuse them, 127.0.0.1 is named in both exemption lists for the runs alone, as
# each runtime's own download still goes through any proxy the environment names.
loopback_exempt() {
  NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1" no_proxy="${no_proxy:+$no_proxy,}127.0.0.1" "$@"
}

failed=0
for runtime in "${runtimes[@]}"; do
  arguments=(runtime-check.mjs)
  if [[ $runtime == deno@* ]]; then
    arguments=(run --allow-net=127.0.0.1 --allow-read=. --allow-write=. --allow-env --allow-sys runtime-check.mjs)
  fi
  echo "== $runtime"
  # in_runtime says why a runtime failed (program.sh).
  (cd "$out/program" && loopback_exempt in_runtime "$runtime" "${arguments[@]}") || failed=1
done
exit "$failed"
