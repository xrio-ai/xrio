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
# files that sources.txt no longer lists are removed. A Linux font set's
# files go to xrio_fonts/<set>/, laid out as its distribution lays them out
# (tools/linux-font-set.py), from its packages, from upstream, or from a
# file: beside sources.txt.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: fetch-fonts.sh OUT_DIR"
[[ -d $1 ]] || die "$1 is not a directory"
fonts=$1/xrio_fonts
cache=${XRIO_FONT_CACHE:-$HOME/.cache/xrio/fonts}
tools=(curl sha256sum tar unzip)
# A Linux font set's files come out of its distribution's packages.
if grep -q '\.deb ' "$browser_dir/fonts/sources.txt"; then tools+=(ar); fi
for tool in "${tools[@]}"; do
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

# The name tar is given to extract one member. bsdtar, macOS's tar, reads it
# as a pattern, so that a variable font's name such as Ubuntu[wdth,wght].ttf
# names another member, or none; escaped, it names itself. GNU tar takes the
# name as it is.
tar_reads_patterns=false
if [[ $(tar --version 2>/dev/null) == *bsdtar* ]]; then tar_reads_patterns=true; fi
tar_member() {
  if $tar_reads_patterns; then
    printf '%s\n' "$1" | sed 's/[][*?\\]/\\&/g'
  else
    printf '%s\n' "$1"
  fi
}

# Prints a file of a Debian package's data archive, which needs zstd when
# the package compresses its data with it, as Ubuntu's do.
deb_member() {
  local deb=$1 member listing data
  member=$(tar_member "$2")
  # The listing is read whole before grep takes its line: in a pipe, grep -m1
  # can end before ar has written all of it, and pipefail then fails the step.
  listing=$(ar t "$deb") || return 1
  data=$(grep -m1 '^data\.tar' <<<"$listing") || return 1
  case $data in
    data.tar.zst)
      command -v zstd >/dev/null || die "zstd not found, which $deb's data needs"
      ar p "$deb" "$data" | zstd -dcq | tar -xO "$member"
      ;;
    data.tar.xz) ar p "$deb" "$data" | tar -xJO "$member" ;;
    *) return 1 ;;
  esac
}

# Prints the cached copy of a file with this checksum, fetching it first.
cached() {
  local name=$1 sha256=$2 url=$3 member=$4 download part
  if [[ ! -f $cache/files/$sha256 ]]; then
    download=$cache/downloads/$(printf '%s' "$url" | sha256sum | cut -c1-32)
    if [[ $url == file:* ]]; then
      download=$browser_dir/fonts/${url#file:}
      [[ -f $download ]] || die "sources.txt names $url, which browser/fonts does not have"
    elif [[ ! -f $download ]]; then
      part=$(mktemp "$download.XXXXXX") || die "could not write to $cache/downloads"
      curl -fsSL --retry 3 -o "$part" "$url" || { rm -f "$part"; die "could not download $url"; }
      put_in_place "$part" "$download"
    fi
    part=$(mktemp "$cache/files/$sha256.XXXXXX") || die "could not write to $cache/files"
    case $member in
      "") cp "$download" "$part" || { rm -f "$part"; die "could not copy $download"; } ;;
      *) case $url in
        *.zip) unzip -p "$download" "$member" >"$part" ;;
        *.tar.gz) tar -xzOf "$download" "$(tar_member "$member")" >"$part" ;;
        *.deb) deb_member "$download" "$member" >"$part" ;;
        *) rm -f "$part"; die "sources.txt names a member of $url, which is not a .zip, .tar.gz or .deb" ;;
      esac || { rm -f "$part" "$download"; die "$url has no $member, or is not a valid archive; its download is removed"; } ;;
    esac
    # A download that does not hold the listed bytes is removed, so that the
    # next run fetches it again rather than failing on it for good.
    [[ $(sha256sum <"$part" | cut -d' ' -f1) == "$sha256" ]] || {
      rm -f "$part"
      [[ $url == file:* ]] || rm -f "$download"
      die "$name from $url${member:+ ($member)} does not have the checksum sources.txt gives; its download is removed"
    }
    chmod 644 "$part"
    put_in_place "$part" "$cache/files/$sha256"
  fi
  echo "$cache/files/$sha256"
}

# A file name, such as NotoSans[wdth,wght].ttf; or, in a Linux font set, a
# path of such names below the set's directory, such as
# ubuntu-26.04/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf.
file_name='[A-Za-z0-9][][A-Za-z0-9._,+-]*'
name_pattern="^($file_name|[a-z0-9][a-z0-9.-]*(/$file_name)+)\$"
# The names installed, one per line, kept in a file rather than an associative
# array, which macOS's Bash 3.2 does not have. No name holds a newline.
listed=$(mktemp) || die "could not create a temporary file"
trap 'rm -f "$listed"' EXIT
while read -r name sha256 url member || [[ -n ${name:-} ]]; do
  [[ -z $name || $name == \#* ]] && continue
  [[ $name =~ $name_pattern ]] || die "sources.txt lists '$name', which is not a file name or a font set's path"
  [[ $sha256 =~ ^[0-9a-f]{64}$ && ( $url == https://* || $url =~ ^file:$file_name$ ) ]] ||
    die "sources.txt has a malformed line for $name"
  printf '%s\n' "$name" >>"$listed"
  file=$(cached "$name" "$sha256" "$url" "${member:-}")
  # Only a changed file is written, so its modification time says when the
  # font last changed.
  if ! cmp -s "$file" "$fonts/$name"; then
    mkdir -p "$(dirname "$fonts/$name")"
    cp "$file" "$fonts/$name"
  fi
done <"$browser_dir/fonts/sources.txt"
LC_ALL=C sort -u -o "$listed" "$listed" || die "could not sort the names sources.txt lists"
installed=''
while IFS= read -r -d '' path; do
  name=${path#"$fonts"/}
  # No name the list allows holds a newline, so a file whose name does is
  # unlisted; every other name is one line of what comm compares below.
  if [[ $name == *$'\n'* ]]; then rm -f "$path"; else installed+=$name$'\n'; fi
done < <(find "$fonts" -mindepth 1 \( -type f -o -type l \) -print0)
unlisted=$(LC_ALL=C sort <<<"$installed" | LC_ALL=C comm -13 "$listed" -) ||
  die "could not compare $fonts with sources.txt"
while IFS= read -r name; do
  if [[ -n $name ]]; then rm -f "$fonts/$name"; fi
done <<<"$unlisted"
# What removing unlisted files emptied goes too.
find "$fonts" -mindepth 1 -type d -empty -delete
echo "== installed $(wc -l <"$listed" | tr -d ' ') font and license files in $fonts"
