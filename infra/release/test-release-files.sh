#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks release-files.sh against archives made here, of this repository's
# own browser inputs and of others.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
# shellcheck source=fixtures/release-source.sh
source "$here/fixtures/release-source.sh"
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/repo/apps/xrio"
cp -R "$repo/browser" "$work/repo/browser"
cp "$repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/repo/apps/xrio/"
inputs=$(bash "$repo/infra/ci-runner/browser-inputs.sh" "$work/repo")
version=150.0.7800.12
credit='IP Geolocation by DB-IP (https://db-ip.com)'

fail() {
  echo "$*" >&2
  exit 1
}
# An archive as pack.py makes one: a build file and a chrome at its top. The
# build file's text is the one given, or one of the version and inputs given.
archive() { # <file> <version> <inputs> [<build file text> [<omit> [<empty> [<extra path>]]]]
  local tree text
  tree=$(mktemp -d "$work/tree.XXXXXX")
  text=$(printf '{"version": "%s", "build": "0123456789abcdef", "inputs": "%s"}' "$2" "$3")
  printf '%s\n' "${4:-$text}" >"$tree/xrio-build.json"
  printf 'chrome of %s\n' "$1" >"$tree/chrome"
  local license
  local licenses=()
  for license in LICENSE NOTICE THIRD_PARTY_NOTICES.html xrio-browser.spdx.json; do
    [[ $license == "${5:-}" ]] && continue
    : >"$tree/$license"
    if [[ $license != "${6:-}" ]]; then printf 'Fixture for %s\n' "$license" >"$tree/$license"; fi
    licenses+=("$license")
  done
  local extra=${7:-}
  if [[ -n $extra ]]; then
    mkdir -p "$tree/${extra%/*}"
    printf 'Precompiled Metal shader cache\n' >"$tree/$extra"
  fi
  tar -cJf "$1" -C "$tree" xrio-build.json chrome "${licenses[@]}" ${extra:+"$extra"}
  rm -r "$tree"
}
# The record release-build.sh writes beside an archive it packed, as
# fixtures/release-record.py writes it, with a revision of each dependency
# the copy's patches change.
record() { # <archive> <inputs> <database or ""> [<field> <JSON value>]...
  python3 "$here/fixtures/release-record.py" "$1" "$work/repo" "$2" "${@:3}"
}
linux=$work/packed/xrio-browser-$version-linux-x64.tar.xz
mac=$work/packed/xrio-browser-$version-darwin-arm64.tar.xz
database=$work/packed/dbip-city-lite-2026-12.mmdb.gz
source_prefix=$work/packed/xrio-browser-$version.source.tar.xz.part
# A folder of a release, as release-build.sh packs it: two archives, each
# with its record, and the database the Linux run downloaded, which its
# record names.
packed() {
  rm -rf "$work/packed" "$work/out" "$work/notes.md"
  mkdir "$work/packed"
  archive "$linux" "$version" "$inputs"
  archive "$mac" "$version" "$inputs"
  printf 'database' | gzip >"$database"
  record "$linux" "$inputs" "$database"
  record "$mac" "$inputs" ""
  fixture_source_parts "$work/packed" "$version" linux "${linux%.tar.xz}.record.json" mac "${mac%.tar.xz}.record.json"
  fixture_source_checksum "$work/packed" "$version"
  echo yes >"$work/packed/security"
}
run() {
  bash "$here/release-files.sh" "$work/repo" "$version" "$work/packed" "$work/out" "$work/notes.md" \
    >"$work/stdout" 2>"$work/stderr"
}

