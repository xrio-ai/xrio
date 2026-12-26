#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the xrio image from a commit of this repository, in three steps,
# which may run on different machines: context needs a Git checkout that
# holds the commit, pnpm and the package registry; image needs Docker and
# flock; and save needs Docker, flock, Python, gpgv, xz and a Git checkout
# that holds the image's commit. For an image with a pinned browser, give it
# the same release list as context so it can identify the browser's source
# release.
#
#   build.sh context <dir> <commit> <browser archive> <its SHA-256> <location database download> <its SHA-256> [--release-list <list>]
#   build.sh image <dir> <tag> [<docker build option>...]
#   build.sh save <image> <packed xrio package> <dir> [--release-list <list>]
#
# context makes <dir>, which must not exist, and writes the image's build
# context there from <commit> alone, as git archive exports it, whatever the
# checkout's own files hold: the image's label names <commit>, and the image
# workflow compares only that label with the commit it runs on, so the
# package, the Dockerfile and start.sh must all be that commit's. It exports
# the commit into <dir>/.export, installs its workspace there by the
# commit's lockfile (pnpm install --frozen-lockfile), and builds and packs
# the xrio package there, as the commit's infra/packages/pack.sh does, then
# removes the export. With --release-list, the package's build is given the
# release's list, from which it pins the release's build of Xrio Browser, as
# a release's package does and the image workflow asks of a tag's image.
# It refuses a package that holds the Widevine download, by this
# checkout's infra/packages/widevine-marks.sh, whatever the commit holds and
# whatever widevineShips says.
# When context fails, or a signal ends it, it removes <dir>.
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
# prints the image's ID, as the build wrote it with --iidfile. Docker's output
# goes to standard error only when the build fails; --quiet, -q in any form
# and --iidfile are refused among the options, since image reads both
# itself. With Docker's legacy builder, it then removes what that builder
# would leave with no tag: the steps this build made that the image is not
# built on, the other stages' among them, and the image the tag named before
# with its steps. It never removes one the image is built on, nor one that
# had a tag when it read Docker's images after the build, nor one another
# image was then built on, unless every such child is one this run removed
# first; and it reads each one's tags once more right before removing it,
# and leaves one tagged by then. It says each removal's command before
# it runs it, and each removal Docker refuses, on standard error; a refusal
# does not fail the run. With BuildKit, whose log names no steps, it removes
# none of its own build's steps, and the image the tag named before still
# goes as above. Either way it reads the image's history from the local
# daemon, so a build that does not load the image there, as one that only
# exports it to an archive, fails after it is built.
# Docker's daemon runs the steps, not this script, so running it under nice
# does not make a build yield to other work.
# Docker's legacy builder, the one the image has been built with, gives
# --cpu-shares, as --cpu-shares 2, to the containers its steps run in.
#
# image and save each hold, for their whole run, a lock on the file
# ${TMPDIR:-/tmp}/xrio-image-build.lock, taken with flock, so that two runs
# of them cannot overlap: a run that finds the lock held refuses, before it
# asks Docker anything, and says so. This keeps one run's removals from
# taking a step another run's build stands on, or an image another run's
# save has chosen. What the lock cannot see stays a limit: an image built at
# the same moment by other means, as a plain docker build, or by a run with
# another TMPDIR, can take a step this run removes, or be built on one, in
# the moment between this run's reading of Docker's images and its removal.
#
# save reads the commit <image>'s label org.opencontainers.image.revision
# names, exports it from this checkout as context does, into <dir>/.export,
# and runs that commit's check-image.sh on <image> and the packed package it
# was built from, the context's xrio.tgz: the image is that commit's, so its
# checks are too. If they pass, it saves xrio-image.tar and verifies its
# Corresponding Source as xrio-image-source.tar.xz in <dir>, which must
# not exist. Both are readable by every user, as image.yml takes them from
# the build server's
# ~/xrio/ci/images/<name>/. It checks and saves the image by its ID, and
# leaves no folder when either fails or a signal ends it.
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
       build.sh save <image> <packed xrio package> <dir> [--release-list <list>]"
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

