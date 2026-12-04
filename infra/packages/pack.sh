# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-packed.sh, check-runtimes.sh, check-command.sh and their
# tests: pack_package builds a package from nothing, by its own build script,
# and packs it with pnpm, as a registry would receive it, with its published
# exports and command (`publishConfig`) and the versions its workspace and
# catalog ranges stand for, into a new folder under <out dir>, and prints the
# packed file's path. The build's output is shown only when it fails: the
# compiler's suggestions are no problem of the package's. Nothing is
# published.
#
# usage: pack_package <package directory> <out dir> [<build argument>...]
#
# Each build argument is passed to the package's build script, as the xrio
# package's `--release-list <list>`.

#
# It is called in a command substitution, where bash runs it with `set -e`
# off, so each step that can fail returns 1 itself.
pack_package() {
  local directory destination
  directory="$(cd "$1" && pwd)" || { echo "no package directory $1" >&2; return 1; }
  local built=("${@:3}")
  rm -rf "${directory:?}/dist" || { echo "the old build of $1 cannot be removed" >&2; return 1; }
  pnpm --dir "$directory" --silent run build "${built[@]}" > "$2/build.log" 2>&1 || { cat "$2/build.log" >&2; return 1; }
  # A folder of its own, so that the packed file is the only one there.
  destination="$(mktemp -d "$2/packed.XXXXXX")" || return 1
  pnpm --dir "$directory" pack --pack-destination "$destination" > /dev/null || { echo "$1 does not pack" >&2; return 1; }
  local packed=("$destination"/*.tgz)
  [[ -f ${packed[0]} ]] || { echo "$1 packed no file" >&2; return 1; }
  echo "${packed[0]}"
}
