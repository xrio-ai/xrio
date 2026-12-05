#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gathers the files of a release of one build of Xrio Browser, as the release
# workflow uploads them, from the folder a maintainer packed them into:
#
#   release-files.sh <repository> <version> <folder> <out> <notes>
#
# <folder> holds:
# - the build's archives, one per platform, each made by
#   browser/tools/pack.py and named xrio-browser-<version>-<platform>.tar.xz;
# - the location database the build's release is tested with, one .mmdb.gz,
#   as DB-IP publishes it, named with letters, digits, dots, dashes and
#   underscores, and not starting with a dot;
# - a file named security that says `yes` or `no`: whether the build fixes a
#   security issue, as each weekly Chromium update does, which the release
#   list tells each Engine.
# Each archive and the database is copied once into <out>, a folder that
# must not exist, and every check reads the copy, so that a file replaced in
# <folder> meanwhile cannot pair one file's checks with another's bytes.
#
# It refuses, with the reason:
# - anything in <folder> but those files, a folder or a link among them, so
#   that each name it gives a file is one check-draft.sh allows a draft
#   (release-names.sh);
# - no archive, or an archive of a version other than <version>;
# - an archive whose xrio-build.json names a version other than its name's,
#   or inputs other than <repository>'s browser/, as browser-inputs.sh hashes
#   them, so that a release's archives are those of the commit it is made
#   from;
# - no location database, or more than one;
# - no security file, or one that says anything but yes or no.
#
# Then it writes <out>/SHA256SUMS, each archive's SHA-256 and name, in the
# form `sha256sum --check` reads; copies the location database's credit,
# <repository>'s apps/xrio/LOCATION_DATABASE_NOTICE.txt, beside the
# database, whose license, CC BY 4.0, asks for it wherever the database
# ships; writes the release's text to <notes>, a file that must not exist,
# with the credit's line and how to check the archives; and prints, one per
# line, the arguments write-release-list.ts takes for the build: --security
# and its value, --location-database and its copy, and each archive as
# <platform>=<its copy>.
set -euo pipefail

die() {
  echo "release-files.sh: $*" >&2
  exit 1
}

(($# == 5)) || die "usage: release-files.sh <repository> <version> <folder> <out> <notes>"
repository=$1
version=$2
folder=$3
out=$4
notes=$5
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=release-names.sh
source "$here/release-names.sh"
notice=$repository/apps/xrio/$notice_name

[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$version is not a version of four numbers"
[[ -d $folder && ! -L $folder ]] || die "$folder is not a folder"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new folder"
[[ ! -e $notes && ! -L $notes ]] || die "$notes exists already: name a new file"
# The line DB-IP's terms ask a user of the database to show, as the notice gives it.
credit=$(grep -m1 '^IP Geolocation by DB-IP' "$notice") || die "$notice gives no line of DB-IP's credit"
inputs=$(bash "$here/../ci-runner/browser-inputs.sh" "$repository") || die "the browser inputs of $repository cannot be hashed"

mkdir "$out"
shopt -s nullglob dotglob
entries=("$folder"/*)
shopt -u nullglob dotglob

archives=()
databases=()
security=
for entry in "${entries[@]}"; do
  name=${entry##*/}
  [[ -f $entry && ! -L $entry ]] || die "$name is not a regular file"
  if [[ $name == security ]]; then
    security=$(<"$entry")
    [[ $security == yes || $security == no ]] || die "security says neither yes nor no"
    continue
  elif [[ $name =~ $archive_name && ${BASH_REMATCH[1]} == "$version" ]]; then
    archives+=("$name=${BASH_REMATCH[2]}")
  elif [[ $name =~ $database_name ]]; then
    databases+=("$name")
  else
    die "$name is neither an archive of $version named xrio-browser-$version-<platform>.tar.xz, a location database (.mmdb.gz) named with letters, digits, dots, dashes and underscores and not starting with a dot, nor the file security"
  fi
  cp -- "$entry" "$out/$name"
done
((${#archives[@]} > 0)) || die "$folder holds no archive named xrio-browser-$version-<platform>.tar.xz"
((${#databases[@]} == 1)) || die "$folder holds ${#databases[@]} location databases (.mmdb.gz), not one"
[[ -n $security ]] || die "$folder holds no file security that says yes or no"

for archive in "${archives[@]}"; do
  name=${archive%=*}
  build_file=$(tar -xJOf "$out/$name" xrio-build.json 2>/dev/null) || die "$name has no xrio-build.json at its top"
  # The build file is JSON that pack.py writes; node reads it strictly, and
  # prints its two fields on two lines, or fails on any other shape.
  fields=$(node -e '
    const file = JSON.parse(process.argv[1])
    if (typeof file.version !== "string" || typeof file.inputs !== "string") process.exit(1)
    console.log(file.version)
    console.log(file.inputs)
  ' "$build_file") || die "$name's xrio-build.json does not give a version and inputs"
  { read -r built_version && read -r built_inputs; } <<<"$fields"
  [[ $built_version == "$version" ]] || die "$name holds a build of version $built_version, not $version as named"
  [[ $built_inputs == "$inputs" ]] ||
    die "$name was built from the inputs $built_inputs, not $repository's browser/, $inputs: pack the build of this commit"
done

(
  cd "$out"
  names=()
  for archive in "${archives[@]}"; do names+=("${archive%=*}"); done
  sha256sum --binary -- "${names[@]}" >SHA256SUMS
)
cp -- "$notice" "$out/$notice_name"
{
  echo "Xrio Browser $version, one archive per platform."
  echo
  echo "Each archive's SHA-256 is in SHA256SUMS. In the folder they were downloaded to, \`sha256sum --check --ignore-missing SHA256SUMS\` checks them."
  echo
  echo "The location database the release is tested with, ${databases[0]}, is DB-IP Lite City, unchanged from the file DB-IP publishes. $credit. It is licensed under CC BY 4.0, as $notice_name says."
} >"$notes"

printf '%s\n' --security "$security" --location-database "$out/${databases[0]}"
for archive in "${archives[@]}"; do
  echo "${archive#*=}=$out/${archive%=*}"
done
