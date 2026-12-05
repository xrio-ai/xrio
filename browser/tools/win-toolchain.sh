# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# Microsoft's toolchain for a Windows build cross-compiled on Linux, set up
# from the folder XRIO_WIN_TOOLCHAIN names. build.sh sources this file for a
# Windows build, after common.sh, whose die and browser_dir it uses. Not run
# on its own.
#
# The folder is laid out as depot_tools' get_toolchain_if_necessary.py lays
# out the folder DEPOT_TOOLS_WIN_TOOLCHAIN_ROOT names: the toolchain unpacked
# in vs_files.ciopfs/<hash>, its record beside it, and vs_files/, where ciopfs,
# a case-insensitive file system, mounts vs_files.ciopfs while a build uses
# it, since the Windows SDK names its headers in any case. Chromium's guide
# to cross-compiling for Windows, win_cross.md, has how to package a
# toolchain from Visual Studio.
#
# The toolchain is Microsoft's, and this project keeps it only where its user
# alone can read it, and never where a copy of the checkout, of this
# repository or of a staged build would take it along. Its download hook is
# never run: it would mount the toolchain inside the checkout's src, at
# third_party/depot_tools/win_toolchain/vs_files. Instead the build mounts
# the folder itself and writes the record Chromium's build reads,
# build/win_toolchain.json, with depot_tools' own script, which checks the
# toolchain's hash and downloads nothing here.

# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

# Where builds, CI's staging (~/xrio/ci) and the copies that builds and tests
# run from are kept on a machine that builds the browser: ~/xrio and each
# folder directly in it, each on its own, since any of them may be a link to,
# or a bind mount of, a folder elsewhere, which ~/xrio would not hold. Fails
# when ~/xrio cannot be listed, since a partial list would leave a folder
# unchecked.
#
# The check follows links and bind mounts to the checkout, the repository,
# `~/xrio` and each folder directly in it. A link or a bind mount deeper
# inside `~/xrio` is a stated limit, not a defect, unless something of the
# project's makes one.
win_toolchain_shared_dirs() {
  echo "$HOME/xrio"
  if [[ -d $HOME/xrio ]]; then
    find -L "$HOME/xrio" -mindepth 1 -maxdepth 1 -type d
  fi
}

# The real path of a directory, with every link resolved, or nothing when it
# does not exist.
real_dir() {
  (cd -P -- "$1" 2>/dev/null && pwd -P) || true
}

# A directory's identity, its device and inode, which a link to it and a bind
# mount of it share with it, as two paths to one directory need not share a
# prefix.
dir_identity() {
  stat -L -c '%d:%i' -- "$1" 2>/dev/null
}

