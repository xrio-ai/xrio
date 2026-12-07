# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# Shared by the scripts in this directory, which source it. Not run on its own.

# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# The browser/ directory of the repository, wherever it was copied to.
browser_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly browser_dir

die() {
  echo "error: $*" >&2
  exit 1
}

# The Chromium release Xrio Browser is built from, such as 156.0.8078.80.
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

# Fails if a repository has uncommitted changes, which a sync or an import
# would otherwise throw away and a build would compile though no patch holds
# them, or an unfinished merge. Every repository below it counts too: a
# change inside one, or a HEAD that is not the revision its repository
# records. The patched dependencies named after src are left out, with what
# they hold, since their HEAD is their own xrio branch: their own checks
# cover them.
require_clean() {
  local src=$1 unrecorded path
  require_clean_status "$@"
  unrecorded=$(unrecorded_repositories "$@") || die "the repositories in $src cannot be listed"
  while IFS= read -r path; do
    if [[ -n $path ]]; then require_clean_status "$src/$path"; fi
  done <<<"$unrecorded"
}

# The part of require_clean that one git status reads: the repository, and
# the dependencies that gitlinks lead to from it.
require_clean_status() {
  local src=$1 status line path allowed
  shift
  # gclient sets diff.ignoreSubmodules to dirty in every repository of a
  # checkout, which hides a dependency's uncommitted changes. The option shows
  # them for src's own dependencies; the setting reaches the status git reads
  # inside each of them, for the dependencies nested in it. Both leave out
  # untracked files there, as in src: --untracked-files=no alone does not in
  # every version of git.
  status=$(git -c diff.ignoreSubmodules=untracked -C "$src" status --porcelain=v2 --untracked-files=no --ignore-submodules=untracked) ||
    die "git cannot read the status of $src"
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    # An ordinary entry: "1 XY SUB MODES... HASHES PATH". A dependency that
    # changed only inside its own repository is ".M" with SUB "SC.." when it
    # moved to other commits, "S.M." when it has uncommitted changes, and
    # "SCM." for both.
    if [[ $line == "1 .M S"* ]]; then
      path=$(status_path "$line")
      for allowed in "$@"; do
        [[ $path != "$allowed" ]] || continue 2
      done
      [[ $line != "1 .M S"?"M"* ]] ||
        die "the dependency $path of $src, or one nested in it, has uncommitted changes; commit them (and run export.sh) or discard them first"
      die "the dependency $path of $src is not at the revision $src records for it: import.sh resets one on its xrio branch, sync.sh any other"
    fi
    die "$src has uncommitted changes; commit them (and run export.sh) or discard them first"
  done <<<"$status"
}

