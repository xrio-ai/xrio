#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the xrio image from the Dockerfile beside this script, in three
# steps, which may run on different machines: package needs this checkout's
# workspace installed (pnpm install), context only the files it is given, and
# image Docker; and saves a built image for the image workflow, with Docker.
#
#   build.sh package <file> <commit> [--release-list <list>]
#   build.sh context <dir> <commit> <packed xrio package> <browser archive> <its SHA-256> <location database download> <its SHA-256>
#   build.sh image <dir> <tag> [<docker build option>...]
#   build.sh save <image> <packed xrio package> <dir>
#
# package builds the xrio package from this checkout and packs it, as
# infra/packages/pack.sh does, to <file>, which must not exist. Before it
# builds anything, it refuses unless this checkout is the top of a Git
# checkout whose HEAD is <commit>, with no tracked file that differs from it,
# no file Git neither tracks nor ignores, and no file marked assume-unchanged
# or skip-worktree, whose changes Git would not show: the image's label names
# <commit>, given again to context, and the image workflow compares only that
# label with the commit it runs on, so a package built from other files would
# pass as that commit's. With
# --release-list, the build is given the release's list, from which it pins
# the release's build of Xrio Browser, as a release's package does and the
# image workflow asks of a tag's image.
#
# context makes <dir>, which must not exist, and writes the image's build
# context there: the Dockerfile and start.sh, the image's entry point; the
# packed xrio package; the browser's archive, as xrio browser update
# installs it; and the location database, unpacked from its download, the
# gzip file a release list names, as xrio browser update unpacks it. The
# archive and the download are each refused unless the copy has the SHA-256
# given, the one the package's pin names where it has one. build-args names
# the SHA-256 of the package, the archive and the unpacked database as the
# Dockerfile's arguments for them, so that the Dockerfile checks each file
# again before it uses it; and, for the image's labels alone, the download's
# SHA-256, which the pin is checked against, and <commit>, the commit the
# package was built from.
#
# image builds the context in <dir> with Docker, tagged <tag>, with each line
# of build-args as a --build-arg and the options given after the tag, and
# prints the image's ID. Docker's daemon runs the steps, not this script, so
# running it under nice does not make a build yield to other work. Docker's
# legacy builder, the one the image has been built with, gives --cpu-shares,
# as --cpu-shares 2, to the containers its steps run in.
#
# save runs check-image.sh, beside this script, on <image> and the packed
# package it was built from, and only if that passes makes <dir>, which must
# not exist, and saves the image there with docker save as xrio-image.tar,
# readable by every user, as .github/workflows/image.yml takes it from the
# build server's ~/xrio/ci/images/<name>/. It checks and saves the image by
# its ID, and leaves no folder when either fails.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
readonly here root

die() {
  echo "build.sh: $*" >&2
  exit 1
}

usage() {
  die "usage: build.sh package <file> <commit> [--release-list <list>]
       build.sh context <dir> <commit> <packed xrio package> <browser archive> <its SHA-256> <location database download> <its SHA-256>
       build.sh image <dir> <tag> [<docker build option>...]
       build.sh save <image> <packed xrio package> <dir>"
}

# The SHA-256 of the file $1, by sha256sum or, where there is none, as on
# macOS, by shasum.
sha256_of() {
  local tool=(sha256sum) sum
  command -v sha256sum > /dev/null || tool=(shasum -a 256)
  sum="$("${tool[@]}" -- "$1")" || die "$1 cannot be read"
  echo "${sum%% *}"
}

# Copies the file $1 to $2 and fails, removing the copy, unless the copy's
# SHA-256 is $3: the copy, since the original could change after a check.
copy_checked() {
  [[ $3 =~ ^[0-9a-f]{64}$ ]] || die "$3 is not a SHA-256 of 64 lowercase hexadecimal digits"
  [[ -f $1 ]] || die "$1 is not a file"
  cp -- "$1" "$2"
  local sum
  sum="$(sha256_of "$2")"
  if [[ $sum != "$3" ]]; then
    rm -f -- "$2"
    die "$1 has the SHA-256 $sum, not $3"
  fi
}

