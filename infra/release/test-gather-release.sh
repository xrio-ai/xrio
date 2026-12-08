#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks gather-release.sh with release-files.sh, which test-release-files.sh
# checks in full, on a release folder packed here of this repository's own
# browser inputs, run from a copy of the repository, as the release
# workflow runs it from its checkout.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/release-source.sh
source "$here/fixtures/release-source.sh"
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/repo/apps/xrio"
cp -R "$repo/browser" "$work/repo/browser"
cp "$repo/apps/xrio/LOCATION_DATABASE_NOTICE.txt" "$work/repo/apps/xrio/"
version=150.0.7800.12

fail() {
  echo "$*" >&2
  exit 1
}

# The copy's browser inputs made its own, by a line added to the native test
# list, so that only a release-files.sh given the working directory as the
# repository, as gather-release.sh promises, takes the archive below.
echo >>"$work/repo/browser/unit_tests.txt"
inputs=$(bash "$repo/infra/ci-runner/browser-inputs.sh" "$work/repo")
[[ $inputs != "$(bash "$repo/infra/ci-runner/browser-inputs.sh" "$repo")" ]] ||
  fail "The copy's browser inputs are this repository's"

# A release's folder, as release-build.sh packs it: a stand-in for an
# archive of the copy's build of $version that holds what release-files.sh
# reads of one, a build file and a chrome at its top, with the record
# release-build.sh writes beside it, which test-release-files.sh checks in
# full; the location database and the security file.
archive=xrio-browser-$version-linux-x64.tar.xz
database=dbip-city-lite-2026-12.mmdb.gz
mkdir "$work/packed" "$work/tree"
printf '{"version": "%s", "build": "0123456789abcdef", "inputs": "%s"}\n' "$version" "$inputs" \
  >"$work/tree/xrio-build.json"
printf 'chrome\n' >"$work/tree/chrome"
for license in LICENSE NOTICE THIRD_PARTY_NOTICES.html xrio-browser.spdx.json; do
  printf 'Fixture for %s\n' "$license" >"$work/tree/$license"
done
tar -cJf "$work/packed/$archive" -C "$work/tree" xrio-build.json chrome LICENSE NOTICE THIRD_PARTY_NOTICES.html xrio-browser.spdx.json
printf 'database' | gzip >"$work/packed/$database"
python3 "$here/fixtures/release-record.py" "$work/packed/$archive" "$work/repo" "$inputs" "$work/packed/$database"
fixture_source_parts "$work/packed" "$version" linux "$work/packed/${archive%.tar.xz}.record.json"
fixture_source_checksum "$work/packed" "$version"
echo no >"$work/packed/security"

run() { # <tag>
  rm -rf "$work/out" "$work/notes.md" "$work/outputs"
  : >"$work/outputs"
  (cd "$work/repo" && bash "$here/gather-release.sh" "$1" "$work/packed" "$work/out" "$work/notes.md" "$work/outputs") \
    >"$work/stdout" 2>"$work/stderr"
}

nightly=browser-$version-next.20261207
if run "$nightly"; then fail "Nightly release accepted without its macOS archive"; fi
grep -Fq "missing the darwin-arm64 archive" "$work/stderr" || fail "Wrong missing-platform diagnostic"
[[ ! -s $work/outputs ]] || fail "Nightly release gave outputs without every platform"
run "browser-$version" || fail "The stable release refused the Linux archive without macOS"
cmp -s "$work/packed/$archive" "$work/out/$archive" || fail "The Linux-only release did not gather its archive"

mac_archive=xrio-browser-$version-darwin-arm64.tar.xz
cp -- "$work/packed/$archive" "$work/packed/$mac_archive"
python3 "$here/fixtures/release-record.py" "$work/packed/$mac_archive" "$work/repo" "$inputs" ""
fixture_source_parts "$work/packed" "$version" linux "$work/packed/${archive%.tar.xz}.record.json" \
  mac "$work/packed/${mac_archive%.tar.xz}.record.json"
fixture_source_checksum "$work/packed" "$version"

# All three tag forms give release-files.sh their version, which its archive must
# be of: it writes the release's files and text, the build's arguments to the
# list's writer are printed, and its SHA256SUMS is the output sums.
for tag in browser-$version browser-$version-2 "$nightly"; do
  run "$tag" || {
    cat "$work/stderr" >&2
    fail "Refused: $tag"
  }
  cmp -s "$work/packed/$archive" "$work/out/$archive" || fail "$tag: the archive was not gathered"
  [[ -s $work/notes.md ]] || fail "$tag: the release's text was not written"
  printf '%s\n' --security no --location-database "$work/out/$database" \
    "darwin-arm64=$work/out/$mac_archive" "linux-x64=$work/out/$archive" \
    >"$work/expected"
  cmp -s "$work/expected" "$work/stdout" || fail "$tag: the build's arguments are not printed: $(<"$work/stdout")"
  (cd "$work/out" && sha256sum --check --quiet --strict SHA256SUMS) || fail "$tag: SHA256SUMS does not check"
  channel=stable
  [[ $tag != *-next.* ]] || channel=next
  [[ $(<"$work/outputs") == "channel=$channel"$'\n'"sums<<SHA256SUMS"$'\n'"$(<"$work/out/SHA256SUMS")"$'\n'"SHA256SUMS" ]] ||
    fail "$tag: the output sums is not SHA256SUMS: $(<"$work/outputs")"
  grep -qF "*$archive" "$work/outputs" || fail "$tag: the output sums does not name $archive"
done

# A tag of another version: release-files.sh is given that version, and refuses the archive of this one.
if run browser-150.0.7800.13; then fail "Not refused: a tag of a version the folder holds no archive of"; fi
grep -qF "is neither an archive of 150.0.7800.13 named" "$work/stderr" ||
  fail "A tag of another version refused without saying why: $(<"$work/stderr")"
[[ ! -s $work/outputs ]] || fail "The output sums was given though release-files.sh failed"

for tag in browser-150.0.7800 browser-150.0.7800.12-x browser-150.0.7800.12- v150.0.7800.12 "browser-150.0.7800.12 -2"; do
  if run "$tag"; then fail "Not refused: the tag $tag"; fi
  grep -qF "the tag $tag is not browser-<version>, browser-<version>-<n>, or browser-<version>-next.<yyyymmdd>" "$work/stderr" ||
    fail "The tag $tag refused without saying why"
  [[ ! -e $work/out && ! -e $work/notes.md ]] || fail "The tag $tag reached release-files.sh"
  [[ ! -s $work/outputs ]] || fail "The output sums was given for the tag $tag"
done

# A folder release-files.sh refuses: no output sums, nothing printed for the list's writer.
rm "$work/packed/security"
if run "browser-$version"; then fail "Not refused: a folder with no security file"; fi
grep -qF "holds no file security that says yes or no" "$work/stderr" ||
  fail "A folder release-files.sh refuses was refused without its reason: $(<"$work/stderr")"
[[ ! -s $work/outputs && ! -s $work/stdout ]] || fail "The output sums or the build's arguments were given though release-files.sh failed"

echo "gather-release.sh: gathers the files for stable and nightly tags and reports their channel and checksums"