# The repositories below a repository that no gitlink leads to, one path
# relative to it per line. gclient checks some of a dependency's own
# dependencies out into a directory that the dependency's .gitignore leaves
# out, where git status never looks. The paths given after the repository are
# left out with what they hold, and so is out/, where Chromium's builds write
# many files and no repository.
unrecorded_repositories() (
  set -o pipefail
  local top=$1 skipped=(-path ./out) path found ancestor parent current='' children=() child
  shift
  for path in "$@"; do skipped+=(-o -path "./$path"); done
  cd "$top" || exit
  found=$(find . \( "${skipped[@]}" \) -prune -o -name .git -print -prune) || exit
  # Each repository below top after the nearest one around it, "." for top,
  # so that sorting puts the repositories each one holds together.
  while IFS= read -r path; do
    path=${path#./}
    path=${path%/.git}
    [[ $path != .git ]] || continue
    parent=.
    ancestor=$path
    while [[ $ancestor == */* ]]; do
      ancestor=${ancestor%/*}
      if [[ -e $ancestor/.git ]]; then parent=$ancestor; break; fi
    done
    printf '%s\t%s\n' "$parent" "${path#"$parent"/}"
  done <<<"$found" | LC_ALL=C sort | {
    while IFS=$'\t' read -r parent child; do
      if [[ $parent != "$current" ]]; then
        unrecorded_among "$current" ${children[@]+"${children[@]}"} || exit
        current=$parent
        children=()
      fi
      children+=("$child")
    done
    unrecorded_among "$current" ${children[@]+"${children[@]}"}
  }
)

# Those of the paths given after a repository at which it records no gitlink,
# relative to the top of unrecorded_repositories. One ls-files reads all of
# them, so that a large index, such as src's, is read once.
unrecorded_among() {
  local repository=$1 gitlinks path
  shift
  (($# > 0)) || return 0
  gitlinks=$(git --literal-pathspecs -C "$repository" ls-files --stage -- "$@" |
    awk -F '\t' '$1 ~ /^160000 / { print $2 }') || return
  for path in "$@"; do
    if [[ $'\n'$gitlinks$'\n' != *$'\n'"$path"$'\n'* ]]; then
      if [[ $repository == . ]]; then echo "$path"; else echo "$repository/$path"; fi
    fi
  done
}

# The path of an ordinary entry of `git status --porcelain=v2`: "1 XY SUB
# MODES... HASHES PATH", eight fields before it.
status_path() {
  echo "${1#* * * * * * * * }"
}

# The version a checkout's source says it is, from chrome/VERSION, which
# Chromium's release tooling writes for every release tag.
source_version() {
  awk -F= '/^(MAJOR|MINOR|BUILD|PATCH)=/ { part[$1] = $2 }
    END { print part["MAJOR"] "." part["MINOR"] "." part["BUILD"] "." part["PATCH"] }' "$1/chrome/VERSION"
}

# Fails while a `git am` is stopped at a conflict in a repository, src or one
# of its dependencies, given with its src: exporting or importing then would
# drop the patches not yet applied. Only an import that import.sh started
# goes on with import.sh --continue.
require_no_am_in_progress() {
  local directory=$1 src=${2:-$1} finish=' there' cancel=''
  if [[ -e $(import_marker "$src") ]]; then
    finish=' there, then import.sh --continue'
    cancel=', then start the import again with import.sh'
  fi
  # Absolute, because git gives other paths relative to the checkout, not to
  # the directory this script runs in.
  [[ ! -d $(git -C "$directory" rev-parse --absolute-git-dir)/rebase-apply ]] ||
    die "a patch import is stopped at a conflict in $directory: finish it with git am --continue$finish, or cancel it with git am --abort$cancel"
}

# Fails unless the checkout is on the xrio branch, based on the release tag,
# with every gitlink as the tag records it.
require_xrio_branch() {
  local src=$1 version=$2
  [[ $(git -C "$src" branch --show-current) == xrio ]] ||
    die "$src is not on the xrio branch: run import.sh"
  git -C "$src" merge-base --is-ancestor "refs/tags/$version" xrio ||
    die "the xrio branch is not based on $version: run import.sh"
  require_release_gitlinks "$src" "$version"
}

# Fails if a commit on src's xrio branch changes a gitlink. The dependency's
# commits it records would be built, and a later check would find the
# dependency at the revision src records, though no series holds them. A
# dependency's changes go on its own xrio branch, from the revision the
# release pins.
require_release_gitlinks() {
  local src=$1 version=$2 changed
  changed=$(git -C "$src" diff --raw --no-renames --ignore-submodules=none "refs/tags/$version" refs/heads/xrio |
    awk '$1 == ":160000" || $2 == "160000" { print $NF }') ||
    die "git cannot compare the xrio branch of $src with $version"
  [[ -z $changed ]] ||
    die "the xrio branch of $src records other revisions of $(tr '\n' ' ' <<<"$changed")than $version does: commit a dependency's changes on its own xrio branch, from the revision $version pins"
}

# The dependencies of a checkout whose HEAD is not the revision src records
# for them, one path per line: patched dependencies, on their xrio branches,
# among them. src's own status finds them, in one call rather than one per
# dependency.
moved_dependencies() {
  local src=$1 status line
  status=$(git -C "$src" status --porcelain=v2 --untracked-files=no --ignore-submodules=none) ||
    die "git cannot read the status of $src"
  while IFS= read -r line; do
    if [[ $line == "1 "??" SC"* ]]; then status_path "$line"; fi
  done <<<"$status"
}

# The dependency repositories this directory patches, one path relative to
# src per line, sorted so that every tool and the input hash take them in one
# order. A dependency is patched when patches/<path>/series exists, written
# by export.sh as patches/series is for src.
patched_dependencies() (
  set -o pipefail
  local list path pattern='^[A-Za-z0-9_.+-]+(/[A-Za-z0-9_.+-]+)*$'
  cd "$browser_dir/patches" || exit
  # A link would let two paths name one series, or a series outside this
  # directory, and the copies made of this directory do not keep it.
  [[ -z $(find . -type l) ]] || die "browser/patches holds a symbolic link: use a file instead"
  list=$(find . -mindepth 2 -type f -name series) || exit
  while IFS= read -r path; do
    [[ -n $path ]] || continue
    path=${path#./}
    path=${path%/series}
    # The characters of Chromium's dependency paths, so that a path is one
    # word on each line it is written on, and never leaves src.
    [[ $path =~ $pattern && /$path/ != */./* && /$path/ != */../* ]] ||
      die "browser/patches/$path/series names no dependency path"
    echo "$path"
  done <<<"$list" | LC_ALL=C sort
)

# The revision the release tag pins a dependency at: the commit its gitlink in
# the tag's tree records, which gclient syncs the dependency to.
dependency_base() {
  local src=$1 version=$2 path=$3 entry pattern=$'^160000 commit ([0-9a-f]+)\t(.*)$'
  entry=$(git -C "$src" ls-tree "refs/tags/$version" -- "$path") || die "git cannot read $version's tree in $src"
  [[ $entry =~ $pattern && ${BASH_REMATCH[2]} == "$path" ]] ||
    die "$path is no dependency of $version: the release does not pin that repository"
  echo "${BASH_REMATCH[1]}"
}

# Checks that a dependency is a repository of its own in the checkout, so that
# git, given its directory, never acts on src instead, and prints its path.
dependency_dir() {
  local src=$1 path=$2 top
  [[ -e $src/$path/.git ]] || die "$src/$path is not a repository: sync the checkout (sync.sh)"
  top=$(git -C "$src/$path" rev-parse --show-toplevel) || die "git cannot read $src/$path"
  [[ $top == "$(cd "$src/$path" && pwd -P)" ]] || die "$src/$path is not a repository of its own"
  echo "$src/$path"
}

# The repositories the patches change are named by their paths in src, "."
# for src itself. These give each one's name in messages, its directory, the
# commit its patches start from and the directory of its series.
repository_name() {
  if [[ $1 == . ]]; then echo src; else echo "$1"; fi
}
repository_dir() {
  local src=$1 path=$2
  if [[ $path == . ]]; then echo "$src"; else dependency_dir "$src" "$path"; fi
}
repository_base() {
  local src=$1 version=$2 path=$3
  if [[ $path == . ]]; then echo "refs/tags/$version"; else dependency_base "$src" "$version" "$path"; fi
}
repository_patches() {
  if [[ $1 == . ]]; then echo "$browser_dir/patches"; else echo "$browser_dir/patches/$1"; fi
}

# The paths among the lines of its arguments, once each, sorted as every tool
# takes them.
sorted_paths() {
  printf '%s\n' "$@" | sed '/^$/d' | LC_ALL=C sort -u
}

# The dependencies whose HEAD is not the revision src records, one path per
# line, failing unless each is on an xrio branch, where import.sh puts a
# patched one. `hint` says what to do about one that is not.
moved_xrio_dependencies() {
  local src=$1 hint=$2 moved path directory
  moved=$(moved_dependencies "$src") || exit
  while IFS= read -r path; do
    [[ -n $path ]] || continue
    directory=$(dependency_dir "$src" "$path") || exit
    [[ $(git -C "$directory" branch --show-current) == xrio ]] ||
      die "the dependency $path is not at the revision src records, and not on an xrio branch: $hint"
  done <<<"$moved"
  if [[ -n $moved ]]; then echo "$moved"; fi
}

# Fails unless a patched dependency is on its own xrio branch, based on the
# revision the release pins it at.
require_dependency_xrio_branch() {
  local src=$1 version=$2 path=$3 directory base
  base=$(dependency_base "$src" "$version" "$path") || exit
  directory=$(dependency_dir "$src" "$path") || exit
  [[ $(git -C "$directory" branch --show-current) == xrio ]] ||
    die "the dependency $path is not on its xrio branch: run import.sh"
  git -C "$directory" merge-base --is-ancestor "$base" xrio 2>/dev/null ||
    die "the xrio branch of $path is not based on the revision $version pins: run import.sh"
}

# Fails unless the checkout holds this directory's patches where a build
# reads them, as import.sh leaves it: src on its xrio branch, each patched
# dependency on its own, every other dependency at the revision src records,
# and nothing uncommitted in src or any dependency.
require_patched_checkout() {
  local src=$1 version=$2 dependencies path
  require_xrio_branch "$src" "$version"
  dependencies=$(patched_dependencies) || exit
  while IFS= read -r path; do
    [[ -n $path ]] || continue
    require_dependency_xrio_branch "$src" "$version" "$path"
    require_no_am_in_progress "$src/$path" "$src"
    require_clean "$src/$path"
  done <<<"$dependencies"
  # shellcheck disable=SC2086 # Dependency paths are single words.
  require_clean "$src" $dependencies
}

# Where import.sh lists the repositories whose patches it has yet to apply:
# inside src's git directory, which neither git nor a sync cleans.
import_marker() {
  echo "$(git -C "$1" rev-parse --absolute-git-dir)/xrio-import"
}

# The marker's first line while import.sh resets the branches, before the
# first patch applies: a stop then leaves no branch to continue from. No path
# in src starts with "#".
import_resetting='#resetting'

# Fails while an import that stopped is unfinished: some repository's patches
# are not applied yet, so the checkout holds neither the patches it had nor
# this directory's. Only an import stopped at a patch can go on.
require_no_import_in_progress() {
  local marker
  marker=$(import_marker "$1")
  [[ -e $marker ]] || return 0
  [[ $(head -n 1 "$marker") != "$import_resetting" ]] ||
    die "an import of the patches into $1 stopped while it reset the branches: start it again with import.sh"
  die "an import of the patches into $1 is unfinished: finish it with import.sh --continue, or start it again with import.sh"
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

# Fails unless a name is a build variant: a file in browser/args whose
# settings are added to args/common.gn. common.gn and the target systems'
# files are added to every variant, and are none themselves.
require_variant() {
  [[ $1 =~ ^[a-z]+$ && $1 != common && $1 != win && -f $browser_dir/args/$1.gn ]] ||
    die "no build variant '$1': see browser/args"
}

# The browser/args files a build of a variant for a target system takes, in
# the order build.sh writes them: common.gn, the variant's, then win.gn for a
# Windows build.
build_args() {
  echo common.gn
  echo "$1.gn"
  if [[ ${2:-} == win ]]; then echo win.gn; fi
}

# The profiles for profile-guided optimization that the browser/args files
# named take, one per line: chromium, Chromium's own, when chrome_pgo_phase is
# 2 and no pgo_data_path names a profile the builder made; and v8, V8's for
# its builtins, when chrome_pgo_phase is 2 and v8_enable_builtins_optimization
# is not false, which is how v8/gni/v8.gni sets its default. A later file's
# setting replaces an earlier one's, as in the args.gn build.sh writes. Each of
# the three is read only as a line of its own, `name = value`, so a mention
# of one in any other form fails: for args files without conditional blocks,
# as these are, what it reads is then what gn reads. build.sh holds the
# generated build to it besides.
profiles_taken() (
  local file paths=()
  cd "$browser_dir" || exit
  for file in "$@"; do paths+=("args/$file"); done
  awk '
    function fail(why) { printf "%s:%d: %s\n", FILENAME, FNR, why > "/dev/stderr"; failed = 1; exit 1 }
    {
      # A comment starts at a # outside a quoted string.
      line = $0
      if (match(line, /^([^"#]|"[^"]*")*/)) line = substr(line, 1, RLENGTH)
      if (line !~ /(^|[^A-Za-z0-9_])(chrome_pgo_phase|pgo_data_path|v8_enable_builtins_optimization)([^A-Za-z0-9_]|$)/) next
      if (!match(line, /^[ \t]*[a-z_0-9]+[ \t]*=[ \t]*("[^"]*"|[0-9]+|true|false)[ \t]*$/))
        fail("write chrome_pgo_phase, pgo_data_path and v8_enable_builtins_optimization each as `name = value` on a line of its own")
      split(line, part, "=")
      name = part[1]; value = substr(line, index(line, "=") + 1)
      gsub(/[ \t]/, "", name); gsub(/^[ \t]+|[ \t]+$/, "", value)
      setting[name] = value
    }
    END {
      if (failed) exit 1
      if (setting["chrome_pgo_phase"] != "2") exit 0
      if (setting["pgo_data_path"] == "" || setting["pgo_data_path"] == "\"\"") print "chromium"
      if (setting["v8_enable_builtins_optimization"] != "false") print "v8"
    }
  ' "${paths[@]}"
)

# The shared input identity used by build records and CI. A variant changes
# settings, but the release identity remains byte-for-byte compatible with CI.
# A Windows build's identity also covers args/win.gn; a Linux build's is as it
# was before builds had a target system. A build that takes a profile also
# covers the list of the profiles it takes, which build.sh holds it to. CI
# stages the packed browser, so the archive's notice and SPDX generator
# also belong to the identity.
browser_input_hash() (
  set -o pipefail
  local variant=${1:-release} target_os=${2:-} patch file checksum checksums='' inventory series dependencies dependency taken
  local args=()
  cd "$browser_dir" || exit
  local files=(chromium_version.txt args/common.gn "args/$variant.gn" unit_tests.txt fonts/sources.txt NOTICE required-credits.json tools/write-browser-spdx.py)
  while IFS= read -r file; do args+=("$file"); done <<<"$(build_args "$variant" "$target_os")"
  taken=$(profiles_taken "${args[@]}") || exit
  if [[ -n $taken ]]; then files+=(optimization_profiles.txt); fi
  if [[ $target_os == win ]]; then files+=(args/win.gn); fi
  # read cannot distinguish an I/O error from EOF. Finish reading the series
  # with a checked status before interpreting any of its entries.
  series=$(cat patches/series) || exit
  while IFS= read -r patch; do
    [[ $patch == "" || $patch == \#* ]] || files+=("patches/$patch")
  done <<<"$series"
  # Each patched dependency's patches follow, in its own series' order, the
  # dependencies sorted by path. With none, the identity stays as it was.
  dependencies=$(patched_dependencies) || exit
  while IFS= read -r dependency; do
    [[ -n $dependency ]] || continue
    series=$(cat "patches/$dependency/series") || exit
    while IFS= read -r patch; do
      [[ $patch == "" || $patch == \#* ]] || files+=("patches/$dependency/$patch")
    done <<<"$series"
  done <<<"$dependencies"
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

# The revisions a build compiles, for its records: src's, then each patched
# dependency's. Only a checkout with dependency patches has the second kind,
# so that a record without them reads as it always did.
source_revisions() {
  local src=$1 dependencies path directory revision
  revision=$(git -C "$src" rev-parse HEAD) || return
  echo "source $revision"
  dependencies=$(patched_dependencies) || return
  while IFS= read -r path; do
    [[ -n $path ]] || continue
    directory=$(dependency_dir "$src" "$path") || return
    revision=$(git -C "$directory" rev-parse HEAD) || return
    echo "dependency $path $revision"
  done <<<"$dependencies"
}

# What an executable's file name ends with on a target system.
executable_suffix() {
  if [[ $1 == win ]]; then echo .exe; fi
}

# Whether a build made an executable for its target system. A Windows
# executable needs no mode bits here, and Chromium's build leaves chrome.exe
# without them.
built_executable() {
  local path=$1 target_os=$2
  if [[ $target_os == win ]]; then
    [[ -f $path ]]
  else
    [[ -x $path ]]
  fi
}

# The lines every build record starts with: the inputs, the variant, for a
# Windows build its target system, and the revisions compiled. A build for
# the system it runs on has a record as it had before Windows builds.
build_record_head() {
  local src=$1 variant=$2 target_os=$3 input_hash revisions
  input_hash=$(browser_input_hash "$variant" "$target_os") || return
  revisions=$(source_revisions "$src") || return
  echo "inputs $input_hash"
  echo "variant $variant"
  if [[ $target_os == win ]]; then echo "target_os $target_os"; fi
  echo "$revisions"
}

# Identifies the listed native test binaries. build.sh writes this record only
# after every listed executable was requested and the inputs stayed unchanged.
# A Windows build's record also gives the folder it set Microsoft's toolchain
# up from, by its real path, so that pack.py --tests compares the test
# bundle's files with that toolchain and no other folder a caller names.
browser_native_tests_record() {
  local src=$1 out=$2 variant=$3 target_os=${4:-} toolchain=${5:-} binary
  local filter extra exe sum
  exe=$(executable_suffix "$target_os")
  build_record_head "$src" "$variant" "$target_os" || return
  if [[ $target_os == win ]]; then
    [[ $toolchain == /* ]] || die "a Windows build's native tests record needs the toolchain's folder"
    echo "toolchain $toolchain"
  fi
  # shellcheck disable=SC2034
  while read -r binary filter extra || [[ -n ${binary:-} ]]; do
    [[ -z $binary || $binary == \#* ]] && continue
    echo "$binary"
  done <"$browser_dir/unit_tests.txt" | LC_ALL=C sort -u | while read -r binary; do
    built_executable "$out/$binary$exe" "$target_os" || die "$out has no executable $binary$exe"
    # Apart from the echo, whose status would hide a read that failed.
    sum=$(sha256sum <"$out/$binary$exe") || exit 1
    echo "$binary ${sum%% *}"
  done
}

# Builds are for the operating system they run on, GN's default, but for a
# Windows build, which build.sh --target-os win makes on Linux with
# args/win.gn. These name what the chrome target writes.
building_for_mac() {
  [[ $(uname -s) == Darwin ]]
}

# Whether a name is one folder's, of letters, digits, dots, dashes and
# underscores, starting with a letter or a digit, so that it names no other
# folder and no command reads it as an option.
folder_name() {
  [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]
}

# The system a build is for when it names none: the one it runs on.
host_system() {
  if building_for_mac; then echo mac; else echo linux; fi
}

# The browser's executable in a build's output directory, for the target
# system given, the host's by default. On macOS the chrome target writes an
# app bundle, named after the unbranded product.
chrome_executable() {
  if [[ ${2:-} == win ]]; then
    echo "$1/chrome.exe"
  elif building_for_mac; then
    echo "$1/Chromium.app/Contents/MacOS/Chromium"
  else
    echo "$1/chrome"
  fi
}

# One checksum for a directory: each file's path and content, and each
# symbolic link's path and target, so that a change to any of them changes
# it. Modes are left out. A file or link that cannot be read fails it, rather
# than leaving the file out of the checksum.
directory_sha256() (
  set -o pipefail
  local files links
  cd "$1" || exit
  files=$(find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) || exit
  links=$(find . -type l -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' link; do
    target=$(readlink "$link") || exit
    printf 'link %s -> %s\n' "$link" "$target"
  done) || exit
  printf '%s\n%s\n' "$files" "$links" | sha256sum | cut -d' ' -f1
)

# The folder Chromium's chrome/installer/mac:copies writes in a macOS build's
# output directory: the scripts and entitlements files that sign the app.
mac_packaging_folder() {
  echo "$1/Chromium Packaging"
}

# Identifies the completed browser. Only a build that requests chrome writes
# this record; a partial target build removes an earlier record instead of
# leaving a browser from different inputs. On macOS the app bundle's
# executable only loads the framework inside the bundle, where the browser's
# code is, so the whole bundle identifies the browser; a release build's
# packaging folder beside it is named too, since a release signs that bundle
# with the folder's scripts and entitlements, and build.sh makes it for a
# release build alone. On Windows chrome.exe loads chrome.dll, where the
# browser's code is, so both identify it.
chrome_build_record() {
  local src=$1 out=$2 variant=$3 target_os=${4:-} identity exe dll notices spdx file
  if [[ $target_os == win ]]; then
    exe=$(sha256sum <"$out/chrome.exe") || return
    dll=$(sha256sum <"$out/chrome.dll") || return
    identity="chrome ${exe%% *}"$'\n'"chrome_dll ${dll%% *}"
  elif building_for_mac; then
    identity="chrome_app $(directory_sha256 "$out/Chromium.app")" || return
    if [[ $variant == release ]]; then
      identity+=$'\n'"chrome_packaging $(directory_sha256 "$(mac_packaging_folder "$out")")" || return
    fi
  else
    identity="chrome $(sha256sum <"$out/chrome" | cut -d' ' -f1)" || return
  fi
  for file in "$out/gen/components/resources/about_credits.html" "$out/xrio-browser.spdx.json"; do
    if [[ ! -f $file || -L $file || ! -s $file ]]; then
      echo "$file is missing or empty: build chrome with build.sh" >&2
      return 1
    fi
  done
  notices=$(sha256sum <"$out/gen/components/resources/about_credits.html") || return
  spdx=$(sha256sum <"$out/xrio-browser.spdx.json") || return
  build_record_head "$src" "$variant" "$target_os" || return
  printf 'notices %s\nspdx %s\n' "${notices%% *}" "${spdx%% *}"
  echo "$identity"
}

# Identifies the completed generated codec fixture. Only build.sh writes this
# record, after the explicit target finishes with unchanged source inputs.
persona_validator_build_record() {
  local src=$1 out=$2 variant=$3 target_os=${4:-} exe sum
  exe=$(executable_suffix "$target_os")
  build_record_head "$src" "$variant" "$target_os" || return
  # Apart from the echo, whose status would hide a read that failed.
  sum=$(sha256sum <"$out/xrio_persona_validator_fixture$exe") || return
  echo "unstripped_validator_sha256 ${sum%% *}"
}

# Runs `docker run --name <name> <argument>...` with this shell's input and
# returns its status. A HUP, INT or TERM, such as a service manager sends to
# stop a script, removes the container before the shell exits with the
# signal's status: a container goes on running after its docker client ends,
# and a signal the client passes on reaches only the container's first
# process, which ignores the signals it does not handle, as bash does there.
run_container() {
  local name=$1 status=0
  shift
  # Set before docker starts, so that no signal comes while they are not. They
  # run only between commands, inside this function, where its names hold.
  trap 'stop_container "$name"; exit 129' HUP
  trap 'stop_container "$name"; exit 130' INT
  trap 'stop_container "$name"; exit 143' TERM
  # In the foreground, docker would hold off the traps until it ended. In the
  # background, without the explicit redirection, its input would be /dev/null.
  docker run --name "$name" "$@" <&0 &
  wait "$!" || status=$?
  trap - HUP INT TERM
  return "$status"
}

# Removes the container named $1, whether it runs or was only created, then
# waits for the docker client, the one job this shell runs in the background.
# While the client is still creating the container, docker does not know it
# yet. Once the client has ended, a last removal finds whatever it started,
# since docker run starts the container it created with a request of its own.
stop_container() {
  until docker rm --force "$1" >/dev/null 2>&1; do
    if [[ -z $(jobs -rp) ]]; then
      docker rm --force "$1" >/dev/null 2>&1 || true
      return 0
    fi
    sleep 1
  done
  wait
}
