#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# On the Linux build host, verify the source against the builds and stage its release parts.
# Use the same repository snapshot that the builds recorded.
set -euo pipefail

die() {
  echo "stage-source.sh: $*" >&2
  exit 1
}

(($# >= 4)) || die "usage: stage-source.sh <release folder> <repository> <chromium src> <build folder>..."
unset CDPATH
[[ -d $1 && ! -L $1 ]] || die "$1 is not a release folder"
folder=$(cd "$1" && pwd -P)
repository=$2
src=$3
shift 3
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=release-names.sh
source "$here/release-names.sh"
version=$(<"$repository/browser/chromium_version.txt")
[[ $version =~ ^${version_number}$ ]] || die "$version is not a version of four numbers"
prefix=xrio-browser-$version.source
checksum_path=$folder/$prefix.sha256
exec {release_lock}<"$folder"
flock -xn "$release_lock" || die "another source stage holds $folder"
shopt -s nullglob
scratch=$folder.source-staging
# Unpublished hard links would keep the split bytes allocated after scratch
# is removed. Match the link to its split file before reclaiming it.
if [[ ! -e $checksum_path && ! -L $checksum_path && ! -L $scratch ]]; then
  number=0
  for part in "$scratch"/part*; do
    number=$((number + 1))
    target=$folder/$prefix.tar.xz.part$number
    if [[ -f $part && ! -L $part && ! -L $target && $part -ef $target ]]; then
      rm -- "$target"
    fi
  done
fi
rm -rf -- "$scratch"
[[ ! -e $checksum_path && ! -L $checksum_path ]] || die "$checksum_path exists already"

mkdir -m 700 -- "$scratch"
published=()
cleanup() {
  local status=$?
  if ((status != 0 && ${#published[@]} > 0)); then rm -f -- "${published[@]}"; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

builds=()
for build in "$@"; do builds+=(--build "$build"); done
archive=$scratch/source.tar.xz
python3 -B "$repository/browser/tools/source-archive.py" pack "$archive" "$src" "${builds[@]}"
checksum=$(sha256sum <"$archive")
printf '%s\n' "${checksum%% *}" >"$scratch/sha256"
# Both the release asset's 2 GiB limit and XZ's single stream matter. Split
# the verified bytes without compressing the parts again.
split -b 1992294400 -a 6 "$archive" "$scratch/part"
number=0
for part in "$scratch"/part*; do
  number=$((number + 1))
  target=$folder/$prefix.tar.xz.part$number
  if [[ -e $target || -L $target ]]; then
    # Keep an existing part only if it matches the verified bytes.
    [[ -f $target && ! -L $target ]] || die "$target is not a regular file"
    cmp -s -- "$part" "$target" ||
      die "$target differs from the verified source part"
  else
    ln -T -- "$part" "$target"
    published+=("$target")
  fi
done
staged_part_lines=$(release_source_parts "$folder" "$version") || exit 1
mapfile -t staged_parts <<<"$staged_part_lines"
((${#staged_parts[@]} == number)) || die "$folder holds unexpected source parts"
# Gather takes the checksum as a build record. It stays off the draft.
ln -T -- "$scratch/sha256" "$checksum_path"
published+=("$checksum_path")
printf 'Staged %s Corresponding Source part(s) for %s\n' "$number" "$version"
