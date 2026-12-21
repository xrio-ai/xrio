#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Gathers the files of a release of one build of Xrio Browser, as the release
# workflow uploads them, from the folder a maintainer packed them into:
#
#   release-files.sh <repository> <version> <folder> <out> <notes>
#
# <folder> holds:
# - the build's archives, one per platform, each made by
#   browser/tools/release-build.sh and named
#   xrio-browser-<version>-<platform>.tar.xz, with its record beside it,
#   xrio-browser-<version>-<platform>.record.json;
# - the location database the build's release is tested with, one .mmdb.gz,
#   as DB-IP publishes it, named with letters, digits, dots, dashes and
#   underscores, and not starting with a dot;
# - the numbered parts of the Corresponding Source archive made from the
#   build outputs, xrio-browser-<version>.source.tar.xz.part<n>, starting at 1,
#   and the verified archive's checksum, xrio-browser-<version>.source.sha256,
#   both made by stage-source.sh;
# - a file named security that says `yes` or `no`: whether the build fixes a
#   security issue, as each weekly Chromium update does, which the release
#   list tells each Engine.
# Each archive, source part and the database is copied once into <out>, a folder that
# must not exist, and each record read once, and every check reads the copy,
# so that a file replaced in <folder> meanwhile cannot pair one file's
# checks with another's bytes. The records are not among the release's
# files.
#
# It refuses, with the reason:
# - anything in <folder> but those files, a folder or a link among them, so
#   that each name it gives a file is one check-draft.sh allows a draft
#   (release-names.sh);
# - no archive, or an archive of a version other than <version>;
# - an archive whose xrio-build.json names a version other than its name's,
#   or inputs other than <repository>'s browser/, as browser-inputs.sh hashes
#   them for the archive's platform, a Windows one's with win, so that a
#   release's archives are those of the commit it is made from;
# - an archive without its record, or whose record does not show that it was
#   built from an empty output directory and packed in the same run: one
#   that is not JSON of exactly the fields release-build.sh writes, or does
#   not give the archive's name and SHA-256, a run its output directory can
#   be named after, the times it made that directory, built and packed, each
#   a time that exists, in that order, and build.sh's whole record of a
#   release build of the archive's inputs for its platform, with a revision
#   of each dependency <repository>'s browser/patches patches; and a record
#   without its archive;
# - no location database, or more than one, or one that no record names as
#   the one release-build.sh downloaded with that build, or that a record
#   names another than;
# - a gap in the source parts or an archive they form that fails the source
#   archive check, including a build record different from the packed build's;
# - no security file, or one that says anything but yes or no.
#
# It extracts each archive's notices and SPDX document beside the archive
# and writes <out>/SHA256SUMS for the browser archives, notices, SPDX
# documents and source parts. It copies the location database's credit,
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

[[ $version =~ ^${version_number}$ ]] || die "$version is not a version of four numbers"
[[ -d $folder && ! -L $folder ]] || die "$folder is not a folder"
[[ ! -e $out && ! -L $out ]] || die "$out exists already: name a new folder"
[[ ! -e $notes && ! -L $notes ]] || die "$notes exists already: name a new file"
# The line DB-IP's terms ask a user of the database to show, as the notice gives it.
credit=$(grep -m1 '^IP Geolocation by DB-IP' "$notice") || die "$notice gives no line of DB-IP's credit"
inputs=$(bash "$here/../ci-runner/browser-inputs.sh" "$repository") || die "the browser inputs of $repository cannot be hashed"
# The dependencies the release's patches change, each of whose revisions
# build.sh records, as browser/tools/common.sh lists them.
# shellcheck disable=SC2016 # Expanded by the inner shell.
dependencies=$(bash -c 'source "$1" && patched_dependencies' bash "$repository/browser/tools/common.sh") ||
  die "the dependencies $repository's browser/patches patches cannot be listed"

mkdir "$out"
shopt -s nullglob dotglob
entries=("$folder"/*)
shopt -u nullglob dotglob

archives=()
databases=()
declare -A records=()
security=
database_sha256=
source_checksum_name=xrio-browser-$version.source.sha256
source_checksum=
for entry in "${entries[@]}"; do
  name=${entry##*/}
  [[ -f $entry && ! -L $entry ]] || die "$name is not a regular file"
  if [[ $name == security ]]; then
    security=$(<"$entry")
    [[ $security == yes || $security == no ]] || die "security says neither yes nor no"
    continue
  elif [[ $name =~ $archive_name && ${BASH_REMATCH[1]} == "$version" ]]; then
    archives+=("$name=${BASH_REMATCH[2]}")
  elif [[ $name =~ $record_name && ${BASH_REMATCH[1]} == "$version" ]]; then
    records[${BASH_REMATCH[2]}]=$(<"$entry")
    continue
  elif [[ $name =~ $source_part_name && ${BASH_REMATCH[1]} == "$version" ]]; then
    [[ -s $entry ]] || die "$name is empty"
  elif [[ $name == "$source_checksum_name" ]]; then
    source_checksum=$(<"$entry")
    continue
  elif [[ $name =~ $database_name ]]; then
    databases+=("$name")
  else
    die "$name is neither an archive of $version named xrio-browser-$version-<platform>.tar.xz, its build record, a Corresponding Source part of $version, a location database nor the file security"
  fi
  cp -- "$entry" "$out/$name"
