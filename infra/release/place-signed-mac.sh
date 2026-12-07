#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Puts the signed macOS archive in place of the unsigned one among a
# release's gathered files, for the release workflow's job list:
#
#   place-signed-mac.sh <release> <name> <signed app>
#
# <release> is the folder gather-release.sh wrote, <name> the macOS
# archive's name there, as the job files gave it, and <signed app> the tar
# file of the signed app the job macos gave, already checked against the
# SHA-256 it gave. <name> is a macOS archive's name as release-names.sh
# gives it, and <release>/SHA256SUMS must name it and check against the
# gathered browser and compliance files as they are. browser/tools/pack.py --signed checks the signed app
# against the unsigned archive's and writes the signed archive, which then
# takes the unsigned one's name. Then it writes <release>/SHA256SUMS again,
# with the same names in order, so that the release list,
# the draft and the attestation are those of the signed archive. Nothing in
# <release> changes unless the signed archive was written whole.
set -euo pipefail

die() {
  echo "place-signed-mac.sh: $*" >&2
  exit 1
}

(($# == 3)) || die "usage: place-signed-mac.sh <release> <name> <signed app>"
release=$1
name=$2
signed=$3
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=release-names.sh
source "$here/release-names.sh"
[[ $name =~ $archive_name && ${BASH_REMATCH[2]} == darwin-* ]] || die "$name is not a macOS archive's name"
[[ -f $release/$name && ! -L $release/$name ]] || die "$release holds no archive $name"

# Each line as sha256sum --binary writes it, for the files release-files.sh
# gathered.
line='^[0-9a-f]{64} \*(.+)$'
names=()
while IFS= read -r entry; do
  [[ $entry =~ $line ]] || die "$release/SHA256SUMS holds a line sha256sum --binary does not write: $entry"
  names+=("${BASH_REMATCH[1]}")
done <"$release/SHA256SUMS"
listed=false
for archive in "${names[@]}"; do [[ $archive != "$name" ]] || listed=true; done
$listed || die "$release/SHA256SUMS does not name $name"
(cd "$release" && sha256sum --check --strict --quiet SHA256SUMS) || die "$release/SHA256SUMS does not check against its archives"

# Beside <release>, on the same file system, so that the archive is moved
# into place, not copied.
scratch=$(mktemp -d "$release.signing.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
python3 -I "$here/../../browser/tools/pack.py" --signed "$release/$name" "$signed" "$scratch/$name"
mv -f -- "$scratch/$name" "$release/$name"
(
  cd "$release"
  sha256sum --binary -- "${names[@]}" >SHA256SUMS
)
