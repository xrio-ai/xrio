#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Exercises check-followed-upstream.sh on real git repositories standing in for
# a Chromium checkout: src, with one dependency as a gitlink as Chromium's are.
# It needs no Chromium checkout. It also checks, without one, that the
# repository's own list is well formed and names followers that exist, and that
# each upstream file the Persona library's entries or its rules cite has a line
# with the citing follower.
#
#   browser/tools/test-followed-upstream.sh
set -uo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

failures=0
pass() { echo "ok: $1"; }
fail() { echo "FAILED: $1"; failures=$((failures + 1)); }

# The repository's own list, as staging will read it.
repository=$browser_dir/..
listed=0
while IFS= read -r line || [[ -n $line ]]; do
  [[ -z $line || $line == \#* ]] && continue
  listed=$((listed + 1))
  read -r _ file blob follower extra <<<"$line"
  [[ -n ${follower:-} && -z ${extra:-} && $blob =~ ^[0-9a-f]{40}$ ]] || fail "'$line' is not a repository, a file, a blob and a follower"
  [[ -e $repository/${follower:-missing} ]] || fail "the follower of $file, ${follower:-missing}, does not exist"
done <"$browser_dir/followed_upstream.txt"
if (( listed > 0 )); then pass "the list's $listed lines are well formed and name followers that exist"; else fail "the list has no lines"; fi

# The Persona library's entries, and the rules in its source that judge them,
# cite the upstream files their values come from at a pinned revision. Each
# must be followed by what cites it, or a change to it would leave the values
# as they are. A citation of Chromium, ANGLE or Dawn in any other form is
# refused, since nothing could say which file of which repository it holds to
# the list. A URL ends at a quote, a space, a comma or a closing parenthesis,
# and without a sentence's last period, as a comment writes one. Prints what it
# finds; the failures count in the shell that runs it.
#   check_citations <follower> <list> <citing file>...
check_citations() {
  local follower=$1 list=$2 url upstream file count cited='' refused=$failures
  shift 2
  local chromium='^https://chromium\.googlesource\.com/chromium/src/\+/refs/tags/[0-9.]+/([^#?]+)'
  local dawn='^https://dawn\.googlesource\.com/dawn/\+/[0-9a-f]{40}/([^#?]+)'
  local citation='https?://(([a-z0-9.-]*googlesource\.com|source\.chromium\.org)/|github\.com/(chromium|google/dawn|google/angle)/)[^"[:space:],)]+'
  while IFS= read -r url; do
    [[ -n $url ]] || continue
    if [[ $url =~ $chromium ]]; then
      upstream=.
    elif [[ $url =~ $dawn ]]; then
      upstream=third_party/dawn
    else
      fail "$follower cites $url, in a form this test cannot read as a repository and a file"
      continue
    fi
    file=${BASH_REMATCH[1]}
    cited+="$upstream $file"$'\n'
    awk -v repository="$upstream" -v file="$file" -v follower="$follower" '$1 == repository && $2 == file && $4 == follower { found = 1 } END { exit !found }' "$list" ||
      fail "$follower cites $url, and no line of the list has $follower as its follower for that file"
  done <<<"$(cat "$@" | grep -oE "$citation" | sed 's/\.$//' | LC_ALL=C sort -u || true)"
  count=$(printf '%s' "$cited" | LC_ALL=C sort -u | grep -c . || true)
  echo "$follower cites $count upstream files this test can read"
  if (( failures > refused )); then return; fi
  if (( count > 0 )); then pass "the list names each file $follower cites"; else fail "$follower cites no upstream file"; fi
}
check_citations packages/engine/personas "$browser_dir/followed_upstream.txt" "$repository"/packages/engine/personas/*.json
check_citations packages/engine/src/PersonaLibrary.ts "$browser_dir/followed_upstream.txt" "$repository/packages/engine/src/PersonaLibrary.ts"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/browser"
cp -R "$browser_dir/tools" "$work/browser/tools"
tool=$work/browser/tools/check-followed-upstream.sh
version=9.0.1.2
echo "$version" >"$work/browser/chromium_version.txt"
record=$work/browser/followed_upstream.txt

src=$work/chromium/src
dep=$src/third_party/dep
mkdir -p "$src/chrome" "$src/lib" "$dep/lib"
: >"$work/chromium/.gclient"
printf 'MAJOR=9\nMINOR=0\nBUILD=1\nPATCH=2\n' >"$src/chrome/VERSION"
for repo in "$src" "$dep"; do
  git init -q "$repo"
  git -C "$repo" config user.name "Followed upstream test"
  git -C "$repo" config user.email test@example.invalid
  git -C "$repo" config commit.gpgsign false
done
echo "src's table" >"$src/lib/table.cc"
echo "src's gone file" >"$src/lib/gone.cc"
echo "dep's port source" >"$dep/lib/port.cc"
git -C "$dep" add lib
git -C "$dep" commit -q -m "The dependency's first revision"
git -C "$src" add chrome lib
git -C "$src" update-index --add --cacheinfo "160000,$(git -C "$dep" rev-parse HEAD),third_party/dep"
git -C "$src" commit -q -m "The first release"

table=$(git -C "$src" rev-parse HEAD:lib/table.cc)
gone=$(git -C "$src" rev-parse HEAD:lib/gone.cc)
port=$(git -C "$dep" rev-parse HEAD:lib/port.cc)
write_record() {
  printf '%s\n' "# A comment the update keeps." "" \
    ". lib/table.cc $table xrio/table.cc" \
    ". lib/gone.cc $gone xrio/gone.cc" \
    "third_party/dep lib/port.cc $port xrio/port.cc" >"$record"
}

# The citation check itself, on a stand-in library: a file with a line, once
# with a line's anchor, a file without one, and two forms it cannot read.
stand_in=$work/library
mkdir -p "$stand_in"
printf '{ "a": "https://dawn.googlesource.com/dawn/+/%040d/src/listed.cpp", "b": "https://dawn.googlesource.com/dawn/+/%040d/src/listed.cpp#12" }\n' 0 0 >"$stand_in/listed.json"
printf '{ "reference": "https://chromium.googlesource.com/chromium/src/+/refs/tags/1.2.3.4/lib/unlisted.cc" }\n' >"$stand_in/unlisted.json"
printf '{ "reference": "https://chromium.googlesource.com/angle/angle/+/%040d/src/Shader.cpp" }\n' 0 >"$stand_in/angle.json"
printf '{ "reference": "https://source.chromium.org/chromium/chromium/src/+/refs/tags/1.2.3.4:lib/elsewhere.cc" }\n' >"$stand_in/elsewhere.json"
printf 'third_party/dawn src/listed.cpp %040d packages/engine/personas\n' 0 >"$work/stand-in-list.txt"
findings=$(check_citations packages/engine/personas "$work/stand-in-list.txt" "$stand_in"/*.json)
for text in "angle/angle/+/.*in a form this test cannot read" "source.chromium.org/.*in a form this test cannot read" "lib/unlisted.cc, and no line of the list"; do
  if grep -q "$text" <<<"$findings"; then pass "the citation check reports $text"; else fail "the citation check does not report $text: $findings"; fi
done
if grep -q "src/listed.cpp.*no line" <<<"$findings"; then fail "the citation check refused a file with a line: $findings"; else pass "the citation check passes a file with a line"; fi
if grep -q "packages/engine/personas cites 2 upstream files" <<<"$findings"; then pass "the citation check counts files, not URLs"; else fail "the citation check counts otherwise: $findings"; fi
if grep -q "names each file" <<<"$findings"; then fail "the citation check passed after refusing a citation: $findings"; else pass "the citation check does not pass after refusing a citation"; fi

# The same check on a stand-in source file, whose comments end URLs with
# punctuation, against a list whose lines name it or another follower.
printf '%s\n' \
  "// (https://dawn.googlesource.com/dawn/+/$(printf '%040d' 0)/src/listed.cpp)," \
  "// as https://chromium.googlesource.com/chromium/src/+/refs/tags/1.2.3.4/lib/sentence.cc." \
  "// (https://chromium.googlesource.com/chromium/src/+/refs/tags/1.2.3.4/lib/other.cc, and so on)" >"$work/Rules.ts"
printf '%s\n' \
  "third_party/dawn src/listed.cpp $(printf '%040d' 0) packages/Rules.ts" \
  ". lib/sentence.cc $(printf '%040d' 0) packages/Rules.ts" \
  ". lib/other.cc $(printf '%040d' 0) packages/Rules.ts" >"$work/source-list.txt"
findings=$(check_citations packages/Rules.ts "$work/source-list.txt" "$work/Rules.ts")
if grep -q "packages/Rules.ts cites 3 upstream files" <<<"$findings" && grep -q "names each file" <<<"$findings"; then
  pass "the citation check reads a URL a comment's punctuation ends"
else
  fail "the citation check misreads a URL a comment's punctuation ends: $findings"
fi
sed -i.old 's#packages/Rules.ts$#packages/engine/personas#' "$work/source-list.txt" && rm -f "$work/source-list.txt.old"
findings=$(check_citations packages/Rules.ts "$work/source-list.txt" "$work/Rules.ts")
if grep -q "lib/sentence.cc, and no line of the list has packages/Rules.ts as its follower" <<<"$findings"; then
  pass "the citation check refuses a file listed only for another follower"
else
  fail "the citation check passes a file listed only for another follower: $findings"
fi

# Moves the release tag to a new release of src and the dependency, in which
# each given file changes, as a new Chromium version moves its pins.
new_release() {
  local path
  for path in "$@"; do echo "changed" >"$src/$path"; done
  if [[ -n $(git -C "$dep" status --porcelain) ]]; then
    git -C "$dep" add lib
    git -C "$dep" commit -q -m "A later revision"
  fi
  git -C "$src" add lib
  git -C "$src" update-index --add --cacheinfo "160000,$(git -C "$dep" rev-parse HEAD),third_party/dep"
  git -C "$src" commit -q -m "A later release"
  git -C "$src" tag "$version"
}

expect_pass() {
  local name=$1 output
  shift
  if output=$("$@" 2>&1); then pass "$name"; else fail "$name: $output"; fi
}
# Runs the command, and fails unless it fails with the given text in its output.
expect_refusal() {
  local name=$1 text=$2 output
  shift 2
  if output=$("$@" 2>&1); then
    fail "$name: it passed"
  elif [[ $output != *"$text"* ]]; then
    fail "$name: it said: $output"
  else
    pass "$name"
  fi
}

write_record
expect_refusal "a checkout without the release's tag is refused" "has no tag $version" "$tool" "$src"
git -C "$src" tag "$version"
expect_pass "unchanged files pass" "$tool" "$src"
expect_refusal "a file with another blob than the release's is listed" "lib/table.cc changed in $version, which xrio/table.cc follows: git -C $src diff" \
  bash -c "sed -i.old 's/$table/$port/' '$record' && rm -f '$record.old' && '$tool' '$src'"

git -C "$src" tag -d "$version" >/dev/null
write_record
new_release lib/table.cc third_party/dep/lib/port.cc
expect_refusal "a change in src is listed" "lib/table.cc changed in $version" "$tool" "$src"
expect_refusal "a change in a dependency, at the revision the release pins, is listed" \
  "third_party/dep/lib/port.cc changed in $version, which xrio/port.cc follows: git -C $dep diff $port" "$tool" "$src"
expect_refusal "the refusal says what to do" "differs from $version, on 2 of its 3 lines" "$tool" "$src"
# The new blobs, and the check after the update, read the release's objects, so
# a patch on top of them, in a dependency or in src, changes nothing.
released_table=$(git -C "$src" rev-parse "refs/tags/$version:lib/table.cc")
released_port=$(git -C "$dep" rev-parse HEAD:lib/port.cc)
git -C "$dep" switch -q -c xrio
echo "patched" >"$dep/lib/port.cc"
git -C "$dep" add lib
git -C "$dep" commit -q -m "A patch on the dependency's own branch"
git -C "$src" switch -q -c xrio
echo "patched" >"$src/lib/table.cc"
git -C "$src" add lib
git -C "$src" commit -q -m "A patch on src's own branch"
expect_pass "--update records the release's blobs" "$tool" --update "$src"
expect_pass "the check passes once they are recorded" "$tool" "$src"
if grep -qxF ". lib/table.cc $released_table xrio/table.cc" "$record"; then pass "--update records src's blob at the release, not on its branch"; else fail "--update recorded another blob for src's file"; fi
if grep -qxF "third_party/dep lib/port.cc $released_port xrio/port.cc" "$record"; then pass "--update records a dependency's blob at the revision the release pins, not on its branch"; else fail "--update recorded another blob for the dependency's file"; fi
git -C "$src" switch -q --detach "refs/tags/$version"
git -C "$src" branch -q -D xrio
if grep -qxF "# A comment the update keeps." "$record" && grep -qxF "" "$record"; then pass "--update keeps comments and blank lines"; else fail "--update lost a comment or a blank line"; fi
if grep -q "$table" "$record"; then fail "--update left an old blob"; else pass "--update replaces the old blobs"; fi
git -C "$dep" switch -q --detach "$(git -C "$src" rev-parse "refs/tags/$version:third_party/dep")"

git -C "$src" tag -d "$version" >/dev/null
git -C "$src" rm -q lib/gone.cc
git -C "$src" commit -q -m "A release without a followed file"
git -C "$src" tag "$version"
before=$(cat "$record")
expect_refusal "a file the release no longer has is listed" "$version has no lib/gone.cc, which xrio/gone.cc follows" "$tool" "$src"
expect_refusal "--update does not hide a file the release no longer has" "gone from $version" "$tool" --update "$src"
if [[ $(cat "$record") == "$before" ]]; then pass "--update leaves that line for a person to change"; else fail "--update changed the list"; fi

printf '. lib/table.cc notablob xrio/table.cc\n' >"$record"
expect_refusal "a line without a blob is refused" "is not a repository, a file, a blob and a follower" "$tool" "$src"
printf '. lib/table.cc %s\n' "$table" >"$record"
expect_refusal "a line without a follower is refused" "is not a repository, a file, a blob and a follower" "$tool" "$src"
printf 'third_party/dep lib/port.cc %s xrio/port.cc\n' "$port" >"$record"
mv "$dep/.git" "$work/dep.git"
expect_refusal "a repository the release pins and the checkout lacks is sent to sync" "is not a repository: sync the checkout" "$tool" "$src"
mv "$work/dep.git" "$dep/.git"
mkdir -p "$src/third_party/unpinned"
git init -q "$src/third_party/unpinned"
printf 'third_party/unpinned lib/x.cc %s xrio/x.cc\n' "$table" >"$record"
expect_refusal "a repository the release does not pin is refused" "is no dependency of $version" "$tool" "$src"
# A dependency synced to another release lacks the revision this one pins, which
# says nothing of the file, so it is no file gone from the release.
printf 'third_party/dep lib/port.cc %s xrio/port.cc\n' "$port" >"$record"
pinned_objects=$(git -C "$dep" rev-parse --absolute-git-dir)/objects
mv "$pinned_objects" "$pinned_objects.moved"
mkdir -p "$pinned_objects"
expect_refusal "a dependency without the revision the release pins is sent to sync" "run sync.sh first" "$tool" "$src"
rm -rf "$pinned_objects"
mv "$pinned_objects.moved" "$pinned_objects"
# A directory's line records its tree, so a new file in it counts.
printf '. lib %s xrio/table.cc\n' "$(git -C "$src" rev-parse "refs/tags/$version:lib")" >"$record"
expect_pass "a directory's tree is compared" "$tool" "$src"
printf '. lib %s xrio/table.cc\n' "$table" >"$record"
expect_refusal "a directory with another tree is listed" "lib changed in $version" "$tool" "$src"
# A last line without its newline counts.
printf '. lib/table.cc %s xrio/table.cc' "$(git -C "$src" rev-parse "refs/tags/$version:lib/table.cc")" >"$record"
expect_pass "a last line without its newline is read" "$tool" "$src"
printf '. lib/table.cc %s xrio/table.cc' "$table" >"$record"
expect_refusal "a last line without its newline counts" "lib/table.cc changed in $version" "$tool" "$src"

if (( failures > 0 )); then
  echo "$failures checks failed"
  exit 1
fi
echo "All checks passed"