# A release's files: each archive and the database copied, SHA256SUMS of the
# archives and stand-alone license files, the database's credit beside it, the release's text with
# the credit's line, and the list writer's arguments for the build printed:
# whether it fixes a security issue, the database, and each archive with
# its platform. Neither the security file nor a record is among the
# release's files.
packed
run || {
  cat "$work/stderr" >&2
  fail "A release of this commit's build was refused"
}
for file in "$linux" "$mac"; do
  name=${file##*/}
  tar -xOf "$file" THIRD_PARTY_NOTICES.html | cmp - "$work/out/${name%.tar.xz}.notices.html" ||
    fail "The notices beside $name differ from the archive"
  tar -xOf "$file" xrio-browser.spdx.json | cmp - "$work/out/${name%.tar.xz}.spdx.json" ||
    fail "The bill of materials beside $name differs from the archive"
done
(cd "$work/out" && sha256sum --check --quiet SHA256SUMS) || fail "SHA256SUMS does not check"
[[ $(wc -l <"$work/out/SHA256SUMS") -eq 8 ]] || fail "SHA256SUMS does not list both archives, their license files and the source parts"
for file in "$linux" "$mac" "$database"; do
  cmp -s "$file" "$work/out/${file##*/}" || fail "${file##*/} was not copied as packed"
done
cmp -s "$repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/out/LOCATION_DATABASE_NOTICE.txt" ||
  fail "The database's credit is not among the release's files"
grep -qF "$credit" "$work/notes.md" || fail "The release's text does not give the database's credit"
grep -qF "dbip-city-lite-2026-12.mmdb.gz" "$work/notes.md" || fail "The release's text does not name the database"
grep -qF "Xrio Browser $version" "$work/notes.md" || fail "The release's text does not name the version"
[[ $(find "$work/out" -type f | wc -l) -eq 11 ]] || fail "The release's files are not the eleven expected"
printf '%s\n' --security yes --location-database "$work/out/${database##*/}" \
  "darwin-arm64=$work/out/${mac##*/}" "linux-x64=$work/out/${linux##*/}" >"$work/expected"
cmp -s "$work/expected" "$work/stdout" || fail "The list writer's arguments were not printed"
# Every name it gives a file is one check-draft.sh allows a draft, with the
# databases' names it takes among them.
# shellcheck source=release-names.sh
source "$here/release-names.sh"
mkdir -p "$work/checksum-source" "$work/elsewhere/checksum-source"
printf 'verified source\n' >"$work/checksum-source/part"
printf 'different source\n' >"$work/elsewhere/checksum-source/part"
checksum=$(sha256sum <"$work/checksum-source/part")
(
  cd "$work"
  export CDPATH="$work/elsewhere"
  verify_source_checksum checksum-source "${checksum%% *}" part || fail "The checksum followed CDPATH"
  [[ $CDPATH == "$work/elsewhere" ]] || fail "The checksum changed the caller's CDPATH"
)
for name in DB_IP.city-lite.mmdb.gz -.mmdb.gz dbip-city-lite-2026-12.mmdb.gz; do
  packed
  [[ $name == "${database##*/}" ]] || mv "$database" "$work/packed/$name"
  run || fail "A database named $name was refused"
  for file in "$work/out"/*; do
    allowed_name "${file##*/}" || fail "${file##*/}, a name it gave a file, is one check-draft.sh does not allow"
  done
done
# A database named otherwise, which check-draft.sh would refuse in a draft.
for name in "dbip city.mmdb.gz" .mmdb.gz .hidden.mmdb.gz "dbip+city.mmdb.gz"; do
  packed
  mv "$database" "$work/packed/$name"
  refused "$name is neither" "a database named $name"
done
packed
echo no >"$work/packed/security"
run || fail "A build that fixes no security issue was refused"
head -2 "$work/stdout" | paste -sd' ' | grep -qxF -- "--security no" || fail "security's no was not printed"

# An out folder or a text that exists is never written into.
packed
mkdir "$work/out"
refused "exists already: name a new folder" "an existing out folder"
packed
touch "$work/notes.md"
refused "exists already: name a new file" "an existing text"

# A notice without the credit's line.
packed
cp "$work/repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/notice"
grep -vF "$credit" "$work/notice" >"$work/repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" || true
refused "gives no line of DB-IP's credit" "a notice without the credit"
cp "$work/notice" "$work/repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt"

# A previously packed macOS archive can still match these browser inputs.
packed
cache="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Versions/$version/Resources/gpu_shader_cache.bin"
archive "$mac" "$version" "$inputs" "" "" "" "$cache"
record "$mac" "$inputs" ""
fixture_source_parts "$work/packed" "$version" linux "${linux%.tar.xz}.record.json" mac "${mac%.tar.xz}.record.json"
fixture_source_checksum "$work/packed" "$version"
refused "holds the omitted ANGLE Metal shader cache" "an older macOS archive with the cache"

# An archive built from other browser inputs than the commit's.
packed
archive "$linux" "$version" "0000"
refused "was built from the inputs 0000" "an archive of other inputs"

# An archive whose build is of another version than its name says.
packed
archive "$linux" "150.0.7800.13" "$inputs"
refused "holds a build of version 150.0.7800.13" "a build of another version than named"

# An archive of another version than the release's.
packed
mv "$mac" "$work/packed/xrio-browser-150.0.7800.13-darwin-arm64.tar.xz"
refused "is neither an archive of $version" "an archive of another version"

# No security file, or one that says neither yes nor no.
packed
rm "$work/packed/security"
refused "holds no file security" "no security file"
packed
echo maybe >"$work/packed/security"
refused "security says neither yes nor no" "a security file that says maybe"

# An archive with no build file, or a build file of another shape.
packed
rm "$linux"
tar -cJf "$linux" -C "$here" release-files.sh
refused "has no xrio-build.json" "an archive with no build file"
packed
archive "$linux" "$version" "$inputs" '{"version": 1}'
refused "does not give a version and inputs" "a build file without inputs"

# A file of another name, a link and a folder among the files.
packed
touch "$work/packed/notes.txt"
refused "notes.txt is neither" "a file of another name"
packed
ln -s "$database" "$work/packed/xrio-browser-$version-linux-arm64.tar.xz"
refused "is not a regular file" "a link"
packed
mkdir "$work/packed/xrio-browser-$version-linux-arm64.tar.xz"
refused "is not a regular file" "a folder"

# An archive without its record, and a record without its archive.
packed
rm "${linux%.tar.xz}.record.json"
refused "xrio-browser-$version-linux-x64.tar.xz has no record beside it" "an archive without its record"
packed
rm "$mac"
refused "holds the record of an archive for darwin-arm64" "a record without its archive"
# A record of another version than the release's.
packed
mv "${mac%.tar.xz}.record.json" "$work/packed/xrio-browser-150.0.7800.13-darwin-arm64.record.json"
refused "is neither an archive of $version" "a record of another version"

# A record that does not show the archive built from an empty output
# directory and packed in the same run, a whole record with one field
# changed, or one line of build.sh's record, chromeBuild: each <field, or
# chromeBuild:<the line's first word>> <JSON value, or - to drop it> <what
# the refusal says>.
while IFS='|' read -r field value says; do
  packed
  record "$linux" "$inputs" "$database" "$field" "$value"
  refused "the record of xrio-browser-$version-linux-x64.tar.xz $says" "a record with $field $value"
done <<'CASES'
packEnded|-|has the fields archive, buildEnded, buildStarted, chromeBuild, locationDatabase, outputMade, packStarted, run, sha256, not
built|"2026-12-07T06:40:00Z"|has the fields archive, buildEnded, buildStarted, built, chromeBuild
run|1|has a field that is not a string
archive|"xrio-browser-150.0.7800.12-linux-arm64.tar.xz"|names the archive xrio-browser-150.0.7800.12-linux-arm64.tar.xz
sha256|"0000000000000000000000000000000000000000000000000000000000000000"|gives the SHA-256 0000
run|"../xrio-release"|names no run its output directory can be named after
outputMade|"2026-12-07 06:00:00"|gives a time that is not one, as YYYY-MM-DDThh:mm:ssZ
outputMade|"2026-13-99T30:75:80Z"|gives a time that is not one
buildStarted|"2026-02-30T06:00:01Z"|gives a time that is not one
packStarted|"2026-12-07T06:39:59Z"|gives the times 2026-12-07T06:00:00Z, 2026-12-07T06:00:01Z, 2026-12-07T06:40:00Z, 2026-12-07T06:39:59Z, 2026-12-07T06:48:00Z, not in the order outputMade, buildStarted, buildEnded, packStarted, packEnded
outputMade|"2026-12-07T06:00:02Z"|gives the times 2026-12-07T06:00:02Z, 2026-12-07T06:00:01Z,
chromeBuild:inputs|"inputs 0000"|gives no whole record of a release build of the inputs the archive gives for linux-x64
chromeBuild:variant|"variant dcheck"|gives no whole record of a release build
chromeBuild:source|-|gives no whole record of a release build
chromeBuild:dependency|-|gives no whole record of a release build
chromeBuild:notices|-|gives no whole record of a release build
chromeBuild:spdx|-|gives no whole record of a release build
chromeBuild:notices|"notices 0000000000000000000000000000000000000000000000000000000000000000"|gives different notices or SPDX checksums
chromeBuild:spdx|"spdx 0000000000000000000000000000000000000000000000000000000000000000"|gives different notices or SPDX checksums
chromeBuild:chrome|"dependency third_party/unpatched eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nchrome bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"|gives no whole record of a release build
chromeBuild:chrome|-|gives no whole record of a release build
chromeBuild:chrome|"chrome_app cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\nchrome_packaging dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"|gives no whole record of a release build
chromeBuild:chrome|"chrome bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nchrome bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"|gives no whole record of a release build
chromeBuild:chrome|"chrome 0"|gives no whole record of a release build
locationDatabase|"0000000000000000000000000000000000000000000000000000000000000000"|names another location database than the one in the folder
CASES
# The macOS record holds the app's and the packaging folder's checksums,
# and refuses Linux's.
packed
record "$mac" "$inputs" "" chromeBuild:chrome_app '"chrome bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' chromeBuild:chrome_packaging -
refused "gives no whole record of a release build of the inputs the archive gives for darwin-arm64" "a macOS record of a Linux build"
# The database is named by one record alone: none, or two, is refused.
packed
record "$linux" "$inputs" ""
refused "dbip-city-lite-2026-12.mmdb.gz is named by 0 records, not one" "a database no record names"
packed
record "$mac" "$inputs" "$database"
refused "dbip-city-lite-2026-12.mmdb.gz is named by 2 records, not one" "a database two records name"
# An archive packed again after its record was written.
packed
archive "$linux" "$version" "$inputs" '{"version": "150.0.7800.12", "build": "fedcba9876543210", "inputs": "'"$inputs"'"}'
refused "gives the SHA-256" "an archive other than the one recorded"
# A record that is no JSON, or JSON of another shape.
for text in "not JSON" "[]" "null"; do
  packed
  printf '%s\n' "$text" >"${linux%.tar.xz}.record.json"
  refused "is not a JSON object" "a record that says $text"
done

# No archive; no database; two databases.
packed
rm "$linux" "$mac"
refused "holds no archive" "no archive"
packed
rm "$database"
refused "holds 0 location databases" "no database"
packed
cp "$database" "$work/packed/dbip-city-lite-2026-11.mmdb.gz"
refused "holds 2 location databases" "two databases"


for license in LICENSE NOTICE THIRD_PARTY_NOTICES.html xrio-browser.spdx.json; do
  packed
  archive "$linux" "$version" "$inputs" "{\"version\":\"$version\",\"inputs\":\"$inputs\"}" "$license"
  record "$linux" "$inputs" "$database"
  refused "has no $license at its top" "an archive missing $license"
  packed
  archive "$linux" "$version" "$inputs" "" "" "$license"
  record "$linux" "$inputs" "$database"
  refused "does not hold a nonempty $license file" "an archive with an empty $license"
done

python3 -B "$here/test-read-browser-archive.py"
python3 -B "$here/test-source-part-names.py"

packed
run || fail "A release with two verified source parts was refused"
for part in "${source_prefix}"*; do
  cmp -s "$part" "$work/out/${part##*/}" || fail "${part##*/} was not copied"
  grep -qF "*${part##*/}" "$work/out/SHA256SUMS" || fail "${part##*/} is missing from SHA256SUMS"
done
packed
rm "${source_prefix}1" "${source_prefix}2"
refused "no Corresponding Source parts" "a release without source parts"
packed
mv "${source_prefix}2" "${source_prefix}3"
refused "${source_prefix##*/}2 is missing or empty" "a gap in the source parts"
packed
rm "${source_prefix}2"
refused "does not match the verified Corresponding Source checksum" "a missing final source part"
packed
rm "$work/packed/xrio-browser-$version.source.sha256"
refused "holds no verified source checksum" "a release without the source checksum record"
packed
record "$linux" "$inputs" "$database" chromeBuild:source '"source bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"'
refused "archive input differs from the build: platforms/linux/XRIO_CHROME_BUILD.txt" "source of a different browser build"
packed
FIXTURE_SOURCE='int main(void) { return 1; }' fixture_source_parts "$work/packed" "$version" \
  linux "${linux%.tar.xz}.record.json" mac "${mac%.tar.xz}.record.json"
refused "does not match the verified Corresponding Source checksum" "substituted source with the original build records"

echo "release-files.sh: every case passed"