# The folders this run made, removed on every exit the shell sees unless it
# keeps them; and the one it is making, which mkdir may have made before a
# signal ends it, removed only while empty. An interrupt, a hangup or a
# termination is made an exit, so that the EXIT trap runs for it too.
made=()
making=""
remove_made() {
  local folder
  # Expanded so, since bash 3.2, macOS's own, refuses an empty array's
  # "${a[@]}" under set -u.
  for folder in ${made[@]+"${made[@]}"}; do rm -rf -- "$folder"; done
  if [[ -n $making ]]; then rmdir -- "$making" 2> /dev/null || true; fi
}
remove_made_on_exit() {
  trap remove_made EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# Makes the folder $1, which must not exist, as one that remove_made removes:
# it is named before mkdir runs, so that a signal while mkdir runs leaves
# nothing either. When mkdir fails, the name is taken back before the exit,
# since the folder may be another run's, made between the check and mkdir;
# a signal runs its trap, not this branch, so it still finds the name.
make_folder() {
  [[ ! -e $1 && ! -L $1 ]] || die "$1 exists"
  making=$1
  mkdir -- "$1" || {
    making=""
    die "$1 cannot be made"
  }
  made+=("$1")
  making=""
}

# Takes the lock that image and save hold for their whole run, as the header
# says, on descriptor 9, which stays open until the run ends, or refuses the
# run while another holds it. The file is opened for reading, which flock
# takes, so that a lock file another user made serves as well.
lock_run() {
  command -v flock > /dev/null || die "flock is not installed, and image and save hold its lock for their whole run"
  local lock="${TMPDIR:-/tmp}/xrio-image-build.lock"
  [[ -e $lock ]] || (umask 022 && : >> "$lock") || die "$lock cannot be made"
  exec 9< "$lock" || die "$lock cannot be opened"
  flock -n 9 || die "another run of build.sh image or save holds $lock, so this one did not start; run it again once that one has ended"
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

# Whether $1 is a commit's full name in lowercase hexadecimal digits, as Git
# gives it for SHA-1 objects, 40 digits, or SHA-256 ones, 64.
is_commit() {
  [[ $1 =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]
}

# Leave room for the source tag's suffix within Docker's 128-character limit.
is_version() {
  [[ ${#1} -le 121 && $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]
}

context() {
  (($# == 6 || $# == 8)) || usage
  local dir=$1 commit=$2 archive=$3 archive_sum=$4 download=$5 download_sum=$6
  shift 6
  is_commit "$commit" || die "$commit is not a commit's full name in lowercase hexadecimal digits"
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
  remove_made_on_exit
  make_folder "$dir"
  # Inside the context, on its file system rather than in a shared temporary
  # folder, since the export and its installed workspace are large, and
  # removed before the context is whole. Its path is whole, since the
  # install runs in the export.
  local work
  work="$(cd "$dir" && pwd)/.export"
  local source="$work/source"
  make_folder "$work"
  make_folder "$source"
  export_commit "$commit" "$source"
  (cd "$source" && pnpm install --frozen-lockfile > "$work/install.log" 2>&1) || {
    cat "$work/install.log" >&2
    die "the commit's workspace did not install by its lockfile"
  }
  # shellcheck source=../packages/pack.sh
  source "$source/infra/packages/pack.sh"
  local packed version
  packed="$(pack_package "$source/apps/xrio" "$work" "$@")" || die "the xrio package did not build or pack"
  version="$(node -p 'require(process.argv[1]).version' "$source/apps/xrio/package.json")"
  is_version "$version" || die "the command package has no version usable in an image tag"
  # No image carries the Widevine download, whatever widevineShips says, as check-image.sh holds too, of the
  # package given to it and of the one installed in the image. The check is this checkout's, the builder's, not the
  # commit's, so that a commit made before it builds, and is checked all the same.
  # shellcheck source=../packages/widevine-marks.sh
  source "$root/infra/packages/widevine-marks.sh"
  make_folder "$work/packed"
  tar -xzf "$packed" -C "$work/packed" --no-same-owner || die "the xrio package does not unpack"
  check_no_widevine_download "$work/packed/package" || die "the xrio package holds the Widevine download"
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
    "XRIO_VERSION=$version" \
    "XRIO_PACKAGE_SHA256=$(sha256_of "$dir/xrio.tgz")" \
    "BROWSER_ARCHIVE_SHA256=$archive_sum" \
    "LOCATION_DATABASE_SHA256=$(sha256_of "$dir/location-database.mmdb")" \
    "LOCATION_DATABASE_DOWNLOAD_SHA256=$download_sum" > "$dir/build-args"
  rm -rf -- "$work"
  made=()
}

image() {
  (($# >= 2)) || usage
  local dir=$1 tag=$2 line
  shift 2
  [[ -f $dir/build-args && -f $dir/Dockerfile ]] || die "$dir holds no context that build.sh context wrote"
  local arguments=()
  while IFS= read -r line; do
    [[ $line =~ ^[A-Z][A-Z0-9_]*=[0-9a-f]{64}$ ]] ||
      { [[ $line == XRIO_REVISION=* ]] && is_commit "${line#XRIO_REVISION=}"; } ||
      { [[ $line == XRIO_VERSION=* ]] && is_version "${line#XRIO_VERSION=}"; } ||
      die "$dir/build-args holds a line other than a SHA-256, XRIO_REVISION=<commit> or XRIO_VERSION=<version>"
    arguments+=(--build-arg "$line")
  done < "$dir/build-args"
  local option
  for option in "$@"; do
    case $option in
      -q* | --quiet | --quiet=* | --iidfile | --iidfile=*)
        die "$option is build.sh's own: image reads Docker's output and the image's ID itself"
        ;;
    esac
  done
  local log before displaced id under candidate step listed what history each
  local format='{{.Id}}|{{index . "Parent"}}|{{len .RepoTags}}'
  lock_run
  remove_made_on_exit
  log="$(mktemp -d)" || die "no folder for the build's log could be made"
  made+=("$log")
  displaced="$(docker image inspect --format '{{.Id}}' "$tag" 2> /dev/null)" || displaced=""
  before="$(docker images --all --quiet --no-trunc)" || die "Docker did not list its images"
  if ! docker build --iidfile "$log/id" --tag "$tag" "${arguments[@]}" "$@" "$dir" > "$log/build.log" 2>&1; then
    cat -- "$log/build.log" >&2
    die "docker build did not build $dir"
  fi
  # The ID this build gave, not the tag's, which another build may move.
  id="$(< "$log/id")"
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die "docker build wrote the ID '$id', not sha256:<64 hexadecimal digits>"
  under="$(docker history --quiet --no-trunc "$id")" || die "Docker gave no history of $tag ($id)"
  # Docker's legacy builder keeps the image each step made. The final stage
  # is built on the steps of its own history; every other stage's steps, the
  # node and browser stages' results among them, are left with no tag, about
  # 4 GB a build; and a build onto a tag in use leaves the image the tag
  # named, with its steps, with no tag. So the candidates, children first:
  # each step this build ran and made, named in its log as " ---> <ID>"
  # without "Using cache" before it and not held by Docker before the build,
  # the log read from its end; then the image the tag named before, and its
  # steps down its history. Of those, an image goes by ID, with --no-prune,
  # only when it is not the image or a step of it, has no tag, and has no
  # child but those already removed, so that a step another image is built
  # on, as a concurrent build's cache hit, stays. Docker refuses an image a
  # container uses. BuildKit keeps no such steps and names none in its log.
  {
    awk '
      $0 == " ---> Using cache" { cached = 1; next }
      /^ ---> [0-9a-f]+$/ && length($0) == 18 { if (!cached) made[++n] = substr($0, 7) }
      { cached = 0 }
      END { for (i = n; i > 0; i--) print "made " made[i] }
    ' "$log/build.log"
    # A history Docker cannot give, as of an image another run removed in
    # the meantime, leaves the displaced image out, not the run.
    if [[ -n $displaced && $displaced != "$id" ]] &&
      history="$(docker history --quiet --no-trunc "$displaced" 2> /dev/null)"; then
      awk '{ print "displaced " $0 }' <<< "$history"
    fi
  } > "$log/candidates"
  # Each image's ID, parent and number of tags, read once, after the build,
  # with "|" between them, since an image with no parent gives "<no value>".
  # An image removed between the listing and the reading, as by another run,
  # fails the reading of all together; then each is read alone, and one
  # Docker no longer has is left out. An empty reading removes nothing.
  listed="$(docker images --all --quiet --no-trunc | sort -u)" || die "Docker did not list its images"
  # shellcheck disable=SC2086 # one word per image ID
  if ! docker image inspect --format "$format" $listed > "$log/images" 2> /dev/null; then
    : > "$log/images"
    for each in $listed; do
      docker image inspect --format "$format" "$each" >> "$log/images" 2> /dev/null || true
    done
  fi
  [[ -s $log/images ]] || die "Docker described none of its images, so nothing built before $tag ($id) is removed"
  : > "$log/removed"
  while read -r candidate step; do
    [[ $step != "<missing>" ]] || break
    if [[ $candidate == made ]]; then
      step="$(docker image inspect --format '{{.Id}}' "$step" 2> /dev/null)" || continue
      ! grep -qxF -- "$step" <<< "$before" || continue
    fi
    if [[ $step == "$id" ]] || grep -qxF -- "$step" <<< "$under" ||
      ! awk -F '|' -v step="$step" -v removed="$log/removed" '
        BEGIN { while ((getline line < removed) > 0) gone[line] = 1 }
        $1 == step && $3 != 0 { kept = 1 }
        $2 == step && !($1 in gone) { kept = 1 }
        END { exit kept }
      ' "$log/images"; then
      # Down the displaced image's history, nothing below a step that stays goes either.
      if [[ $candidate == displaced ]]; then break; fi
      continue
    fi
    what="the image $tag named before this build, or a step of it"
    [[ $candidate == displaced ]] || what="a step of this build that $tag is not built on"
    # Its tags read once more right before, since another build may have
    # tagged it since the reading above.
    if [[ "$(docker image inspect --format '{{len .RepoTags}}' "$step" 2> /dev/null)" != 0 ]]; then
      if [[ $candidate == displaced ]]; then break; fi
      continue
    fi
    echo "build.sh: docker image rm --no-prune $step, $what" >&2
    if docker image rm --no-prune "$step" > /dev/null; then
      echo "$step" >> "$log/removed"
      echo "build.sh: removed $step, $what" >&2
    else
      echo "build.sh: Docker did not remove $step, $what" >&2
      if [[ $candidate == displaced ]]; then break; fi
    fi
  done < "$log/candidates"
  echo "$id"
}

save() {
  (($# == 3 || $# == 5)) || usage
  local image=$1 package=$2 dir=$3 inspected id revision
  shift 3
  if (($#)); then
    [[ $1 == --release-list && -s $2 ]] || usage
  else
    set -- --unpinned
  fi
  [[ ! -e $dir && ! -L $dir ]] || die "$dir exists"
  [[ -d $(dirname -- "$dir") ]] || die "$(dirname -- "$dir") is not a folder"
  lock_run
  # The image's ID and the commit its label names, read in one call, so that
  # a tag moved between two reads cannot pair one image's ID with another's
  # commit; the image is then checked and saved by that ID.
  inspected="$(docker image inspect --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" ||
    die "Docker has no image $image"
  id=${inspected%% *}
  revision=${inspected#* }
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die "Docker gave $image the ID '$id', not sha256:<64 hexadecimal digits>"
  is_commit "$revision" ||
    die "$image ($id) names '$revision' in its label org.opencontainers.image.revision, not a commit"
  remove_made_on_exit
  make_folder "$dir"
  # The image is the commit's, whatever this checkout holds, so the commit's
  # own check-image.sh checks it, against the commit's files.
  local work="$dir/.export"
  make_folder "$work"
  export_commit "$revision" "$work"
  bash "$work/infra/image/check-image.sh" "$id" "$package" ||
    die "check-image.sh of $revision did not pass $image ($id), so nothing was saved"
  local partial="$dir/xrio-image.tar.partial"
  docker save --output "$partial" "$id" || die "docker save did not save $image ($id), so nothing was saved"
  local version
  version="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$work/apps/xrio/package.json")"
  is_version "$version" || die "the command package has no version usable in an image tag"
  python3 -B "$work/infra/image/check-archive.py" "$@" --write-source "$dir/xrio-image-source.tar.xz" \
    "$partial" "$revision" "$version" || die "$image ($id) has no verified source bundle"
  rm -rf -- "$work"
  # The runner's own user in its container reads them, whatever the umask
  # here.
  chmod 0644 -- "$partial"
  chmod 0755 -- "$dir"
  # Under its name only once whole, so that a run never takes a part.
  mv -- "$partial" "$dir/xrio-image.tar"
  made=()
  echo "build.sh: $image ($id) passed check-image.sh of $revision and is saved as $dir/xrio-image.tar"
}

(($# >= 1)) || usage
case $1 in
  context) shift && context "$@" ;;
  image) shift && image "$@" ;;
  save) shift && save "$@" ;;
  *) usage ;;
esac
