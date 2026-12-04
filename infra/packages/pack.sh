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
# package's `--release-list <list>`. One that names a path inside the
# package's dist/, which is removed before the build runs, is refused before
# anything is removed: as a word, or after the `=` of a `--name=value`, read
# from the package's folder, where its build runs, with `..` and links
# resolved (`realpath -m`). So a file the build is to read is never removed
# before it reads it.

#
# It is called in a command substitution, where bash runs it with `set -e`
# off, so each step that can fail returns 1 itself.
pack_package() {
  local directory destination
  directory="$(cd "$1" && pwd)" || { echo "no package directory $1" >&2; return 1; }
  local built=("${@:3}") dist argument value resolved
  dist="$(realpath -m -- "$directory/dist")" || return 1
  for argument in "${built[@]}"; do
    for value in "$argument" "${argument#--*=}"; do
      resolved="$(cd "$directory" && realpath -m -- "$value")" || return 1
      if [[ $resolved == "$dist" || $resolved == "$dist"/* ]]; then
        echo "the build argument $argument names a path in $1/dist, which is removed before the build runs" >&2
        return 1
      fi
    done
  done
  rm -rf "${directory:?}/dist" || { echo "the old build of $1 cannot be removed" >&2; return 1; }
  pnpm --dir "$directory" --silent run build "${built[@]}" > "$2/build.log" 2>&1 || { cat "$2/build.log" >&2; return 1; }
  # A folder of its own, so that the packed file is the only one there.
  destination="$(mktemp -d "$2/packed.XXXXXX")" || return 1
  pnpm --dir "$directory" pack --pack-destination "$destination" > /dev/null || { echo "$1 does not pack" >&2; return 1; }
  local packed=("$destination"/*.tgz)
  [[ -f ${packed[0]} ]] || { echo "$1 packed no file" >&2; return 1; }
  echo "${packed[0]}"
}
