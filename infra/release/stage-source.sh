#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Verify the source against the release builds, then stage its release parts.
# Use the same repository snapshot that the builds recorded.
set -euo pipefail

die() {
  echo "stage-source.sh: $*" >&2
  exit 1
}

(($# >= 4)) || die "usage: stage-source.sh <release folder> <repository> <chromium src> <build folder>..."
unset CDPATH
[[ -d $1 && ! -L $1 ]] || die "$1 is not a release folder"
folder=$(cd "$1" && pwd)
repository=$2
src=$3
shift 3
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=release-names.sh
source "$here/release-names.sh"
version=$(<"$repository/browser/chromium_version.txt")
[[ $version =~ ^${version_number}$ ]] || die "$version is not a version of four numbers"
prefix=xrio-browser-$version.source
shopt -s nullglob
existing=("$folder/$prefix.tar.xz.part"* "$folder/$prefix.sha256")
for file in "${existing[@]}"; do
  [[ ! -e $file && ! -L $file ]] || die "$file exists already"
done

scratch=$(mktemp -d "$folder/.source.XXXXXX")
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
  ln -T -- "$part" "$target"
  published+=("$target")
done
# Gather takes the checksum as a build record. It stays off the draft.
ln -T -- "$scratch/sha256" "$folder/$prefix.sha256"
published+=("$folder/$prefix.sha256")
printf 'Staged %s Corresponding Source part(s) for %s\n' "$number" "$version"
