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
# package's `--release-list <list>`. One that names a path in the package's
# dist/, which is removed before the build runs, is refused before anything
# is removed (`refuse_dist_paths`), so that a file the build is to read is
# never removed before it reads it.

#
# It is called in a command substitution, where bash runs it with `set -e`
# off, so each step that can fail returns 1 itself. The build arguments are
# passed on as "${@:3}", which bash 3.2, macOS's own, takes under `set -u`
# when there are none, where it would refuse an empty array's "${a[@]}".
pack_package() {
  local directory destination
  # So that `cd` takes a relative folder from the working directory, and prints
  # nothing of its own, whatever CDPATH the caller's shell set.
  unset CDPATH
  directory="$(cd "$1" && pwd)" || { echo "no package directory $1" >&2; return 1; }
  if [ $# -gt 2 ]; then refuse_dist_paths "$directory" "${@:3}" || return 1; fi
  rm -rf "${directory:?}/dist" || { echo "the old build of $1 cannot be removed" >&2; return 1; }
  pnpm --dir "$directory" --silent run build "${@:3}" > "$2/build.log" 2>&1 || { cat "$2/build.log" >&2; return 1; }
  # A folder of its own, so that the packed file is the only one there.
  destination="$(mktemp -d "$2/packed.XXXXXX")" || return 1
  pnpm --dir "$directory" pack --pack-destination "$destination" > /dev/null || { echo "$1 does not pack" >&2; return 1; }
  local packed=("$destination"/*.tgz)
  [[ -f ${packed[0]} ]] || { echo "$1 packed no file" >&2; return 1; }
  echo "${packed[0]}"
}

# refuse_dist_paths <package directory> <build argument>...: says which build
# argument names a path in <package directory>/dist and returns 1, or returns
# 0 when none does. Each argument is read whole, and after the `=` of a
# `--name=value`, from the package's folder, where its build runs, two ways:
# as written, with `.` and `..` read and no link followed, which is what the
# removal of dist/ takes, so that a link in dist/ counts; and with links
# followed as far as the path exists, so that a link elsewhere into dist/
# counts too. Node reads the paths, since it is there wherever pnpm is, and
# macOS's own `realpath` has no `-m` for a path that does not exist.
refuse_dist_paths() {
  # shellcheck disable=SC2016 # JavaScript, whose template literals bash must not expand
  node -e '
    const { realpathSync } = require("node:fs")
    const { basename, dirname, isAbsolute, relative, resolve, sep } = require("node:path")
    const [directory, ...given] = process.argv.slice(1)
    // Links followed as far as the path exists; the rest as written.
    const followed = (path) => {
      try {
        return realpathSync(path)
      } catch {
        const parent = dirname(path)
        return parent === path ? path : resolve(followed(parent), basename(path))
      }
    }
    const inside = (path, folder) => {
      const way = relative(folder, path)
      return way === "" || !(way === ".." || way.startsWith(`..${sep}`) || isAbsolute(way))
    }
    const dist = resolve(directory, "dist")
    for (const argument of given) {
      for (const value of [argument, argument.replace(/^--[^=]*=/, "")]) {
        const written = resolve(directory, value)
        if (inside(written, dist) || inside(followed(written), followed(dist))) {
          console.error(`the build argument ${argument} names a path in ${dist}, which is removed before the build runs`)
          process.exit(1)
        }
      }
    }
  ' "$@"
}
