#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Builds Xrio Browser for a release and packs it in the same run, from an
# output directory the run makes, so that the archive holds only what this
# build made, from the checkout as it built it:
#
#   browser/tools/release-build.sh [--location-database] [--target-os win] CHROMIUM_SRC FOLDER
#
# Run it from the copy of this repository the release is made from, on the
# machine whose system the build is for: Linux, or macOS on Apple silicon,
# with what build.sh and pack.py need on PATH. With --target-os win, it
# builds for Windows x64 instead, cross-compiled on Linux x64 alone, as
# build.sh --target-os win is, with Microsoft's toolchain in the folder
# XRIO_WIN_TOOLCHAIN names; its platform is win32-x64, as Node names
# Windows x64, which an Engine on Windows looks for in the release list. It
# builds chrome of the release variant with build.sh --out into
# CHROMIUM_SRC/out/release-<run>, a folder it makes, packs it with pack.py
# in that folder, so that a pack ended halfway leaves nothing in FOLDER,
# moves the archive into FOLDER, which it makes if it does not exist, as
# xrio-browser-<version>-<platform>.tar.xz, and writes beside the archive its
# record, xrio-browser-<version>-<platform>.record.json, which
# infra/release/release-files.sh reads as it gathers a release's files:
# - archive and sha256: the archive's name and SHA-256;
# - run: the run, after which its output directory is named;
# - outputMade, buildStarted, buildEnded, packStarted and packEnded: when it
#   made that folder, built and packed, in UTC, to the second;
# - chromeBuild: build.sh's record of the build, XRIO_CHROME_BUILD.txt, as
#   pack.py packed it;
# - locationDatabase: the SHA-256 of the location database it put in FOLDER,
#   or nothing.
# The output directory stays with the build's Corresponding Source manifest
# and the generated source captured for its platform.
#
# Everything it puts in FOLDER, and beside it, is first copied there under a
# fixed hidden name, .<name>.partial, the record written last from the
# copied archive; then each is renamed to its own name, the record last. So
# a copy or a write that fails, as for space, leaves hidden files alone, no
# archive, record or database the run refuses, and the same command runs
# again, removing those hidden files first. A rename within one folder
# writes none of the file's data: one that fails all the same, as when
# FOLDER's permissions change during the run or its file system is full to
# the last block, leaves what was renamed before it.
#
# The run is the scope XRIO_BUILD_UNIT names, which the build server's build
# wrapper sets for each build it runs: there, the wrapper starts this script
# as it starts build.sh, and runs it once in its scope. Where nothing sets
# it, as on a Mac, the run is named by the time it started and its process.
# The wrapper runs a build again in the same scope when the memory limit
# ended it, and so this script: a run goes on in an output directory that
# names it and FOLDER, and that it made, which still holds only what this
# run built. Any other output directory of that name is refused, and so is
# an archive or a record already in FOLDER.
#
# With --location-database, it first downloads the newest DB-IP Lite City
# with packages/engine/tools/fetch-location-database.sh into its output
# directory, before it builds, so that a failed download leaves nothing in
# FOLDER. Once the archive is packed, it puts DB-IP's file, as DB-IP
# publishes it, in FOLDER as dbip-city-lite.mmdb.gz, which the release lists
# beside its build, and the database unpacked beside FOLDER, as FOLDER.mmdb,
# for the release's checks, which name it in XRIO_LOCATION_DATABASE. FOLDER
# must hold no database before it, and FOLDER.mmdb, where it exists, must be
# a regular file, which the database replaces. On the build server, FOLDER
# is the release's own, ~/xrio/ci/releases/<tag>, for a Linux and a Windows
# build alike, each from the commit the release is made from; a macOS
# build's run names a folder of the Mac's and takes no database, and its
# archive and record are copied into the release's folder.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"
tools=$browser_dir/tools
repo=$(cd "$browser_dir/.." && pwd)

usage="usage: release-build.sh [--location-database] [--target-os win] CHROMIUM_SRC FOLDER"
fetch_database=false
target_os=
while (($# > 0)); do
  case $1 in
    --location-database) fetch_database=true ;;
    --target-os)
      (($# >= 2)) || die "$usage"
      [[ $2 == win ]] || die "--target-os takes win alone, a Windows release cross-compiled on Linux x64: not '$2'"
      target_os=win
      shift
      ;;
    *) break ;;
  esac
  shift
done
(($# == 2)) || die "$usage"
src=$(chromium_src "$1")
# Absolute, so that no command reads it as an option, and without its
# trailing slashes, ending in a folder's own name, so that FOLDER.mmdb lies
# beside it.
[[ -n $2 ]] || die "FOLDER is empty: name the folder the release's files go in"
folder=$2
[[ $folder == /* ]] || folder=$PWD/$folder
folder=${folder%"${folder##*[!/]}"}
case ${folder##*/} in
  "" | . | ..) die "$2 does not end in a folder's own name: name the release's folder itself, not . or .." ;;
esac

case $target_os-$(uname -s)-$(uname -m) in
  -Linux-x86_64) platform=linux-x64 ;;
  -Linux-aarch64) platform=linux-arm64 ;;
  -Darwin-arm64) platform=darwin-arm64 ;;
  win-Linux-x86_64) platform=win32-x64 ;;
  win-*) die "no Windows release is built on $(uname -s) $(uname -m): only on Linux x64" ;;
  *) die "no release is built on $(uname -s) $(uname -m): only on Linux, or macOS on Apple silicon" ;;
