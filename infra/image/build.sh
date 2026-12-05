#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the xrio image from a commit of this repository, in two steps,
# which may run on different machines: context needs a Git checkout that
# holds the commit, pnpm and the package registry, and image Docker; and
# saves a built image for the image workflow, with Docker.
#
#   build.sh context <dir> <commit> <browser archive> <its SHA-256> <location database download> <its SHA-256> [--release-list <list>]
#   build.sh image <dir> <tag> [<docker build option>...]
#   build.sh save <image> <packed xrio package> <dir>
#
# context makes <dir>, which must not exist, and writes the image's build
# context there from <commit> alone, as git archive exports it, whatever the
# checkout's own files hold: the image's label names <commit>, and the image
# workflow compares only that label with the commit it runs on, so the
# package, the Dockerfile and start.sh must all be that commit's. It exports
# the commit into a folder of its own beside <dir>, installs its workspace
# there by the commit's lockfile (pnpm install --frozen-lockfile), and builds
# and packs the xrio package there, as the commit's infra/packages/pack.sh
# does. With --release-list, the package's build is given the release's
# list, from which it pins the release's build of Xrio Browser, as a
# release's package does and the image workflow asks of a tag's image. The
# folder is removed on every exit, and <dir> too when context fails.
#
# The context holds the commit's Dockerfile and start.sh, the image's entry
# point; the packed xrio package, xrio.tgz, which save is given; the
# browser's archive, as xrio browser update installs it; and the location
# database, unpacked from its download, the gzip file a release list names,
# as xrio browser update unpacks it. The archive and the download are each
# refused unless the copy has the SHA-256 given, the one the package's pin
# names where it has one. build-args names the SHA-256 of the package, the
# archive and the unpacked database as the Dockerfile's arguments for them,
# so that the Dockerfile checks each file again before it uses it; and, for
# the image's labels alone, the download's SHA-256, which the pin is checked
# against, and <commit>.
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
  die "usage: build.sh context <dir> <commit> <browser archive> <its SHA-256> <location database download> <its SHA-256> [--release-list <list>]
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

# The folder context works in and the context it makes, removed on every exit
# the shell sees, the context only when it is not whole: an interrupt or a
# termination is made an exit, so that the EXIT trap runs for it too.
work=""
made=""
whole=""
remove_work() {
  if [[ -n $work ]]; then rm -rf -- "$work"; fi
  if [[ -n $made && -z $whole ]]; then rm -rf -- "$made"; fi
}

# Exports the commit $1 of the Git checkout at $root into the folder $2, as
# git archive writes it, and refuses, with the reason, a checkout that does
# not hold it.
export_commit() {
  local commit=$1 into=$2 variable cdup held
  local git=(git -C "$root")
  command -v git > /dev/null || die "git is not installed, and build.sh exports the commit with it"
  # So that a variable such as GIT_DIR, set by the caller, cannot point git at
  # another repository than the checkout.
  for variable in $(git rev-parse --local-env-vars); do
    unset "$variable"
  done
  cdup="$("${git[@]}" rev-parse --show-cdup 2> /dev/null)" ||
    die "$root is not a Git checkout, and the context is built from a commit one holds"
  [[ -z $cdup ]] || die "$root is not the top of its Git checkout"
  held="$("${git[@]}" rev-parse --verify --quiet "$commit^{commit}")" ||
    die "the checkout at $root does not hold the commit $commit"
  [[ $held == "$commit" ]] || die "the checkout at $root names $held, not $commit"
  "${git[@]}" archive --format=tar "$commit" | tar -x -f - -C "$into" || die "the commit $commit could not be exported"
}

context() {
  (($# == 6 || $# == 8)) || usage
  local dir=$1 commit=$2 archive=$3 archive_sum=$4 download=$5 download_sum=$6
  shift 6
  # A commit's full name, as Git gives it for SHA-1 or SHA-256 objects.
  [[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || die "$commit is not a commit's full name in lowercase hexadecimal digits"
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
  local sum
  for sum in "$archive_sum" "$download_sum"; do
    [[ $sum =~ ^[0-9a-f]{64}$ ]] || die "$sum is not a SHA-256 of 64 lowercase hexadecimal digits"
  done
  [[ -f $archive ]] || die "$archive is not a file"
  [[ -f $download ]] || die "$download is not a file"
  trap remove_work EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -- "$dir" || die "$dir cannot be made, or exists"
  made=$dir
  # Beside the context, on the same file system, rather than in a shared
  # temporary folder: the export and its installed workspace are large.
  work="$(mktemp -d "$(dirname -- "$dir")/.xrio-image-context.XXXXXX")" || die "no folder to export the commit into"
  # Whole, since the install runs in the export.
  work="$(cd "$work" && pwd)"
  local source="$work/source"
  mkdir -- "$source"
  export_commit "$commit" "$source"
  (cd "$source" && pnpm install --frozen-lockfile > "$work/install.log" 2>&1) || {
    cat "$work/install.log" >&2
    die "the commit's workspace did not install by its lockfile"
  }
  # shellcheck source=../packages/pack.sh
  source "$source/infra/packages/pack.sh"
  local packed
  packed="$(pack_package "$source/apps/xrio" "$work" "$@")" || die "the xrio package did not build or pack"
  cp -- "$packed" "$dir/xrio.tgz"
  copy_checked "$archive" "$dir/browser.tar.xz" "$archive_sum"
  copy_checked "$download" "$dir/location-database.mmdb.gz" "$download_sum"
  gzip -dc -- "$dir/location-database.mmdb.gz" > "$dir/location-database.mmdb" ||
    die "$download does not unpack as gzip"
  rm -- "$dir/location-database.mmdb.gz"
  cp -- "$source/infra/image/Dockerfile" "$dir/"
  # Its mode set here, whatever the umask: COPY keeps it, and the image's
  # user must be able to run it.
  install -m 0755 -- "$source/infra/image/start.sh" "$dir/start.sh"
  printf '%s\n' \
    "XRIO_REVISION=$commit" \
    "XRIO_PACKAGE_SHA256=$(sha256_of "$dir/xrio.tgz")" \
    "BROWSER_ARCHIVE_SHA256=$archive_sum" \
    "LOCATION_DATABASE_SHA256=$(sha256_of "$dir/location-database.mmdb")" \
    "LOCATION_DATABASE_DOWNLOAD_SHA256=$download_sum" > "$dir/build-args"
  whole=yes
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
  context) shift && context "$@" ;;
  image) shift && image "$@" ;;
  save) shift && save "$@" ;;
  *) usage ;;
esac