# Refuses with the line $1 and the paths on standard input, one a line, at
# most five of them.
refuse_paths() {
  local path count=0
  echo "build.sh: $1" >&2
  while IFS= read -r path; do
    ((count += 1))
    if ((count <= 5)); then echo "  $path" >&2; fi
  done
  if ((count > 5)); then echo "  and $((count - 5)) more" >&2; fi
  exit 1
}

# Refuses unless the checkout at $root is the top of a Git checkout whose HEAD
# is the commit $1 and which holds nothing Git would not commit as that
# commit. Paths are read as Git quotes them, so that a name with a newline
# is one line.
check_checkout() {
  local commit=$1 variable cdup head listed marked
  local git=(git -C "$root" -c core.quotePath=true --no-optional-locks)
  command -v git > /dev/null || die "git is not installed, and build.sh reads the checkout with it before it packs"
  # So that a variable such as GIT_DIR, set by the caller, cannot point git at
  # another repository than the checkout.
  for variable in $(git rev-parse --local-env-vars); do
    unset "$variable"
  done
  cdup="$("${git[@]}" rev-parse --show-cdup 2> /dev/null)" ||
    die "$root is not a Git checkout, and the package is built only from one whose HEAD is the commit given"
  [[ -z $cdup ]] || die "$root is not the top of its Git checkout"
  head="$("${git[@]}" rev-parse --verify --quiet 'HEAD^{commit}')" || die "the checkout at $root has no commit at HEAD"
  [[ $head == "$commit" ]] || die "the checkout's HEAD is $head, not $commit"
  # A mark keeps git diff from comparing a file: git ls-files -v prints a
  # lowercase letter for assume-unchanged, and S for skip-worktree.
  listed="$("${git[@]}" ls-files -v)" || die "git ls-files failed in $root"
  marked="$(awk '/^([a-z]|S) / { print substr($0, 3) }' <<< "$listed")"
  [[ -z $marked ]] ||
    refuse_paths "files are marked assume-unchanged or skip-worktree, so Git does not show whether they differ from $commit:" <<< "$marked"
  listed="$("${git[@]}" diff --no-ext-diff --no-renames --ignore-submodules=none --name-only HEAD --)" ||
    die "git diff failed in $root"
  [[ -z $listed ]] || refuse_paths "tracked files differ from $commit:" <<< "$listed"
  listed="$("${git[@]}" ls-files --others --exclude-standard)" || die "git ls-files failed in $root"
  [[ -z $listed ]] || refuse_paths "files are neither tracked nor ignored, so the package could hold what $commit does not:" <<< "$listed"
}

