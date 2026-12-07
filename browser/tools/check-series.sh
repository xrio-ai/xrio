#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Says whether a checkout's xrio branches hold exactly the patches of this
# directory's series: src's from the release tag, and each patched
# dependency's from the revision the release pins it at. A build's records
# name the input hash, which covers the patch files, but the build compiles
# the checkout's commits, so a record means what it says only where the two
# are the same.
#
#   browser/tools/check-series.sh CHROMIUM_SRC
#
# It prints one line and exits with its status:
#
#   same                               0, the branches hold the series
#   version <checkout's> <pinned>      3, the source is another Chromium version
#   patches <repository>...            3, naming src or each dependency path
#                                         whose xrio branch differs from its
#                                         series, or that has none, and each
#                                         dependency off the revision the
#                                         release pins that no series patches
#
# and, for a difference, says on its error output what differs and what to do.
# Any other status means it could not read the checkout or the series, a
# series entry that holds no change included.
#
# A branch holds its series when it descends from its base and has the tree
# that applying each patch in order gives. Replay starts with direct
# application and falls back to a three-way merge, as import.sh's git am does.
# This compares every file's bytes and mode, including binary files.
# The patches are applied into an index and an object store of the check's
# own, which read the repository's objects and write none to it, with no
# personal or system git settings and whitespace taken as written.
#
# It reads the branches named xrio, not what is checked out, and leaves
# uncommitted changes to the checks that read them (require_patched_checkout
# in common.sh).
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: check-series.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
actual=$(source_version "$src")
if [[ $actual != "$version" ]]; then
  echo "version $actual $version"
  echo "the checkout's source is $actual, not the pinned $version: run sync.sh, then import.sh" >&2
  exit 3
fi
scratch=$(mktemp -d) || die "no folder for the check's index"
trap 'rm -rf "$scratch"' EXIT