done
((${#archives[@]} > 0)) || die "$folder holds no archive named xrio-browser-$version-<platform>.tar.xz"
((${#databases[@]} == 1)) || die "$folder holds ${#databases[@]} location databases (.mmdb.gz), not one"
[[ -n $security ]] || die "$folder holds no file security that says yes or no"
database_sha256=$(sha256sum <"$out/${databases[0]}") || die "${databases[0]} cannot be read"
database_named=0
# A Windows build's inputs also cover the settings it alone is built with,
# browser/args/win.gn, so its archive names another hash than the others'.
# It is hashed at the first Windows archive, so that a release without one
# reads browser/ as it did before.
windows_inputs=
summed=()
source_records=()

for archive in "${archives[@]}"; do
  name=${archive%=*}
  platform=${archive#*=}
  [[ -n ${records[$platform]+set} ]] || die "$name has no record beside it, ${name%.tar.xz}.record.json: build and pack it with browser/tools/release-build.sh"
  # The platform's folder in the Corresponding Source archive, as
  # source-archive.py names it, and the inputs its build is of.
  case ${platform%%-*} in
    linux) system=linux platform_inputs=$inputs ;;
    darwin) system=mac platform_inputs=$inputs ;;
    win32)
      if [[ -z $windows_inputs ]]; then
        windows_inputs=$(bash "$here/../ci-runner/browser-inputs.sh" "$repository" release win) ||
          die "the Windows browser inputs of $repository cannot be hashed"
      fi
      system=win platform_inputs=$windows_inputs
      ;;
    *) die "no Corresponding Source platform for $platform" ;;
  esac
  notices=${name%.tar.xz}.notices.html
  spdx=${name%.tar.xz}.spdx.json
  fields=$(python3 -I "$here/read-browser-archive.py" "$out/$name" "$out/$notices" "$out/$spdx") || exit 1
  summed+=("$name" "$notices" "$spdx")
  { read -r built_version && read -r built_inputs && read -r notices_hash && read -r spdx_hash; } <<<"$fields"
  [[ $built_version == "$version" ]] || die "$name holds a build of version $built_version, not $version as named"
  [[ $built_inputs == "$platform_inputs" ]] ||
    die "$name was built from the inputs $built_inputs, not $repository's browser/, $platform_inputs: pack the build of this commit"
  sha256=$(sha256sum <"$out/$name") || die "$name cannot be read"
  # Node reads the record strictly, and prints why it does not show the
  # archive built and packed so, or nothing; then whether it names the
  # location database, yes or no.
  # shellcheck disable=SC2016 # JavaScript's own template strings.
  read_record=$(node -e '
    const { createHash } = require("node:crypto")
    const [text, name, platform, sha256, inputs, database, dependencies, noticesHash, spdxHash] = process.argv.slice(1)
    const times = ["outputMade", "buildStarted", "buildEnded", "packStarted", "packEnded"]
    const fields = ["archive", "sha256", "run", ...times, "chromeBuild", "locationDatabase"]
    const hex = (length) => `[0-9a-f]{${length}}`
    // build.sh writes these lines, as browser/tools/common.sh has it: the
    // inputs, the variant, for a Windows build its target system, the
    // revisions compiled, the two license outputs, and what identifies the
    // browser: the app and its packaging folder on macOS, and on Windows
    // chrome.exe and chrome.dll, which holds the code of the browser.
    const windows = platform.startsWith("win32-")
    const target = windows ? "target_os win\n" : ""
    const licenses = `notices ${hex(64)}\nspdx ${hex(64)}\n`
    const identity = platform.startsWith("darwin-")
      ? `chrome_app ${hex(64)}\nchrome_packaging ${hex(64)}`
      : windows
      ? `chrome ${hex(64)}\nchrome_dll ${hex(64)}`
      : `chrome ${hex(64)}`
    const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const revisions = dependencies.split("\n").filter((path) => path !== "")
      .map((path) => `dependency ${literal(path)} ${hex(40)}\n`).join("")
    const chromeBuild = new RegExp(
      `^inputs ${inputs}\nvariant release\n${target}source ${hex(40)}\n${revisions}${licenses}${identity}\n?$`,
    )
    let record
    try { record = JSON.parse(text) } catch { record = undefined }
    const why = (() => {
      if (typeof record !== "object" || record === null || Array.isArray(record)) return "is not a JSON object"
      const keys = Object.keys(record).sort()
      if (keys.join() !== [...fields].sort().join()) return `has the fields ${keys.join(", ")}, not ${fields.join(", ")}`
      if (fields.some((field) => typeof record[field] !== "string")) return "has a field that is not a string"
      if (record.archive !== name) return `names the archive ${record.archive}`
      if (record.sha256 !== sha256) return `gives the SHA-256 ${record.sha256}, not ${sha256}, that of the archive`
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(record.run)) return "names no run its output directory can be named after"
      // A time that exists reads back the same once parsed.
      const exists = (time) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(time) &&
        !Number.isNaN(Date.parse(time)) && new Date(time).toISOString() === time.replace("Z", ".000Z")
      if (!times.every((time) => exists(record[time]))) return "gives a time that is not one, as YYYY-MM-DDThh:mm:ssZ"
      if (times.some((time, i) => i > 0 && record[times[i - 1]] > record[time])) return `gives the times ${times.map((time) => record[time]).join(", ")}, not in the order ${times.join(", ")}`
      if (!chromeBuild.test(record.chromeBuild)) return `gives no whole record of a release build of the inputs the archive gives for ${platform}`
      const licensesMatch = record.chromeBuild.split("\n").includes(`notices ${noticesHash}`) &&
        record.chromeBuild.split("\n").includes(`spdx ${spdxHash}`)
      if (!licensesMatch) return "gives different notices or SPDX checksums than the archive"
      if (record.locationDatabase !== "" && record.locationDatabase !== database) return `names another location database than the one in the folder, ${record.locationDatabase}`
      return ""
    })()
    console.log(why)
    console.log(why === "" && record.locationDatabase !== "" ? "yes" : "no")
    if (why === "") console.log(createHash("sha256").update(record.chromeBuild).digest("hex"))
  ' "${records[$platform]}" "$name" "$platform" "${sha256%% *}" "$built_inputs" "${database_sha256%% *}" \
    "$dependencies" "$notices_hash" "$spdx_hash") ||
    die "the record of $name cannot be read"
  read -r why <<<"$read_record"
  [[ -z $why ]] || die "the record of $name $why: build and pack it with browser/tools/release-build.sh"
  { read -r _ && read -r names_database && read -r source_record; } <<<"$read_record" ||
    die "the record of $name lacks its Corresponding Source identity"
  source_records+=(--record "$system" "$source_record")
  [[ $names_database == no ]] || database_named=$((database_named + 1))
  unset "records[$platform]"
done
for platform in "${!records[@]}"; do
  die "$folder holds the record of an archive for $platform, xrio-browser-$version-$platform.record.json, and not the archive"
done
# The database is the one a run of release-build.sh downloaded, which no
# other record names, so that the release lists the newest DB-IP published
# when it was built.
((database_named == 1)) ||
  die "${databases[0]} is named by $database_named records, not one: download it with release-build.sh --location-database"

source_part_lines=$(release_source_parts "$out" "$version") || exit 1
mapfile -t source_parts <<<"$source_part_lines"
[[ -n $source_checksum ]] || die "the release holds no verified source checksum in $source_checksum_name"
verify_source_checksum "$out" "$source_checksum" "${source_parts[@]}" || exit 1
(cd "$out" && cat -- "${source_parts[@]}") |
  python3 -B "$here/../../browser/tools/source-archive.py" check /dev/stdin "${source_records[@]}" ||
  die "the Corresponding Source parts do not make a verified archive of the release builds"
summed+=("${source_parts[@]}")

(
  cd "$out"
  sha256sum --binary -- "${summed[@]}" >SHA256SUMS
)
cp -- "$notice" "$out/$notice_name"
{
  echo "Xrio Browser $version, one archive per platform."
  echo
  echo "Each archive's SHA-256 is in SHA256SUMS. In the folder they were downloaded to, \`sha256sum --check --ignore-missing SHA256SUMS\` checks them."
  echo
  printf "After verifying the Corresponding Source parts against SHA256SUMS, join them with \`cat %s > xrio-browser-%s.source.tar.xz\`.\n" "${source_parts[*]}" "$version"
  echo
  echo "The location database the release is tested with, ${databases[0]}, is DB-IP Lite City, unchanged from the file DB-IP publishes. $credit. It is licensed under CC BY 4.0, as $notice_name says."
} >"$notes"

printf '%s\n' --security "$security" --location-database "$out/${databases[0]}"
for archive in "${archives[@]}"; do
  echo "${archive#*=}=$out/${archive%=*}"
done
