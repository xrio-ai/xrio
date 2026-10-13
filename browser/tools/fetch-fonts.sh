#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Installs the open fonts that Sessions present, and their licenses, into a
# build's output directory, as browser/fonts/sources.txt lists them.
#
#   browser/tools/fetch-fonts.sh OUT_DIR
#
# Each file is checked against its SHA-256 before it is installed, so a
# changed download stops the build instead of changing the browser.
# Downloads and checked files are kept in XRIO_FONT_CACHE, by default
# ~/.cache/xrio/fonts, so later builds download nothing. The fonts go to
# OUT_DIR/xrio_fonts, where the browser looks for them beside its executable;
# files that sources.txt no longer lists are removed.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: fetch-fonts.sh OUT_DIR"
[[ -d $1 ]] || die "$1 is not a directory"
fonts=$1/xrio_fonts
cache=${XRIO_FONT_CACHE:-$HOME/.cache/xrio/fonts}
for tool in curl sha256sum tar unzip; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
mkdir -p "$cache/downloads" "$cache/files" "$fonts"

# Puts a finished temporary file in place under its name, unless another run
# put its own there first, and removes it. Each run writes a temporary file of
# its own, so that two builds filling the cache at once never write one file;
# whichever finishes first is kept, and both hold the same bytes.
put_in_place() {
  ln "$1" "$2" 2>/dev/null || [[ -f $2 ]] || { rm -f "$1"; die "could not write $2"; }
  rm -f "$1"
}

# Prints the cached copy of a file with this checksum, fetching it first.
cached() {
  local name=$1 sha256=$2 url=$3 member=$4 download part
  if [[ ! -f $cache/files/$sha256 ]]; then
    download=$cache/downloads/$(printf '%s' "$url" | sha256sum | cut -c1-32)
    if [[ ! -f $download ]]; then
      part=$(mktemp "$download.XXXXXX") || die "could not write to $cache/downloads"
      curl -fsSL --retry 3 -o "$part" "$url" || { rm -f "$part"; die "could not download $url"; }
      put_in_place "$part" "$download"
    fi
    part=$(mktemp "$cache/files/$sha256.XXXXXX") || die "could not write to $cache/files"
    case $member in
      "") cp "$download" "$part" || { rm -f "$part"; die "could not copy $download"; } ;;
      *) case $url in
        *.zip) unzip -p "$download" "$member" >"$part" ;;
        *.tar.gz) tar -xzOf "$download" "$member" >"$part" ;;
        *) rm -f "$part"; die "sources.txt names a member of $url, which is not a .zip or .tar.gz" ;;
      esac || { rm -f "$part" "$download"; die "$url has no $member, or is not a valid archive; its download is removed"; } ;;
    esac
    # A download that does not hold the listed bytes is removed, so that the
    # next run fetches it again rather than failing on it for good.
    [[ $(sha256sum <"$part" | cut -d' ' -f1) == "$sha256" ]] || {
      rm -f "$part" "$download"
      die "$name from $url${member:+ ($member)} does not have the checksum sources.txt gives; its download is removed"
    }
    chmod 644 "$part"
    put_in_place "$part" "$cache/files/$sha256"
  fi
  echo "$cache/files/$sha256"
}

# A file name, such as NotoSans[wdth,wght].ttf, never a path.
file_name='^[A-Za-z0-9][][A-Za-z0-9._,-]*$'
declare -A listed=()
while read -r name sha256 url member || [[ -n ${name:-} ]]; do
  [[ -z $name || $name == \#* ]] && continue
  [[ $name =~ $file_name ]] || die "sources.txt lists '$name', which is not a plain file name"
  [[ $sha256 =~ ^[0-9a-f]{64}$ && $url == https://* ]] || die "sources.txt has a malformed line for $name"
  listed[$name]=1
  file=$(cached "$name" "$sha256" "$url" "${member:-}")
  # Only a changed file is written, so its modification time says when the
  # font last changed.
  cmp -s "$file" "$fonts/$name" || cp "$file" "$fonts/$name"
done <"$browser_dir/fonts/sources.txt"
for installed in "$fonts"/* "$fonts"/.[!.]*; do
  [[ -e $installed ]] || continue
  [[ -n ${listed[${installed##*/}]:-} ]] || rm -rf "$installed"
done
echo "== installed ${#listed[@]} font and license files in $fonts"