package() {
  (($# == 2 || $# == 4)) || usage
  local file=$1 commit=$2
  shift 2
  [[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || die "$commit is not a commit's full name in lowercase hexadecimal digits"
  [[ ! -e $file && ! -L $file ]] || die "$file exists"
  # The build's arguments, left as the positional parameters, as pack.sh
  # passes them on: bash 3.2, macOS's own, refuses an empty array's
  # "${a[@]}" under set -u, and takes an empty "$@".
  if (($# == 2)); then
    [[ $1 == --release-list ]] || usage
    [[ -f $2 ]] || die "$2 is not a file"
    # Whole, since the package's build runs in its own folder, where a
    # relative path would name another file.
    set -- --release-list "$(cd "$(dirname -- "$2")" && pwd)/$(basename -- "$2")"
  fi
  check_checkout "$commit"
  # shellcheck source=../packages/pack.sh
  source "$root/infra/packages/pack.sh"
  local work packed
  work="$(mktemp -d)"
  # shellcheck disable=SC2064 # the path is fixed now
  trap "rm -rf -- '$work'" EXIT
  packed="$(pack_package "$root/apps/xrio" "$work" "$@")" || die "the xrio package did not build or pack"
  cp -- "$packed" "$file"
}

context() {
  (($# == 7)) || usage
  local dir=$1 commit=$2
  shift 2
  # A commit's full name, as Git gives it for SHA-1 or SHA-256 objects.
  [[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || die "$commit is not a commit's full name in lowercase hexadecimal digits"
  [[ -f $1 ]] || die "$1 is not a file"
  mkdir -- "$dir" || die "$dir cannot be made, or exists"
  cp -- "$1" "$dir/xrio.tgz"
  copy_checked "$2" "$dir/browser.tar.xz" "$3"
  copy_checked "$4" "$dir/location-database.mmdb.gz" "$5"
  gzip -dc -- "$dir/location-database.mmdb.gz" > "$dir/location-database.mmdb" ||
    die "$4 does not unpack as gzip"
  rm -- "$dir/location-database.mmdb.gz"
  cp -- "$here/Dockerfile" "$dir/"
  # Its mode set here, whatever the umask: COPY keeps it, and the image's
  # user must be able to run it.
  install -m 0755 -- "$here/start.sh" "$dir/start.sh"
  printf '%s\n' \
    "XRIO_REVISION=$commit" \
    "XRIO_PACKAGE_SHA256=$(sha256_of "$dir/xrio.tgz")" \
    "BROWSER_ARCHIVE_SHA256=$3" \
    "LOCATION_DATABASE_SHA256=$(sha256_of "$dir/location-database.mmdb")" \
    "LOCATION_DATABASE_DOWNLOAD_SHA256=$5" > "$dir/build-args"
}

image() {
  (($# >= 2)) || usage
  local dir=$1 tag=$2 line
  shift 2
  [[ -f $dir/build-args && -f $dir/Dockerfile ]] || die "$dir holds no context that build.sh context wrote"
  local arguments=()
  while IFS= read -r line; do
    [[ $line =~ ^[A-Z][A-Z0-9_]*=[0-9a-f]{64}$ || $line =~ ^XRIO_REVISION=([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
      die "$dir/build-args holds a line other than NAME=<SHA-256> or XRIO_REVISION=<commit>"
    arguments+=(--build-arg "$line")
  done < "$dir/build-args"
  docker build --quiet --tag "$tag" "${arguments[@]}" "$@" "$dir"
}

save() {
  (($# == 3)) || usage
  local image=$1 package=$2 dir=$3 id
  [[ ! -e $dir && ! -L $dir ]] || die "$dir exists"
  [[ -d $(dirname -- "$dir") ]] || die "$(dirname -- "$dir") is not a folder"
  # The image by its ID, checked and saved, so that a tag moved between the
  # two cannot save another image than the one the check passed.
  id="$(docker image inspect --format '{{.Id}}' "$image")" || die "Docker has no image $image"
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die "Docker gave $image the ID '$id', not sha256:<64 hexadecimal digits>"
  bash "$here/check-image.sh" "$id" "$package" || die "check-image.sh did not pass $image ($id), so nothing was saved"
  mkdir -- "$dir" || die "$dir cannot be made, or exists"
  local partial="$dir/xrio-image.tar.partial"
  if ! docker save --output "$partial" "$id"; then
    rm -f -- "$partial"
    rmdir -- "$dir"
    die "docker save did not save $image ($id), so nothing was saved"
  fi
  # The runner's own user in its container reads them, whatever the umask
  # here.
  chmod 0644 -- "$partial"
  chmod 0755 -- "$dir"
  # Under its name only once whole, so that a run never takes a part.
  mv -- "$partial" "$dir/xrio-image.tar"
  echo "build.sh: $image ($id) passed check-image.sh and is saved as $dir/xrio-image.tar"
}

(($# >= 1)) || usage
case $1 in
  package) shift && package "$@" ;;
  context) shift && context "$@" ;;
  image) shift && image "$@" ;;
  save) shift && save "$@" ;;
  *) usage ;;
esac
