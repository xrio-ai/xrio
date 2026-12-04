#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Downloads DB-IP Lite City, the location database Xrio uses by default, for
# development, tests and each release. The Engine itself never downloads it.
#
# Usage: fetch-location-database.sh [--download <file.mmdb.gz>] [file]
#
# The file is, if not given, xrio/dbip-city-lite.mmdb in the system's folder
# for an application's caches, where the xrio command looks by default:
# ~/Library/Caches on macOS; on Linux $XDG_CACHE_HOME, or ~/.cache when that
# is unset, empty or relative, which the XDG Base Directory Specification
# says to ignore. An existing file is replaced only once the new one has
# downloaded whole. Tests that use the database find it through
# XRIO_LOCATION_DATABASE.
#
# With --download, the file DB-IP publishes, compressed with gzip, is also
# kept as it came, at the path given, replaced the same way: a release lists
# that file beside its build of Xrio Browser, with its SHA-256, so that it
# can be checked against DB-IP's own (scripts/write-release-list.ts). It must
# name a file other than the database, and no folder.
#
# Neither path may hold a `.` or `..` folder: both are taken as written. Nor
# may a relative one start with `-`, which the commands the script runs would
# read as an option: write such a path from `/`.
#
# A folder it makes for either file is this user's alone, as the xrio
# command makes its own, whatever the umask or a default ACL of the folder
# above it: `xrio browser update` refuses a database's folder that others
# may write in. A folder already there is left as it is.
#
# DB-IP publishes the database each month at https://db-ip.com under the
# Creative Commons Attribution 4.0 International License.
set -euo pipefail
# A relative folder is the working directory's, whatever the caller's shell searches.
unset CDPATH

die() {
  echo "error: $*" >&2
  exit 1
}

if [[ $(uname -s) == Darwin ]]; then
  cache=$HOME/Library/Caches
elif [[ ${XDG_CACHE_HOME:-} == /* ]]; then
  cache=$XDG_CACHE_HOME
else
  cache=$HOME/.cache
fi
download=
if [[ ${1:-} == --download ]]; then
  [[ -n ${2:-} ]] || die "--download needs a file"
  download=$2
  shift 2
fi
(($# <= 1)) || die "usage: fetch-location-database.sh [--download <file.mmdb.gz>] [file]"
file=${1:-$cache/xrio/dbip-city-lite.mmdb}
# After a folder that does not exist yet, a `..` names a file only once `mkdir -p` has made that folder, so the checks
# below could not tell which file such a path names before it is made.
for path in "$file" ${download:+"$download"}; do
  if [[ /$path/ == */./* || /$path/ == */../* ]]; then
    die "$path holds a . or .. folder: write the path without one"
  fi
  # `mktemp`, `mv` and `du` would read it as an option, and `cd` a folder named `-` as the one it was in before.
  [[ $path != -* ]] || die "$path starts with -, which the commands this script runs read as an option: write it from /"
done
[[ ! -d $file ]] || die "$file is a folder: name the database's file"

# Sets `parent` to the folder that holds `$1`, as `dirname` names it, from the path's text alone: a command
# substitution, as `$(dirname ...)`, would drop the trailing newlines of the folder's name.
parent_of() {
  local path=$1
  # Without its trailing slashes, then its last name, then the slashes before that name.
  path=${path%"${path##*[!/]}"}
  if [[ -z $path ]]; then
    parent=/
  elif [[ $path != */* ]]; then
    parent=.
  else
    path=${path%/*}
    path=${path%"${path##*[!/]}"}
    parent=${path:-/}
  fi
}

# Sets `name` to the last name in `$1`, as `basename` names it, from the path's text alone, as `parent_of` reads it.
name_of() {
  local path=${1%"${1##*[!/]}"}
  name=${path##*/}
}

# Sets `at` to the absolute path `$1` names: the folders of it that exist with
# their links resolved, as the system follows them, and the rest as written,
# which holds no `.` or `..` and no link to follow. Every name is read as the
# path's text has it, trailing newlines included, so that it is the path the
# script makes; a variable, and not printed, since a command substitution
# would drop the newlines a name ends in.
resolved() {
  local head=$1 tail='' parent name folder
  parent_of "$head"
  until [[ -d $parent ]]; do
    name_of "$head"
    tail=/$name$tail
    head=$parent
    parent_of "$head"
  done
  name_of "$head"
  # The `x` after pwd's own newline keeps the newlines a folder's name ends in from the command substitution.
  folder=$(cd -P -- "$parent" >/dev/null && pwd -P && printf x) || return 1
  folder=${folder%?x}
  at=${folder%/}/$name$tail
}

