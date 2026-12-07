#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks release-files.sh against archives made here, of this repository's
# own browser inputs and of others.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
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
archive() { # <file> <version> <inputs> [<build file text>]
  local tree text
  tree=$(mktemp -d "$work/tree.XXXXXX")
  text=$(printf '{"version": "%s", "build": "0123456789abcdef", "inputs": "%s"}' "$2" "$3")
  printf '%s\n' "${4:-$text}" >"$tree/xrio-build.json"
  printf 'chrome of %s\n' "$1" >"$tree/chrome"
  tar -cJf "$1" -C "$tree" xrio-build.json chrome
  rm -r "$tree"
}
# The record release-build.sh writes beside an archive it packed, of the
# archive as it now is and of a release build of the inputs given; each
# <field> <JSON value> after them replaces that field, and a value of - drops
# it.
record() { # <archive> <inputs> [<field> <JSON value>]...
  python3 -c '
import hashlib, json, pathlib, sys

archive, inputs, *changes = sys.argv[1:]
path = pathlib.Path(archive)
run = "xrio-build-20261207T060000Z-1.scope"
fields = {
    "archive": path.name,
    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    "run": run,
    "output": "out/release-" + run,
    "outputMade": "2026-12-07T06:00:00Z",
    "buildStarted": "2026-12-07T06:00:01Z",
    "buildEnded": "2026-12-07T06:40:00Z",
    "packStarted": "2026-12-07T06:40:00Z",
    "packEnded": "2026-12-07T06:48:00Z",
    "chromeBuild": "inputs " + inputs + "\nvariant release\nsource " + "a" * 40 + "\nchrome " + "b" * 64 + "\n",
}
for field, value in zip(changes[::2], changes[1::2]):
    if value == "-":
        del fields[field]
    else:
        fields[field] = json.loads(value)
pathlib.Path(archive.removesuffix(".tar.xz") + ".record.json").write_text(json.dumps(fields, indent=2) + "\n")
' "$@"
}
linux=$work/packed/xrio-browser-$version-linux-x64.tar.xz
mac=$work/packed/xrio-browser-$version-darwin-arm64.tar.xz
database=$work/packed/dbip-city-lite-2026-12.mmdb.gz
# A folder of a release, as release-build.sh packs it: two archives, each
# with its record, and a database.
packed() {
  rm -rf "$work/packed" "$work/out" "$work/notes.md"
  mkdir "$work/packed"
  archive "$linux" "$version" "$inputs"
  archive "$mac" "$version" "$inputs"
  record "$linux" "$inputs"
  record "$mac" "$inputs"
  printf 'database' | gzip >"$database"
  echo yes >"$work/packed/security"
}
run() {
  bash "$here/release-files.sh" "$work/repo" "$version" "$work/packed" "$work/out" "$work/notes.md" \
    >"$work/stdout" 2>"$work/stderr"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}

# A release's files: each archive and the database copied, SHA256SUMS of the
# archives alone, the database's credit beside it, the release's text with
# the credit's line, and the list writer's arguments for the build printed:
# whether it fixes a security issue, the database, and each archive with
# its platform. Neither the security file nor a record is among the
# release's files.
packed
run || {
  cat "$work/stderr" >&2
  fail "A release of this commit's build was refused"
}
(cd "$work/out" && sha256sum --check --quiet SHA256SUMS) || fail "SHA256SUMS does not check"
[[ $(wc -l <"$work/out/SHA256SUMS") -eq 2 ]] || fail "SHA256SUMS does not list the two archives alone"
for file in "$linux" "$mac" "$database"; do
  cmp -s "$file" "$work/out/${file##*/}" || fail "${file##*/} was not copied as packed"
done
cmp -s "$repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/out/LOCATION_DATABASE_NOTICE.txt" ||
  fail "The database's credit is not among the release's files"
grep -qF "$credit" "$work/notes.md" || fail "The release's text does not give the database's credit"
grep -qF "dbip-city-lite-2026-12.mmdb.gz" "$work/notes.md" || fail "The release's text does not name the database"
grep -qF "Xrio Browser $version" "$work/notes.md" || fail "The release's text does not name the version"
[[ $(find "$work/out" -type f | wc -l) -eq 5 ]] || fail "The release's files are not the five expected"
printf '%s\n' --security yes --location-database "$work/out/${database##*/}" \
  "darwin-arm64=$work/out/${mac##*/}" "linux-x64=$work/out/${linux##*/}" >"$work/expected"
cmp -s "$work/expected" "$work/stdout" || fail "The list writer's arguments were not printed"
# Every name it gives a file is one check-draft.sh allows a draft, with the
# databases' names it takes among them.
# shellcheck source=release-names.sh
source "$here/release-names.sh"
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
# directory and packed in the same run, field by field: each <field> <JSON
# value> <what the refusal says>.
while IFS='|' read -r field value says; do
  packed
  record "$linux" "$inputs" "$field" "$value"
  refused "the record of xrio-browser-$version-linux-x64.tar.xz $says" "a record with $field $value"
done <<'CASES'
packEnded|-|has the fields archive, buildEnded, buildStarted, chromeBuild, output, outputMade, packStarted, run, sha256, not
built|"2026-12-07T06:40:00Z"|has the fields archive, buildEnded, buildStarted, built, chromeBuild
run|1|has a field that is not a string
archive|"xrio-browser-150.0.7800.12-linux-arm64.tar.xz"|names the archive xrio-browser-150.0.7800.12-linux-arm64.tar.xz
sha256|"0000000000000000000000000000000000000000000000000000000000000000"|gives the SHA-256 0000
run|"../xrio-release"|names no run its output directory can be named after
output|"out/xrio-release"|names the output directory out/xrio-release, not out/release-xrio-build-20261207T060000Z-1.scope
outputMade|"2026-12-07 06:00:00"|gives a time not written as YYYY-MM-DDThh:mm:ssZ
packStarted|"2026-12-07T06:39:59Z"|gives the times 2026-12-07T06:00:00Z, 2026-12-07T06:00:01Z, 2026-12-07T06:40:00Z, 2026-12-07T06:39:59Z, 2026-12-07T06:48:00Z, not in the order outputMade, buildStarted, buildEnded, packStarted, packEnded
outputMade|"2026-12-07T06:00:02Z"|gives the times 2026-12-07T06:00:02Z, 2026-12-07T06:00:01Z,
chromeBuild|"inputs 0000\nvariant release\n"|gives no record of a release build of the inputs the archive gives
chromeBuild|"variant release\n"|gives no record of a release build
CASES
# The record of a DCHECK build of the same inputs.
packed
record "$linux" "$inputs" chromeBuild "\"inputs $inputs\\nvariant dcheck\\n\""
refused "gives no record of a release build of the inputs the archive gives" "a record of a DCHECK build"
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

echo "release-files.sh: every case passed"
