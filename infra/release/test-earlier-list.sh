#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks earlier-list.sh against fixtures/curl.sh, a stand-in for curl that
# answers as GitHub's REST API does, and stand-ins for awk and sort that
# fail where a case asks. Nothing reaches the network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=ghs_standInTokenOfThisTest0123456789

fail() {
  echo "$*" >&2
  exit 1
}
mkdir "$work/bin"
cp "$here/fixtures/curl.sh" "$work/bin/curl"
chmod +x "$work/bin/curl"
# awk and sort as the system's, each failing where FAKE_TOOL_FAILS names it.
bash "$here/fixtures/stand-ins.sh" "$work/bin" awk sort
printf '{"list": "the signed list", "signatures": []}\n' >"$work/served.json"
# A release as GitHub lists it: a tag, whether it is a draft, when it was
# published, and its files, the <n>th file's id <base> + <n>.
# PRERELEASE marks it as a prerelease.
release() { # <tag> <draft> <published at> <base> <file names...>
  FIXTURE_DIGEST="sha256:$(sha256sum "$work/served.json" | cut -d " " -f 1)" node -e '
    const [tag, draft, publishedAt, base, ...names] = process.argv.slice(1)
    const assets = names.map((name, i) => ({ name, id: Number(base) + i, digest: process.env.FIXTURE_DIGEST }))
    console.log(JSON.stringify({
      id: Number(base), tag_name: tag, name: tag, draft: draft === "true",
      prerelease: process.env.PRERELEASE === "true", published_at: publishedAt || null, assets
    }))
  ' "$@"
}
run() {
  rm -rf "$work/log" "$work/earlier.json"
  mkdir "$work/log"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ASSET=$work/served.json GITHUB_TOKEN=$token \
    GITHUB_API_URL=https://api.example bash "$here/earlier-list.sh" o/r "${OUT:-$work/earlier.json}" "$@" \
    >"$work/stdout" 2>"$work/stderr"
}

list_refused() {
  refused "$@"
  [[ ! -e $work/earlier.json ]] || fail "A list was written: $2"
}

# No release published: nothing written, nothing printed, no failure.
run || {
  cat "$work/stderr" >&2
  fail "No release published failed"
}
[[ ! -e $work/earlier.json && ! -s $work/stdout ]] || fail "Something was written with no release published"
token_kept "no release published"

# The newest published browser release's release-list.json, as served,
# among its other files: by when it was published, not by its place.
older=$(release browser-149.0.7700.1 false 2026-11-01T10:00:00Z 10 SHA256SUMS release-list.json)
newer=$(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 SHA256SUMS release-list.json)
# A release made a draft again may keep the time it was published.
draft=$(release browser-149.0.7700.3 true 2026-11-20T10:00:00Z 30 release-list.json)
other=$(release notes-1 false 2026-12-01T10:00:00Z 40 notes.txt)
FAKE_RELEASES="[$draft, $other, $older, $newer]" run || {
  cat "$work/stderr" >&2
  fail "The earlier list was not fetched"
}
cmp -s "$work/served.json" "$work/earlier.json" || fail "The list written is not the one served"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "The newest release's tag and list were not printed"
grep -qxF "https://api.example/repos/o/r/releases/assets/21" "$work/log/calls" || fail "Another file than the newest list was downloaded"
grep -qxF "Accept: application/octet-stream" "$work/log/calls" || fail "The list was not asked for as a file"
token_kept "a list fetched"

# A nightly release published later never becomes the stable predecessor.
nightly_tag=browser-149.0.7700.2-next.20261201
nightly=$(PRERELEASE=true release "$nightly_tag" false 2026-12-01T10:00:00Z 41 release-list.next.json)
nightly_listing="[$newer, $nightly]"
FAKE_RELEASES=$nightly_listing passes "the stable predecessor with a newer nightly release"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "Stable history selected the nightly list"
FAKE_RELEASES=$nightly_listing passes "the nightly predecessor" next
[[ $(<"$work/stdout") == "$nightly_tag 41" ]] || fail "Nightly history selected the stable list"

# Retagging a release leaves its title and prerelease flag intact.
stable_as_nightly=${newer/browser-149.0.7700.2/$nightly_tag}
FAKE_RELEASES="[$older, $stable_as_nightly]" list_refused \
  "is not a valid browser release tag" "a stable release retagged as nightly"