if [[ -n $download ]]; then
  [[ ! -d $download ]] || die "--download names a folder: name the file to keep"
  resolved "$download" || die "cannot tell where --download's file is"
  kept_at=$at
  resolved "$file" || die "cannot tell where $file is"
  file_at=$at
  # The database is moved into place last, so one path for both would keep the database alone; and a file kept
  # inside the database's path would make that path a folder.
  if [[ $kept_at == "$file_at" || $download -ef $file ]]; then
    die "--download names the database's own file: name another"
  fi
  [[ $kept_at != "$file_at"/* ]] || die "--download names a file inside the database's own path: name another"
  # And the database inside the kept file's path would make that path a folder, which the kept file then goes into.
  [[ $file_at != "$kept_at"/* ]] || die "the database's path is inside --download's own path: name another"
fi
# Makes the folder `$1` and any folder above it that is missing, each this user's alone: one at a time, from the top,
# with `mkdir -m 700`, whose mode holds whatever the umask, and whatever a default ACL of the folder above would give.
# A umask alone does not hold under such an ACL, which the system applies in its place. On Linux, under a folder with
# the setgid bit, the system gives a folder made there that bit too, mode 2700, as it does one the xrio command makes
# there: the bit gives the group nothing, since the mode gives the group no permission, and `xrio browser update` sets
# 700 itself.
make_folder() {
  # Its own `parent`, which `parent_of` sets, so that a caller's is left as it was.
  local folder=$1 missing=() each parent why
  until [[ -d $folder ]]; do
    missing=("$folder" ${missing[@]+"${missing[@]}"})
    parent_of "$folder"
    folder=$parent
  done
  for each in ${missing[@]+"${missing[@]}"}; do
    # One made meanwhile by another process is left as it is, as one already there; otherwise mkdir's reason is told.
    if ! why=$(mkdir -m 700 -- "$each" 2>&1) && [[ ! -d $each ]]; then
      die "cannot make the folder $each: ${why#mkdir: }"
    fi
  done
}

parent_of "$file"
directory=$parent
make_folder "$directory"

# Downloaded next to the file, so that moving it into place is atomic.
partial=$(mktemp "$directory/.dbip-city-lite.XXXXXX")
kept=
trap 'rm -f "$partial" "$partial.gz" ${kept:+"$kept"}' EXIT

year=$(date -u +%Y)
month=$((10#$(date -u +%m)))
# This month's database, or last month's while this month's is not out yet:
# DB-IP answers 404 until then.
for attempt in 0 1; do
  if ((month - attempt == 0)); then
    edition=$(printf "%04d-12" $((year - 1)))
  else
    edition=$(printf "%04d-%02d" "$year" $((month - attempt)))
  fi
  url="https://download.db-ip.com/free/dbip-city-lite-$edition.mmdb.gz"
  status=$(curl --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
    --output "$partial.gz" --write-out '%{http_code}' "$url") || die "could not download $url"
  case $status in
    200) break ;;
    404) [[ $attempt == 0 ]] || die "neither this month's nor last month's database is published" ;;
    *) die "$url answered $status" ;;
  esac
done

# gzip checks its own checksum, so a download cut short fails here.
gzip --decompress --stdout "$partial.gz" >"$partial" || die "the download from $url is damaged"
chmod 644 "$partial"
if [[ -n $download ]]; then
  parent_of "$download"
  make_folder "$parent"
  # Copied next to its place first, so that moving it there is atomic too.
  kept=$(mktemp "$parent/.dbip-city-lite.XXXXXX")
  if ! { cp "$partial.gz" "$kept" && chmod 644 "$kept" && mv -f "$kept" "$download"; }; then
    die "could not keep the download at $download"
  fi
  kept=
fi
mv -f "$partial" "$file"

echo "Saved DB-IP Lite City $edition to $file ($(du -h "$file" | cut -f1 | tr -d ' '))."
[[ -z $download ]] || echo "Kept the file DB-IP publishes, as it came, at $download."
echo "IP geolocation by DB-IP (https://db-ip.com), licensed under CC BY 4.0."
echo "Run the tests that use it with: XRIO_LOCATION_DATABASE=$file"
