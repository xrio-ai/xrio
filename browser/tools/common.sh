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

# Every file under a directory with its checksum, to tell whether anything in
# the directory changed. The .DS_Store files that macOS adds are no change.
directory_checksums() {
  (cd "$1" && find . -type f ! -name .DS_Store -exec cksum {} + | LC_ALL=C sort)
}

# Where the checksums of the checkout's copy of browser/xrio are kept: inside
# the checkout's git directory, which neither git nor a sync cleans.
xrio_copy_record() {
  echo "$(git -C "$1" rev-parse --absolute-git-dir)/xrio-copy"
}

# Fails if the checkout's copy of browser/xrio was changed there. copy_xrio
# replaces the copy, and would otherwise throw such changes away.
require_unchanged_xrio_copy() {
  local src=$1 record current
  record=$(xrio_copy_record "$src")
  [[ -e $src/xrio || -L $src/xrio ]] || return 0
  [[ -d $src/xrio && ! -L $src/xrio ]] || die "$src/xrio is not a directory: remove it"
  current=$(directory_checksums "$src/xrio") || die "$src/xrio could not be read"
  [[ -f $record && $current == "$(<"$record")" ]] ||
    die "$src/xrio was changed in the checkout, or was not put there by these tools, or a copy of it was interrupted: move what you need to browser/xrio, then delete it"
}

# Copies our own C++ code, browser/xrio, into the checkout as src/xrio, where
# the patches expect it. The code is changed in browser/xrio and
# never in the checkout, whose copy is replaced.
copy_xrio() {
  local src=$1 git_dir exclude record status=0
  command -v rsync >/dev/null || die "rsync not found"
  [[ -d $browser_dir/xrio ]] || die "$browser_dir/xrio is missing"
  [[ -z $(find "$browser_dir/xrio" -type l) ]] ||
    die "browser/xrio holds a symbolic link, which is not copied: use a file instead"
  require_unchanged_xrio_copy "$src"

  # git must ignore the copy, for two reasons. A sync deletes every untracked
  # directory that git does not ignore, and `git add` in the checkout could
  # otherwise put our code inside a patch. So the entry comes before the copy.
  if ! git -C "$src" check-ignore -q xrio/; then
    git_dir=$(git -C "$src" rev-parse --absolute-git-dir)
    exclude=$git_dir/info/exclude
    mkdir -p "$git_dir/info"
    # Appended to a last line without a newline, the entry would become part
    # of that line.
    [[ ! -s $exclude || -z $(tail -c1 "$exclude") ]] || echo >>"$exclude"
    echo /xrio/ >>"$exclude"
    git -C "$src" check-ignore -q xrio/ || die "git in $src does not ignore xrio/, although $exclude names it"
  fi

  # Only files whose content differs are written, so that the next build
  # compiles again exactly what changed. File modes are carried too.
  rsync --recursive --checksum --perms --delete --exclude .DS_Store "$browser_dir/xrio/" "$src/xrio/" || status=$?
  # Recorded even when the copy failed partway: everything in the directory
  # was put there by these tools, so the next run may replace it.
  record=$(xrio_copy_record "$src")
  if [[ -d $src/xrio ]]; then
    directory_checksums "$src/xrio" >"$record.new" && mv "$record.new" "$record"
  fi
  (( status == 0 )) || die "rsync could not copy browser/xrio into $src (exit status $status)"
}

# The shared input identity used by build records and CI. A variant changes
# settings, but the release identity remains byte-for-byte compatible with CI.
browser_input_hash() (
  set -o pipefail
  local variant=${1:-release} patch file checksum checksums='' inventory series
  cd "$browser_dir" || exit
  local files=(chromium_version.txt args/common.gn "args/$variant.gn" unit_tests.txt fonts/sources.txt)
  # read cannot distinguish an I/O error from EOF. Finish reading the series
  # with a checked status before interpreting any of its entries.
  series=$(cat patches/series) || exit
  while IFS= read -r patch; do
    [[ $patch == "" || $patch == \#* ]] || files+=("patches/$patch")
  done <<<"$series"
  [[ -d xrio && ! -L xrio ]] || die "browser/xrio is missing or is not a real directory"
  # Separate commands keep the failure statuses that process substitution
  # hides. Read the inventory only after discovery and sorting succeed.
  inventory=$(mktemp) || exit
  trap 'rm -f "$inventory"' EXIT
  find xrio -type f -print0 >"$inventory" || exit
  LC_ALL=C sort -z -o "$inventory" "$inventory" || exit
  while IFS= read -r -d '' file; do files+=("$file"); done <"$inventory"
  # Publish an identity only once every listed input has been read.
  for file in "${files[@]}"; do
    checksum=$(sha256sum <"$file") || exit
    checksums+="${checksum%% *} $file"$'\n'
  done
  printf '%s' "$checksums" | sha256sum | cut -c1-16
)

# Identifies the listed native test binaries. build.sh writes this record only
# after every listed executable was requested and the inputs stayed unchanged.
browser_native_tests_record() {
  local src=$1 out=$2 variant=$3 binary
  local filter extra input_hash
  input_hash=$(browser_input_hash "$variant") || return
  echo "inputs $input_hash"
  echo "variant $variant"
  echo "source $(git -C "$src" rev-parse HEAD)"
  # shellcheck disable=SC2034
  while read -r binary filter extra || [[ -n ${binary:-} ]]; do
    [[ -z $binary || $binary == \#* ]] && continue
    echo "$binary"
  done <"$browser_dir/unit_tests.txt" | LC_ALL=C sort -u | while read -r binary; do
    [[ -x "$out/$binary" ]] || die "$out has no executable $binary"
    echo "$binary $(sha256sum <"$out/$binary" | cut -d' ' -f1)"
  done
}

# Identifies the completed browser executable. Only a build that requests chrome
# writes this record; a partial target build removes an earlier record instead of
# leaving a browser from different inputs.
chrome_build_record() {
  local src=$1 out=$2 variant=$3 input_hash
  input_hash=$(browser_input_hash "$variant") || return
  echo "inputs $input_hash"
  echo "variant $variant"
  echo "source $(git -C "$src" rev-parse HEAD)"
  echo "chrome $(sha256sum <"$out/chrome" | cut -d' ' -f1)"
}

# Identifies the completed generated codec fixture. Only build.sh writes this
# record, after the explicit target finishes with unchanged source inputs.
persona_validator_build_record() {
  local src=$1 out=$2 variant=$3 input_hash
  input_hash=$(browser_input_hash "$variant") || return
  echo "inputs $input_hash"
  echo "variant $variant"
  echo "source $(git -C "$src" rev-parse HEAD)"
  echo "unstripped_validator_sha256 $(sha256sum <"$out/xrio_persona_validator_fixture" | cut -d' ' -f1)"
}
