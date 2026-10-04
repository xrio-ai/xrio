# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# Shared by the scripts in this directory, which source it. Not run on its own.

# The browser/ directory of the repository, wherever it was copied to.
browser_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly browser_dir

die() {
  echo "error: $*" >&2
  exit 1
}

# The Chromium release Xrio Browser is built from, such as 154.0.8037.97.
pinned_version() {
  local version
  version=$(<"$browser_dir/chromium_version.txt")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "chromium_version.txt holds '$version', not a version"
  echo "$version"
}

# Checks that a directory is the `src` directory of a Chromium checkout made
# with gclient, and prints its absolute path.
chromium_src() {
  local src=${1:?the src directory of a Chromium checkout is missing}
  [[ -f $src/chrome/VERSION && -d $src/.git ]] || die "$src is not the src directory of a Chromium checkout"
  [[ -f $src/../.gclient ]] || die "$src has no .gclient file next to it; it was not made with gclient"
  (cd "$src" && pwd)
}

# Fails if the checkout has uncommitted changes, which a sync or an import
# would otherwise throw away, or an unfinished merge.
require_clean() {
  local src=$1
  [[ -z $(git -C "$src" status --porcelain --untracked-files=no) ]] ||
    die "$src has uncommitted changes; commit them (and run export.sh) or discard them first"
}

# The version a checkout's source says it is, from chrome/VERSION, which
# Chromium's release tooling writes for every release tag.
source_version() {
  awk -F= '/^(MAJOR|MINOR|BUILD|PATCH)=/ { part[$1] = $2 }
    END { print part["MAJOR"] "." part["MINOR"] "." part["BUILD"] "." part["PATCH"] }' "$1/chrome/VERSION"
}

# Fails while a `git am` that import.sh started is stopped at a conflict:
# exporting or importing then would drop the patches not yet applied.
require_no_am_in_progress() {
  local src=$1
  # Absolute, because git gives other paths relative to the checkout, not to
  # the directory this script runs in.
  [[ ! -d $(git -C "$src" rev-parse --absolute-git-dir)/rebase-apply ]] ||
    die "a patch import is stopped at a conflict in $src: finish it with git am --continue, or cancel it with git am --abort"
}

# Fails unless the checkout is on the xrio branch, based on the release tag.
require_xrio_branch() {
  local src=$1 version=$2
  [[ $(git -C "$src" branch --show-current) == xrio ]] ||
    die "$src is not on the xrio branch: run import.sh"
  git -C "$src" merge-base --is-ancestor "refs/tags/$version" xrio ||
    die "the xrio branch is not based on $version: run import.sh"
}