# Whether the directory at one real path is the directory given, or lies
# inside it: whether any directory from it up to / has the given one's
# identity.
dir_within() {
  local path=$1 identity
  identity=$(dir_identity "$2") || return 1
  while true; do
    [[ $(dir_identity "$path") != "$identity" ]] || return 0
    [[ $path != / ]] || return 1
    path=${path%/*}
    path=${path:-/}
  done
}

# Fails unless the toolchain folder, by its real path, is apart from every
# folder given: neither inside one nor holding one, whatever links or bind
# mounts lead to either.
require_toolchain_apart() {
  local toolchain=$1 dir real
  shift
  for dir in "$@"; do
    real=$(real_dir "$dir")
    [[ -n $real ]] || continue
    if dir_within "$toolchain" "$real" || dir_within "$real" "$toolchain"; then
      die "the Windows toolchain at $toolchain must not be inside $real, or hold it: whatever copies or stages that folder would take Microsoft's files along"
    fi
  done
}

# Prints the toolchain folder's real path once it passes every check, for a
# build of the checkout at src.
win_toolchain_dir() {
  local src=$1 dir=${XRIO_WIN_TOOLCHAIN:-} real mode owner
  [[ -n $dir ]] || die "a Windows build needs XRIO_WIN_TOOLCHAIN, the folder that holds Microsoft's toolchain"
  [[ $dir == /* ]] || die "XRIO_WIN_TOOLCHAIN must be an absolute path, not $dir"
  real=$(real_dir "$dir")
  [[ -n $real ]] || die "XRIO_WIN_TOOLCHAIN names $dir, which is not a folder"
  # The checkout's folder holds src, its out/ folders and .gclient, and src
  # is checked on its own too, since it may be a bind mount of a folder
  # elsewhere, which its parent would not hold; the repository is what is
  # copied to be built and tested.
  local listing shared=()
  listing=$(win_toolchain_shared_dirs) || die "cannot list the folders in $HOME/xrio, from which the Windows toolchain must be apart"
  mapfile -t shared <<<"$listing"
  # shellcheck disable=SC2154 # common.sh, sourced before this file, sets browser_dir.
  require_toolchain_apart "$real" "$src" "$src/.." "$browser_dir/.." "${shared[@]}"
  read -r mode owner < <(stat -c '%a %u' -- "$real") || die "cannot read $real's mode"
  [[ $owner == "$(id -u)" ]] || die "the Windows toolchain at $real must belong to the user who builds"
  (( (8#$mode & 8#077) == 0 )) || die "the Windows toolchain at $real must be readable by its user alone (mode 700), not $mode"
  local name
  for name in vs_files vs_files.ciopfs; do
    [[ -d $real/$name && ! -L $real/$name ]] || die "$real/$name is not a folder: is the toolchain unpacked there?"
  done
  echo "$real"
}

# Mounts the toolchain and writes build/win_toolchain.json for the checkout at
# src. Sets win_toolchain_root and win_toolchain_mounted, which
# win_toolchain_release reads; call that on every exit, as build.sh's trap
# does.
win_toolchain_mounted=false
win_toolchain_json=
win_toolchain_root=
win_toolchain_lock=
win_toolchain_setup() {
  local src=$1 ciopfs hashes hash
  ciopfs=$src/build/ciopfs
  [[ -x $ciopfs && -x $src/build/toolchain/win/rc/linux64/rc ]] ||
    die "$src has none of Chromium's tools for a Windows build: add target_os = [\"win\"] to its .gclient and run sync.sh"
  win_toolchain_root=$(win_toolchain_dir "$src")
  # One user of the toolchain at a time: the tools that unpack a toolchain
  # into the folder take the same lock, and a second build would unmount it
  # under the first one when it ended.
  exec {win_toolchain_lock}>"$win_toolchain_root/lock"
  flock -n "$win_toolchain_lock" ||
    die "another Windows build, or an install of a toolchain, is using $win_toolchain_root: build again once it has ended"
  # Whoever holds the lock mounts, so a mount found now was left by a build
  # that was stopped before it could unmount.
  if mountpoint -q "$win_toolchain_root/vs_files"; then
    fusermount -u "$win_toolchain_root/vs_files" ||
      die "$win_toolchain_root/vs_files is still mounted by a build that ended, and is busy"
  fi
  # ciopfs is given names relative to the folder, so it resolves them once,
  # inside it, and keeps the lock's descriptor closed, so that the lock ends
  # with the build even if ciopfs outlives it. It holds a file open for each
  # file a compiler has open through it, which at 64 jobs passed the usual
  # soft limit of 1024, so this one process's limit is raised to the user's
  # hard limit.
  (cd "$win_toolchain_root" && ulimit -n "$(ulimit -Hn)" &&
    "$ciopfs" -o use_ino vs_files.ciopfs vs_files {win_toolchain_lock}>&-) ||
    die "ciopfs could not mount $win_toolchain_root/vs_files"
  win_toolchain_mounted=true
  hashes=$(find "$win_toolchain_root/vs_files" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | grep -E '^[0-9a-f]{10}$' || true)
  [[ -n $hashes && $hashes != *$'\n'* ]] ||
    die "$win_toolchain_root/vs_files must hold exactly one toolchain, not: ${hashes:-none}"
  hash=$hashes
  win_toolchain_json=$src/build/win_toolchain.json
  # --no-download: the script fails, rather than download, when the files on
  # disk do not have the hash they are named by.
  (cd "$win_toolchain_root" && python3 -I "$src/third_party/depot_tools/win_toolchain/get_toolchain_if_necessary.py" \
    --force --no-download --toolchain-dir . --output-json "$win_toolchain_json" "$hash") ||
    die "depot_tools' check of the Windows toolchain $hash failed"
  # Chromium's build runs the download hook again, which would mount inside
  # src, when the record names another Visual Studio version than it expects.
  (cd "$src/build" && python3 -I -c '
import sys
sys.path.insert(0, ".")
import vs_toolchain
sys.exit(1 if vs_toolchain.ShouldUpdateToolchain() else 0)
') || die "the Windows toolchain $hash is not the Visual Studio version $src/build/vs_toolchain.py expects"
  echo "Windows toolchain $hash from $win_toolchain_root"
}

# Removes the record and unmounts the toolchain, and fails if either is left.
# Safe to call when the setup did not finish, or did not start.
win_toolchain_release() {
  local status=0
  if [[ -n $win_toolchain_json ]]; then
    rm -f "$win_toolchain_json" || status=1
  fi
  if $win_toolchain_mounted; then
    if fusermount -u "$win_toolchain_root/vs_files"; then
      win_toolchain_mounted=false
    else
      echo "error: could not unmount $win_toolchain_root/vs_files; the next Windows build unmounts it" >&2
      status=1
    fi
  fi
  return "$status"
}