esac
target=()
if [[ -n $target_os ]]; then target=(--target-os "$target_os"); fi
version=$(pinned_version)
name=xrio-browser-$version-$platform
archive=$folder/$name.tar.xz
record=$folder/$name.record.json
run=${XRIO_BUILD_UNIT:-local-$(date -u +%Y%m%dT%H%M%SZ)-$$}
folder_name "$run" || die "the run's name '$run' is not a folder's name"
output_name=release-$run
output=$src/out/$output_name
marker=$output/XRIO_RELEASE_BUILD.txt
download=$output/location-database
# The hidden names each file is copied under, beside its own name.
staged_archive=$folder/.$name.tar.xz.partial
staged_record=$folder/.$name.record.json.partial
staged_compressed=$folder/.dbip-city-lite.mmdb.gz.partial
staged_database=${folder%/*}/.${folder##*/}.mmdb.partial

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Everything that would refuse the run once built, refused before it makes
# anything.
for file in "$archive" "$record"; do
  [[ ! -e $file && ! -L $file ]] || die "$file exists already: a release's folder holds one build for each platform"
done
if $fetch_database; then
  for file in "$folder"/*.mmdb.gz; do
    [[ ! -e $file && ! -L $file ]] || die "$folder holds a location database already, $file"
  done
  # mv would put the database inside a folder or a link's target there,
  # and the release's checks would name no database.
  [[ ! -e $folder.mmdb && ! -L $folder.mmdb ]] || [[ -f $folder.mmdb && ! -L $folder.mmdb ]] ||
    die "$folder.mmdb exists and is not a regular file: the unpacked database is written there"
fi

if [[ -e $output || -L $output ]]; then
  [[ -f $marker && $(sed -n 's/^run //p' "$marker") == "$run" && $(sed -n 's/^folder //p' "$marker") == "$folder" ]] ||
    die "$output exists, and this run did not make it for $folder: a release is built in a folder of its own"
  made=$(sed -n 's/^made //p' "$marker")
  echo "== $(now) the run $run goes on in $output, which it made at $made"
else
  mkdir -p "$src/out"
  mkdir "$output"
  made=$(now)
  printf 'run %s\nfolder %s\nmade %s\n' "$run" "$folder" "$made" >"$marker"
fi

if $fetch_database; then
  bash "$repo/packages/engine/tools/fetch-location-database.sh" \
    --download "$download/dbip-city-lite.mmdb.gz" "$download/dbip-city-lite.mmdb"
fi
mkdir -p "$folder"

build_started=$(now)
"$tools/build.sh" --source-manifest ${target[@]+"${target[@]}"} --out "$output_name" "$src" release chrome
build_ended=$(now)

pack_started=$(now)
# pack.py never writes over an archive, so one a pack this run ended left
# whole goes first.
rm -f "$output/$name.tar.xz"
python3 -B "$tools/pack.py" --require-inventory "$src" "$repo" "$output" "$output/$name.tar.xz"
pack_ended=$(now)

# What can fail for space, each file copied under its hidden name and the
# record written, before any rename. What an earlier run left under those
# names goes first.
rm -f -- "$staged_archive" "$staged_record" "$staged_compressed" "$staged_database"
mv "$output/$name.tar.xz" "$staged_archive"
staged=
if $fetch_database; then
  mv "$download/dbip-city-lite.mmdb" "$staged_database"
  mv "$download/dbip-city-lite.mmdb.gz" "$staged_compressed"
  staged=$staged_compressed
fi

# The record is made new, never written over; its text is JSON that Python
# writes, whatever the build's record holds. It gives the archive's own
# name, and the SHA-256 of the files as copied.
python3 -B - "$staged_archive" "$name.tar.xz" "$staged_record" "$output/XRIO_CHROME_BUILD.txt" "$staged" "$run" \
  "$made" "$build_started" "$build_ended" "$pack_started" "$pack_ended" <<'EOF'
import hashlib, json, pathlib, sys

archive, name, record, chrome_build, database, run, *times = sys.argv[1:]


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


fields = {"archive": name, "sha256": sha256(archive), "run": run}
fields.update(zip(("outputMade", "buildStarted", "buildEnded", "packStarted", "packEnded"), times))
fields["chromeBuild"] = pathlib.Path(chrome_build).read_text()
fields["locationDatabase"] = sha256(database) if database else ""
with open(record, "x") as file:
    json.dump(fields, file, indent=2)
    file.write("\n")
EOF

# Then the renames, the record last.
if $fetch_database; then
  mv -f "$staged_database" "$folder.mmdb"
  mv "$staged_compressed" "$folder/dbip-city-lite.mmdb.gz"
fi
mv "$staged_archive" "$archive"
mv "$staged_record" "$record"
echo "== $(now) packed $archive, recorded in $record"