# git, in a repository, with an index and an object store of this check's
# own: new objects go to the store, which reads the repository's own as an
# alternate, and no personal or system git setting applies.
scratch_git() {
  local directory=$1 objects
  shift
  objects=$(git -C "$directory" rev-parse --git-path objects) || return 1
  [[ $objects == /* ]] || objects=$directory/$objects
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_INDEX_FILE=$scratch/index \
    GIT_OBJECT_DIRECTORY=$scratch/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$objects \
    git -C "$directory" "$@"
}

# Git am tries direct application first. Check that path before writing so
# a scratch write failure is distinguishable from a patch that does not apply.
apply_series_entry() {
  local directory=$1 patch=$2 status=0
  scratch_git "$directory" apply --cached --check --whitespace=nowarn "$patch" 2>"$scratch/apply.err" || status=$?
  case $status in
    0)
      if scratch_git "$directory" apply --cached --whitespace=nowarn "$patch" 2>"$scratch/apply.err"; then
        return 0
      fi
      cat "$scratch/apply.err" >&2
      return 1
      ;;
    1)
      # A three-way check can itself write blobs. The applying command
      # returns 1 for a conflict and 128 for a scratch write failure.
      status=0
      scratch_git "$directory" apply --3way --cached --whitespace=nowarn "$patch" 2>"$scratch/apply.err" || status=$?
      case $status in
        0) return 0 ;;
        1) ;;
        *) cat "$scratch/apply.err" >&2; return 1 ;;
      esac
      ;;
    128)
      # Malformed hunks and index errors both return 128. Parse the patch
      # without consulting the index to tell those failures apart.
      if scratch_git "$directory" apply --numstat "$patch" >/dev/null 2>&1; then
        cat "$scratch/apply.err" >&2
        return 1
      fi
      ;;
    *) cat "$scratch/apply.err" >&2; return 1 ;;
  esac
  echo "$patch does not apply in $directory: $(head -n 1 "$scratch/apply.err")" >&2
  return 3
}

# The tree a repository's series gives on its base, printed. Returns 3, saying
# why, where a patch does not apply; 1 where the series or the base cannot be
# read, or an entry changes nothing, as no entry export.sh writes does.
series_tree() {
  local directory=$1 base=$2 patches=$3 list patch previous tree
  list=$(<"$patches/series") || return 1
  rm -rf "$scratch/index" "$scratch/objects" || return 1
  mkdir "$scratch/objects" || return 1
  scratch_git "$directory" read-tree "$base" || return 1
  previous=$(scratch_git "$directory" write-tree) || return 1
  while IFS= read -r patch; do
    [[ -z $patch || $patch == \#* ]] && continue
    [[ -f $patches/$patch && -r $patches/$patch ]] ||
      { echo "error: $patches/series names $patch, which cannot be read" >&2; return 1; }
    LC_ALL=C grep -q '^diff --git ' "$patches/$patch" ||
      { echo "error: $patches/$patch changes nothing: export the series again" >&2; return 1; }
    apply_series_entry "$directory" "$patches/$patch" || return
    tree=$(scratch_git "$directory" write-tree) || return 1
    [[ $tree != "$previous" ]] ||
      { echo "error: $patches/$patch changes nothing: export the series again" >&2; return 1; }
    previous=$tree
  done <<<"$list"
  echo "$previous"
}

# Whether a repository's xrio branch holds its series; says why not on the
# error output. Returns 0 for the same, 3 for a difference, other for a
# failure to read.
compare_repository() {
  local repository=$1 directory base patches expected held status=0
  directory=$(repository_dir "$src" "$repository") || return 1
  base=$(repository_base "$src" "$version" "$repository") || return 1
  base=$(git -C "$directory" rev-parse --verify "$base^{commit}") || return 1
  patches=$(repository_patches "$repository")
  # A dependency the series has only begun to patch may have no xrio branch
  # yet: it holds none of the patches.
  git -C "$directory" show-ref --verify --quiet refs/heads/xrio || status=$?
  case $status in
    0) ;;
    1) echo "$directory has no xrio branch: run import.sh" >&2; return 3 ;;
    *) return 1 ;;
  esac
  git -C "$directory" merge-base --is-ancestor "$base" refs/heads/xrio || status=$?
  case $status in
    0) ;;
    1) echo "the xrio branch of $directory is not based on the pinned revision: run import.sh" >&2; return 3 ;;
    *) return 1 ;;
  esac
  expected=$(series_tree "$directory" "$base" "$patches") || status=$?
  (( status == 0 )) || return "$status"
  held=$(git -C "$directory" rev-parse --verify --quiet 'refs/heads/xrio^{tree}') || return 1
  if [[ $held != "$expected" ]]; then
    echo "the xrio branch of $directory does not hold exactly the patches of $patches: run export.sh, or import.sh" >&2
    return 3
  fi
}

dependencies=$(patched_dependencies)
differing=()
repositories=(.)
while IFS= read -r path; do
  if [[ -n $path ]]; then repositories+=("$path"); fi
done <<<"$dependencies"
for repository in "${repositories[@]}"; do
  status=0
  compare_repository "$repository" || status=$?
  case $status in
    0) ;;
    3) differing+=("$(repository_name "$repository")") ;;
    *) die "the xrio branch of $(repository_name "$repository") cannot be compared with its series" ;;
  esac
done
# A dependency off its revision that no series patches puts changes in a
# build that no patch holds, which build.sh refuses and import.sh puts back.
moved=$(moved_dependencies "$src")
while IFS= read -r path; do
  if [[ -n $path ]] && ! grep -qxF "$path" <<<"$dependencies"; then
    differing+=("$path")
    echo "the dependency $path is not at the revision $version pins, and browser/patches has no patches for it: run export.sh, or import.sh" >&2
  fi
done <<<"$moved"
if (( ${#differing[@]} > 0 )); then
  echo "patches ${differing[*]}"
  exit 3
fi
echo same