nightly_as_stable=${nightly/$nightly_tag/browser-149.0.7700.3}
FAKE_RELEASES="[$newer, $nightly_as_stable]" passes "a nightly release retagged as stable stays out of stable history"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "A retagged nightly list became the stable predecessor"
FAKE_RELEASES="[$newer, $nightly_as_stable]" list_refused "is not a valid browser release tag" \
  "a nightly release retagged as stable" next
damaged_nightly=$(PRERELEASE=true release "${nightly_tag%?}" false 2026-12-02T10:00:00Z 42 SHA256SUMS)
damaged_listing="[$newer, $nightly, $damaged_nightly]"
FAKE_RELEASES=$damaged_listing passes "stable history with a damaged nightly prerelease"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "Stable history selected the damaged nightly release"
FAKE_RELEASES=$damaged_listing list_refused "is not a valid browser release tag" \
  "nightly history with a damaged prerelease" next
[[ ! -e $work/log/downloaded ]] || fail "Nightly history fell back to an older release"
latest_nightly_tag=browser-149.0.7700.2-next.20261202
for stray in release-list.json release-list.unsigned.json; do
  both_lists=$(release "$latest_nightly_tag" false 2026-12-02T10:00:00Z 43 release-list.next.json "$stray")
  marked=${both_lists/\"prerelease\":false/\"prerelease\":true}
  FAKE_RELEASES="[$newer, $nightly, $marked]" passes "stable history with a stray $stray on a nightly release"
  [[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "Stable history selected the nightly release"
  FAKE_RELEASES="[$newer, $nightly, $marked]" passes "the newest nightly release with a stray $stray" next
  [[ $(<"$work/stdout") == "$latest_nightly_tag 43" ]] || fail "Nightly history selected the older list"
  for channel in stable next; do
    FAKE_RELEASES="[$newer, $nightly, $both_lists]" list_refused "holds list assets for both channels" \
      "ambiguous channel metadata with both list types" "$channel"
    [[ ! -e $work/log/downloaded ]] || fail "Fetched a predecessor with ambiguous channel metadata"
  done
done

# The tag and prerelease flag keep the newest nightly in its history even
# if an asset for the stable channel is all that remains.
stray_stable=$(PRERELEASE=true release "$latest_nightly_tag" false 2026-12-02T10:00:00Z 44 release-list.unsigned.json)
FAKE_RELEASES="[$newer, $nightly, $stray_stable]" list_refused \
  "$latest_nightly_tag, has no release-list.next.json" "a nightly release carrying only a stable list asset" next
[[ ! -e $work/log/downloaded ]] || fail "Nightly history fell back to an older release"
FAKE_RELEASES="[$newer, $nightly, $stray_stable]" passes "stable history beside a nightly release without its list"
[[ $(<"$work/stdout") == "browser-149.0.7700.2 21" ]] || fail "Stable history selected the nightly release"

# When two releases were published together, the release id settles the tie.
# Deliberately give the greater id to the tag that sorts first.
tied=$(release browser-149.0.7700.1 false 2026-11-08T10:00:00Z 100 release-list.json)
non_browser=$(release notes-2 false 2026-12-01T10:00:00Z 200 SHA256SUMS)
FAKE_RELEASES="[$newer, $non_browser, $tied]" run || fail "The earlier list in a tie was refused"
[[ $(<"$work/stdout") == "browser-149.0.7700.1 100" ]] || fail "The newest browser release was not chosen by id"

retagged=${newer/browser-149.0.7700.2/browser-149.0.7700.2-2a}
invalid_tag="is not a valid browser release tag"
FAKE_RELEASES="[$older, $retagged]" list_refused \
  "browser-149.0.7700.2-2a $invalid_tag" \
  "a newer published browser release retagged after serving a list"
[[ ! -e $work/log/downloaded ]] || fail "Downloaded the older list after the newer release was retagged"

retagged_prerelease=${retagged/\"prerelease\":false/\"prerelease\":true}
retagged_without_list=$(release browser-149.0.7700.2-2a false 2026-11-08T10:00:00Z 20 SHA256SUMS)
mistyped_prefix=$(release brower-149.0.7700.2 false 2026-11-08T10:00:00Z 20 release-list.json)
unsigned_only=$(release brower-149.0.7700.2 false 2026-11-08T10:00:00Z 20 release-list.unsigned.json)
for changed in "$retagged_prerelease" "$retagged_without_list" "$mistyped_prefix" "$unsigned_only"; do
  FAKE_RELEASES="[$older, $changed]" list_refused "$invalid_tag" "an edited newer release: $changed"
  [[ ! -e $work/log/downloaded ]] || fail "Downloaded the older list after the newer release was edited"
done

FAKE_REFS='[{"ref":"refs/heads/release-list","object":{"type":"commit","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}]' \
  list_refused "the release-list branch already serves a list" "no published browser release remains in the listing"

# Vary the ids, the order of tied releases and the number of list assets on
# the winning release. A newer date always outranks a greater id.
node -e '
  const assetDigest = process.argv[1]
  for (let rotation = 0; rotation < 5; rotation++) {
    for (let assetCount = 0; assetCount < 3; assetCount++) {
      const id = 50 + rotation * 11 + assetCount
      const winnerTag = "browser-149.0.7700." + rotation
      const make = (id, tag_name, published_at, count = 1) => ({
        id, tag_name, published_at, draft: false,
        assets: Array.from({ length: count }, (_, index) => ({
          id: 1000 + id + index, name: "release-list.json", digest: assetDigest
        }))
      })
      const date = "2026-11-08T10:00:00Z"
      const releases = [
        make(id, winnerTag, date, assetCount),
        make(id - 1, "browser-149.0.7700.20", date),
        make(id - 2, "browser-149.0.7700.21-5", date),
        make(id + 7, "browser-149.0.7700.30", "2026-11-01T10:00:00Z"),
        make(id + 9, "notes-31", "2026-11-12T10:00:00Z", 0)
      ]
      const permuted = releases.map((_, index) => releases[(index * (assetCount + 1) + rotation) % releases.length])
      console.log([winnerTag, assetCount === 1 ? 1000 + id : "none", JSON.stringify(permuted)].join("\t"))
    }
  }
' "sha256:$(sha256sum <"$work/served.json" | cut -d " " -f 1)" >"$work/listings"
while IFS=$'\t' read -r expected_tag expected_id listing; do
  if [[ $expected_id == none ]]; then
    FAKE_RELEASES=$listing list_refused "$expected_tag, has no release-list.json" "a generated listing without one winning list"
  else
    FAKE_RELEASES=$listing passes "a generated listing with one winning list"
    [[ $(<"$work/stdout") == "$expected_tag $expected_id" ]] || fail "The generated listing picked another release"
    cmp -s "$work/served.json" "$work/earlier.json" || fail "The generated listing fetched different bytes"
  fi
done <"$work/listings"

newline_out=$work/$'earlier\nlist.json'
FAKE_RELEASES="[$newer]" OUT=$newline_out passes "an output file with a newline"
cmp -s "$work/served.json" "$newline_out" || fail "The list at the newline path has different bytes"
rm -- "$newline_out"

bad_digest=${newer//sha256:/sha256:0}
FAKE_RELEASES="[$bad_digest]" list_refused "of the SHA-256 GitHub keeps for it" "a list with an invalid digest"
printf 'different bytes\n' >"$work/served.json"
FAKE_RELEASES="[$newer]" list_refused "as downloaded, is not the file GitHub keeps" "a list with a different digest"

# A newest release without a list, or a failed answer, writes no list.
FAKE_RELEASES="[$older, $(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 SHA256SUMS)]" \
  list_refused "browser-149.0.7700.2, has no release-list.json" "a newest release without a list"
FAKE_RELEASES="[$(release browser-149.0.7700.2 false 2026-11-08T10:00:00Z 20 release-list.json release-list.json)]" \
  list_refused "has no release-list.json" "a release with two lists"
FAKE_PAGES_FAIL=1 list_refused "cannot be read" "a page that cannot be read"
token_kept "a page that cannot be read"
# A step that fails while the releases are read fails the fetch, rather than
# taking the run for the first release's.
for tool in awk sort; do
  FAKE_TOOL_FAILS=$tool FAKE_RELEASES="[$older, $newer]" list_refused "the releases of o/r cannot be read" \
    "$tool failing while the releases are read"
done
FAKE_RELEASES="[$newer]" FAKE_ASSET_FAILS=1 list_refused "cannot be downloaded" "a failed download"

# An out file that exists is never written over.
touch "$work/earlier.json"
if PATH=$work/bin:$PATH FAKE_LOG=$work/log GITHUB_TOKEN=$token bash "$here/earlier-list.sh" o/r "$work/earlier.json" \
  2>"$work/stderr"; then
  fail "Not refused: an existing out file"
fi
grep -qF "exists already" "$work/stderr" || fail "An existing out file was not named"

echo "earlier-list.sh: every case passed"
