#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Check a gathered or downloaded release's browser and compliance files.
set -euo pipefail

die() {
  echo "check-release-compliance.sh: $*" >&2
  exit 1
}

(($# == 2 || $# == 3)) || die "usage: check-release-compliance.sh <folder> <version> [<verified source SHA-256>]"
folder=$1
version=$2
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=release-names.sh
source "$here/release-names.sh"
[[ $version =~ ^${version_number}$ ]] || die "$version is not a version of four numbers"
[[ -d $folder ]] || die "$folder is not a folder"
[[ -f $folder/SHA256SUMS && ! -L $folder/SHA256SUMS ]] || die "$folder holds no SHA256SUMS"

shopt -s nullglob
archives=()
expected=()
held=()
for file in "$folder"/*; do
  name=${file##*/}
  if [[ $name =~ $archive_name ]]; then
    [[ ${BASH_REMATCH[1]} == "$version" ]] || die "$name is of another version than $version"
    archives+=("$name")
    expected+=("$name" "${name%.tar.xz}.notices.html" "${name%.tar.xz}.spdx.json")
  elif [[ ! $name =~ $license_name && ! $name =~ $source_part_name ]]; then
    continue
  fi
  [[ -f $file && ! -L $file && -s $file ]] || die "$name is not a nonempty regular file"
  held+=("$name")
done
((${#archives[@]} > 0)) || die "$folder holds no browser archive"
source_part_lines=$(release_source_parts "$folder" "$version") || exit 1
mapfile -t source_parts <<<"$source_part_lines"
expected+=("${source_parts[@]}")
required=$(printf '%s\n' "${expected[@]}" | LC_ALL=C sort)
present=$(printf '%s\n' "${held[@]}" | LC_ALL=C sort)
[[ $present == "$required" ]] || die "the release holds missing or unexpected browser or compliance files"
summed=$(sed -E 's/^[0-9a-f]{64} [ *]//' "$folder/SHA256SUMS" | LC_ALL=C sort)
[[ $summed == "$required" ]] || die "SHA256SUMS does not name each browser and compliance file once"
(cd "$folder" && sha256sum --check --strict --quiet SHA256SUMS) || die "a browser or compliance file does not match SHA256SUMS"

# A private rehearsal has no attestation. Compare with the source checksum
# made on the build host, supplied separately from the downloaded files.
if (($# == 3)); then verify_source_checksum "$folder" "$3" "${source_parts[@]}" || exit 1; fi

for archive in "${archives[@]}"; do
  fields=$(python3 -I "$here/read-browser-archive.py" "$folder/$archive") || exit 1
  { read -r built_version && read -r _ && read -r notices_hash && read -r spdx_hash; } <<<"$fields"
  [[ $built_version == "$version" ]] || die "$archive holds a build of version $built_version, expected $version"
  (
    cd "$folder"
    printf '%s  %s\n' "$notices_hash" "${archive%.tar.xz}.notices.html" "$spdx_hash" "${archive%.tar.xz}.spdx.json" |
      sha256sum --check --strict --quiet
  ) || die "the notices or SPDX document beside $archive differs from the archive"
done

# The tar and XZ endings tell a missing final part from a complete archive.
(cd "$folder" && cat -- "${source_parts[@]}") |
  python3 -B "$here/../../browser/tools/source-archive.py" check /dev/stdin ||
  die "the Corresponding Source parts do not make a verified archive"
