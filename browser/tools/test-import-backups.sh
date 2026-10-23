#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Exercises import.sh with real git branches and a fixed clock, so three
# imports share one timestamp however long each one takes.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$browser_dir" "$work/browser"
: >"$work/browser/patches/series"
# The fixture checkout pins no dependency to patch.
find "$work/browser/patches" -mindepth 1 -type d -prune -exec rm -rf {} +
src=$work/src
mkdir -p "$src/chrome" "$work/clock"
: >"$work/.gclient"
version=$(pinned_version)
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' \
  "$major" "$minor" "$build" "$patch" >"$src/chrome/VERSION"
git -C "$src" init -q
git -C "$src" config user.name "Import test"
git -C "$src" config user.email "test@example.invalid"
git -C "$src" add chrome/VERSION
git -C "$src" commit -q -m "Release fixture"
git -C "$src" tag "$version"
git -C "$src" switch -q -c xrio

printf '#!/usr/bin/env bash\nprintf "%%s\\n" "20000101T000000Z"\n' >"$work/clock/date"
chmod +x "$work/clock/date"
tips=()
for round in 1 2 3; do
  echo "$round" >>"$src/change.txt"
  git -C "$src" add change.txt
  git -C "$src" commit -q -m "Change $round"
  tips+=("$(git -C "$src" rev-parse HEAD)")
  if ! env PATH="$work/clock:$PATH" "$work/browser/tools/import.sh" "$src" >"$work/import.log" 2>&1; then
    cat "$work/import.log" >&2
    die "import $round failed with the clock held fixed"
  fi
  [[ $(git -C "$src" rev-parse xrio) == $(git -C "$src" rev-parse "$version") ]] ||
    die "import $round did not restore the release fixture"
done

for index in 0 1 2; do
  backup=xrio-backup-20000101T000000Z
  (( index == 0 )) || backup=$backup-$index
  [[ $(git -C "$src" rev-parse "refs/heads/$backup") == "${tips[$index]}" ]] ||
    die "$backup did not retain its original commit"
done
[[ $(git -C "$src" branch --list 'xrio-backup-*' | wc -l) -eq 3 ]] ||
  die "the imports did not create exactly three backups"
echo "Three imports with a fixed clock retained all three previous tips."
