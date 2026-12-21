# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# The names of a browser release's files, sourced by release-files.sh, which
# gives them, check-draft.sh, which allows a draft no others, and
# place-signed.sh, which places a signed macOS or Windows archive only under
# such a name, so that a name the first gives is never one the others refuse
# where they take such a file.

# A build's version: four numbers, as Chromium's.
version_number='[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+'
# The build's archive for a platform: xrio-browser-<version>-<platform>.tar.xz,
# its platform <os>-<processor>, as the release list names a download's. A
# match leaves the version in BASH_REMATCH[1] and the platform in
# BASH_REMATCH[2].
archive_name="^xrio-browser-($version_number)-([a-z0-9]+-[a-z0-9]+)\\.tar\\.xz\$"
# The notices and SPDX document from each binary archive, and the numbered
# parts of the release's combined source archive.
license_name="^xrio-browser-($version_number)-([a-z0-9]+-[a-z0-9]+)\\.(notices\\.html|spdx\\.json)\$"
source_part_name="^xrio-browser-($version_number)\\.source\\.tar\\.xz\\.part([1-9][0-9]*)\$"
# The record browser/tools/release-build.sh writes beside the archive it
# packed, of the same version and platform, in BASH_REMATCH[1] and [2]. It
# stays out of a release's files: it names the machine's folders.
# shellcheck disable=SC2034 # Read by release-files.sh, which sources this file.
record_name="^xrio-browser-($version_number)-([a-z0-9]+-[a-z0-9]+)\\.record\\.json\$"
# The location database, a .mmdb.gz as DB-IP publishes it, named with the
# letters, digits, dots, dashes and underscores a release's file may hold,
# and not starting with a dot.
database_name='^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mmdb\.gz$'
# The location database's credit, which its license, CC BY 4.0, asks for
# wherever the database ships.
notice_name=LOCATION_DATABASE_NOTICE.txt

# Whether <name> is one of the files a release run uploads, or the signed
# list: each platform's archive, SHA256SUMS, the list's text and its signed
# form, the location database and its credit, and the compliance files.
allowed_name() { # <name>
  [[ $1 =~ $archive_name || $1 =~ $license_name || $1 =~ $source_part_name || $1 =~ $database_name ||
    $1 == SHA256SUMS || $1 == release-list.json || $1 == release-list.unsigned.json ||
    $1 == "$notice_name" ]]
}

# Print the names in assembly order. A lexical sort would put part10 before part2.
release_source_parts() ( # <folder> <version>
  local prefix="xrio-browser-$2.source.tar.xz.part" part size number
  shopt -s nullglob
  local parts=("$1/$prefix"*)
  ((${#parts[@]} > 0)) || { echo "no Corresponding Source parts for $2" >&2; return 1; }
  for ((number = 1; number <= ${#parts[@]}; number++)); do
    part=$1/$prefix$number
    [[ -f $part && ! -L $part && -s $part ]] || { echo "${part##*/} is missing or empty" >&2; return 1; }
    size=$(wc -c <"$part") || return 1
    ((size < 2147483648)) || { echo "${part##*/} exceeds the release file size limit" >&2; return 1; }
    printf '%s\n' "${part##*/}"
  done
)

# Use the digest emitted after the build-aware source check, before splitting.
# Arguments: <folder> <expected SHA-256> <part name>...
verify_source_checksum() {
  local folder=$1 expected=$2 actual CDPATH
  shift 2
  [[ $expected =~ ^[0-9a-f]{64}$ ]] || { echo "invalid verified Corresponding Source checksum" >&2; return 1; }
  unset CDPATH
  actual=$(cd "$folder" && cat -- "$@" | sha256sum) || return 1
  [[ ${actual%% *} == "$expected" ]] || {
    echo "assembled source does not match the verified Corresponding Source checksum" >&2
    return 1
  }
}
