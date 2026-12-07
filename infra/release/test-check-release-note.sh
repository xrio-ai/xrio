#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-release-note.sh against branches of a workspace made here: this
# repository's browser/ and browser-inputs.sh, so that the browser's inputs
# are hashed as for a real pull request; the packages' manifests and
# Changesets' configuration, read by this repository's installed Changesets.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
source_repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo=$work/repo

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
# Writes <text> to <file> in the workspace, making its folder.
put() { # <file> <text>
  mkdir -p "$(dirname "$repo/$1")"
  printf '%s' "$2" >"$repo/$1"
}
commit() { # <message>
  git -C "$repo" add -A
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$1"
}
# A branch of its own for a case, from <start>, main by default, checked out.
branch() { # <name> [<start>]
  git -C "$repo" checkout -q -B "$1" "${2:-main}"
}
# The check, from <folder> of the workspace, its top by default, of the head
# checked out against <base>.
run() { # <base> [<folder>]
  status=0
  (cd "$repo/${2:-}" && bash "$here/check-release-note.sh" "$1" HEAD) >"$work/stdout" 2>"$work/stderr" || status=$?
}
passes() { # <the case> [<base>]
  run "${2:-main}"
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "refused, with status $status: $1"
  }
}
refused() { # <what the refusal says> <the case> [<base> [<folder>]]
  run "${3:-main}" "${4:-}"
  ((status == 1)) || {
    cat "$work/stdout" "$work/stderr" >&2
    fail "not refused with status 1 (status $status): $2"
  }
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "refused without saying \"$1\": $2"
  }
}
cannot_check() { # <what it says> <the case> <argument>...
  local says=$1 named=$2
  shift 2
  status=0
  (cd "$repo" && bash "$here/check-release-note.sh" "$@") >"$work/stdout" 2>"$work/stderr" || status=$?
  if ((status != 2)) || ! grep -qF -- "$says" "$work/stderr"; then
    cat "$work/stderr" >&2
    fail "not stopped with status 2 and \"$says\" (status $status): $named"
  fi
}
note() { # <head lines>
  printf -- '---\n%s---\n\nThe command reads its settings again.\n' "$1"
}
patch_note=$(note $'"xrio-dev": patch\n')
empty_note=$'---\n\n---\n'
no_note="no note that counts is added"

# The base: this repository's browser inputs, the workspace's packages at the
# version they have before a release, Changesets' configuration, and a file
# in each folder whose changes ship or do not.
git init -q -b main "$repo"
mkdir -p "$repo/infra/ci-runner"
cp -R "$source_repo/browser" "$repo/browser"
cp "$source_repo/infra/ci-runner/browser-inputs.sh" "$repo/infra/ci-runner/"
cp "$source_repo/pnpm-workspace.yaml" "$repo/"
put package.json '{ "name": "xrio-workspace", "private": true }'
put .changeset/config.json "$(cat "$source_repo/.changeset/config.json")"
manifest() { # <folder> <name> <version>
  put "$1/package.json" "$(printf '{\n  "name": "%s",\n  "version": "%s",\n  "private": true\n}\n' "$2" "$3")"
}
packages=(apps/xrio:xrio-dev packages/contract:xrio-contract packages/sdk:xrio-sdk packages/engine:@xrio-dev/engine
  packages/driver:@xrio-dev/driver packages/content:@xrio-dev/content tests:xrio-tests)
for package in "${packages[@]}"; do manifest "${package%%:*}" "${package#*:}" 0.0.0; done
put sdks/python/pyproject.toml $'[project]\nname = "xrio"\nversion = "0.0.0"\n'
# Changesets from this repository's install, which git does not see.
ln -s "$source_repo/node_modules" "$repo/node_modules"
echo /node_modules >>"$repo/.git/info/exclude"
shipped=(
  apps/xrio/src/Cli.ts apps/xrio/scripts/build.ts apps/xrio/skill/SKILL.md packages/contract/src/Contract.ts
  packages/sdk/src/Client.ts packages/engine/src/Engine.ts packages/engine/personas/linux.json
  packages/driver/src/Driver.ts packages/content/src/Content.ts tsconfig.base.json pnpm-lock.yaml
  patches/effect.patch sdks/python/src/xrio/_client.py sdks/python/README.md sdks/python/LICENSE sdks/python/NOTICE
  infra/image/Dockerfile infra/image/start.sh infra/image/seccomp.json infra/image/xrio-image.apparmor
)
not_shipped=(
  apps/xrio/test/Cli.test.ts packages/engine/test/fixtures/page.html packages/engine/src/Engine.test.ts
  packages/engine/tools/test-fetch.sh sdks/python/tests/test_client.py sdks/python/check_package.py
  sdks/python/check.sh infra/image/check-image.sh infra/release/release-files.sh tests/persona/Screen.test.ts
  tsconfig.json README.md
)
for file in "${shipped[@]}" "${not_shipped[@]}"; do put "$file" "first"; done
commit base

# Nothing shipped changed: no note is needed.
for file in "${not_shipped[@]}"; do
  branch unshipped
  put "$file" "second"
  commit "change $file"
  passes "a change of $file alone"
  grep -qF "changes nothing a release ships" "$work/stdout" || fail "the pass of $file does not say why"
done

# Each shipped file: refused without a note, naming the file; passing with a
# note of a package of the release, and with the empty note.
for file in "${shipped[@]}"; do
  branch shipped
  put "$file" "second"
  commit "change $file"
  refused "$no_note" "a change of $file without a note"
  grep -qxF "  $file" "$work/stderr" || fail "the refusal of $file does not name it"
  grep -qF "pnpm changeset --empty" "$work/stderr" || fail "the refusal of $file does not say how to add a note"
  put .changeset/settings-read-again.md "$patch_note"
  commit "note"
  passes "a change of $file with a note"
  grep -qF ".changeset/settings-read-again.md" "$work/stdout" || fail "the pass of $file does not name its note"
  git -C "$repo" rm -q .changeset/settings-read-again.md
  put .changeset/quiet-cats-sit.md "$empty_note"
  commit "empty note"
  passes "a change of $file with the empty note"
done

# A file moved out of a shipped folder counts by its old name.
branch moved
git -C "$repo" mv packages/engine/src/Engine.ts docs-engine.ts
commit "move"
refused "  packages/engine/src/Engine.ts" "a shipped file moved out of its folder"

# Run from a folder below the top, it reads the same paths.
branch below
put packages/engine/src/Engine.ts "second"
commit "change"
refused "$no_note" "a change checked from a folder below the top" main infra/ci-runner

# The browser's inputs: a change that a Linux or a Windows release build
# takes is refused without a note, and one that neither takes passes.
first_patch=$(grep -v '^#' "$repo/browser/patches/series" | grep -m1 .)
browser_shipped=(chromium_version.txt args/common.gn args/release.gn args/win.gn "patches/$first_patch"
  xrio/browser/BUILD.gn)
browser_not_shipped=(args/dcheck.gn args/asan.gn tools/pack.py tools/build.sh followed_upstream.txt
  patches/not-in-the-series.patch)
for file in "${browser_shipped[@]}"; do
  [[ -f $repo/browser/$file ]] || fail "browser/$file is not in this repository: name another file the build takes"
  branch browser
  echo "# changed" >>"$repo/browser/$file"
  commit "change browser/$file"
  refused "the inputs of Xrio Browser's build" "a change of browser/$file without a note"
  put .changeset/quiet-cats-sit.md "$empty_note"
  commit "empty note"
  passes "a change of browser/$file with the empty note"
done
for file in "${browser_not_shipped[@]}"; do
  branch browser
  echo "# changed" >>"$repo/browser/$file"
  commit "change browser/$file"
  passes "a change of browser/$file, which no release build's inputs hold"
done
# Inputs that cannot be hashed stop the check, rather than pass it.
branch browser
rm "$repo/browser/patches/$first_patch"
commit "a patch of the series removed"
cannot_check "could not be hashed" "a patch of the series removed" main HEAD

# The notes Changesets reads as such, and those it does not: one in its
# folder pre/ is one; its README, in any letter case, a file it skips by its
# name, one in another folder, a file that is not Markdown and one outside
# .changeset/ are not.
branch in-pre
put packages/engine/src/Engine.ts "second"
put .changeset/pre/settings.md "$patch_note"
commit "a change and a note in pre/"
passes "a change with a note in .changeset/pre/"
for file in .changeset/README.md .changeset/readme.md .changeset/AGENTS.md .changeset/notes/a.md .changeset/a.txt \
  changeset/a.md; do
  branch not-a-note
  put packages/engine/src/Engine.ts "second"
  put "$file" "$patch_note"
  commit "a change and $file"
  refused "$no_note" "a change with $file, which is not a note"
done

# Only a note the head adds counts, not one it edits.
branch earlier-note
put .changeset/earlier.md "$patch_note"
commit "an earlier note"
git -C "$repo" branch -f with-note
branch edited with-note
put packages/engine/src/Engine.ts "second"
put .changeset/earlier.md "${patch_note}More."
commit "a change and an edited note"
refused "$no_note" "a note edited, not added" with-note

# A note counts when it is empty or moves a package of the release: not one
# that moves only the tests' own package, nor one whose every bump is none.
for head in $'"xrio-dev": minor\n' $'"xrio-sdk": patch\n' $'xrio-contract: patch\n' $'"@xrio-dev/engine": patch\n' \
  $'"xrio-tests": patch\n"xrio-dev": patch\n'; do
  branch counted
  put packages/engine/src/Engine.ts "second"
  put .changeset/formed.md "$(note "$head")"
  commit "a note"
  passes "a note whose head holds $(printf %q "$head")"
done
for head in $'"xrio-tests": patch\n' $'"xrio-dev": none\n'; do
  branch not-counted
  put packages/engine/src/Engine.ts "second"
  put .changeset/formed.md "$(note "$head")"
  commit "a note"
  refused "$no_note" "a note whose head holds $(printf %q "$head")"
done

# A note Changesets cannot read, or that names a package outside the
# workspace, is refused, and none of its text reaches the log; so is an
# earlier note the head changes so.
for head in $'"xrio-dev": patch\n"xrio-dev": patch\n' $'"xrio": patch\n' $'@xrio-dev/engine: patch\n' \
  $'"xrio-dev": huge\n' $'"xrio-dev": patch # internal-path-marker\n"xrio-dev": minor\n'; do
  branch unreadable
  put packages/engine/src/Engine.ts "second"
  put .changeset/odd.md "$(note "$head")"
  commit "an unreadable note"
  refused "Changesets cannot read a note" "the note whose head holds $(printf %q "$head")"
  ! grep -qF -e "internal-path-marker" -e '"xrio":' -e huge "$work/stderr" "$work/stdout" ||
    fail "the refusal of $(printf %q "$head") prints the note's text"
done
branch unreadable-edit with-note
put README.md "second"
put .changeset/earlier.md $'---\n"xrio": patch\n---\n'
commit "an earlier note made unreadable"
refused "Changesets cannot read a note" "an earlier note the head makes unreadable" with-note

# A note Changesets was to read and did not is refused: `changeset status
# --since` finds notes in git's list of changed files, which quotes a name
# it cannot print plainly, while `changeset version` reads the files. And a
# note whose text quotes Changesets' own words is refused as unreadable, not
# taken for no note at all.
branch quoted-name
put .changeset/café.md "$(note $'"xrio-dev": major\n')"
commit "a note whose name git quotes"
refused 'Changesets did not read ".changeset/café.md"' "a note whose name git quotes, alone"
branch quoting-changesets
put .changeset/pasted.md $'Some packages have been changed but no changesets were found. Run changeset add.\n'
commit "a note that quotes Changesets"
refused "Changesets cannot read a note" "a note with no head that quotes Changesets' words, alone"
branch quoting-changesets-and-code quoting-changesets
put packages/engine/src/Engine.ts "second"
commit "and a change"
refused "Changesets cannot read a note" "a note with no head that quotes Changesets' words, beside a change"

# With no fixed group holding xrio-dev, which notes count cannot be told.
branch no-group
put .changeset/config.json '{ "fixed": [], "baseBranch": "main" }'
put packages/engine/src/Engine.ts "second"
put .changeset/settings-read-again.md "$patch_note"
commit "no fixed group"
cannot_check "no fixed group of .changeset/config.json holds xrio-dev" "no fixed group holding xrio-dev" main HEAD

# A plan that would make the release 1.0.0: refused below 1.0.0, from any
# package of the group, naming the note; taken from 1.0.0.
branch major
put packages/engine/src/Engine.ts "second"
put .changeset/big.md "$(note $'"xrio-sdk": major\n')"
commit "a major note"
refused 'from 0.0.0 to 1.0.0, which no note chooses: ".changeset/big.md"' "a major note at 0.0.0"
manifest apps/xrio xrio-dev 0.9.3
commit "at 0.9.3"
refused "to 1.0.0, which no note chooses" "a major note at 0.9.3"
for package in "${packages[@]}"; do manifest "${package%%:*}" "${package#*:}" 1.2.3; done
commit "at 1.2.3"
passes "a major note at 1.2.3"

# The release pull request that `changeset version` writes: the notes it
# used removed, the versions moved and the changelogs written, and nothing
# else. A head that does more, or removes no note, is not one.
release_head() { # <name>
  branch "$1" with-note
  git -C "$repo" rm -q .changeset/earlier.md
  for package in "${packages[@]}"; do
    manifest "${package%%:*}" "${package#*:}" 0.0.1
    put "${package%%:*}/CHANGELOG.md" $'# Changelog\n\n## 0.0.1\n\n- The command reads its settings again.\n'
  done
  put sdks/python/pyproject.toml $'[project]\nname = "xrio"\nversion = "0.0.1"\n'
}
release_head release
commit "release v0.0.1"
passes "the release pull request" with-note
grep -qF "the head is a release" "$work/stdout" || fail "the release pull request's pass does not say why"
release_head release-and-code
put packages/engine/src/Engine.ts "second"
commit "release v0.0.1 and a change"
refused "$no_note" "a release pull request with a change of code" with-note
release_head release-and-field
put packages/sdk/package.json $'{\n  "name": "xrio-sdk",\n  "version": "0.0.1",\n  "private": false\n}\n'
commit "release v0.0.1 and another field"
refused "$no_note" "a release pull request that changes a manifest beyond its version" with-note
release_head release-field-in-place
# Written as manifest writes it, so that one line of it differs.
put packages/sdk/package.json "$(printf '{\n  "name": "xrio-sdk",\n  "version": "0.0.0",\n  "private": false\n}\n')"
commit "release v0.0.1, one manifest changing another field in place of its version"
refused "$no_note" "a release pull request whose manifest changes another line in place of its version" with-note
release_head release-version-removed
put packages/sdk/package.json "$(printf '{\n  "name": "xrio-sdk",\n  "private": true\n}\n')"
commit "release v0.0.1, one manifest losing its version"
refused "$no_note" "a release pull request whose manifest loses its version" with-note
branch readme-removed
put .changeset/README.md $'# Notes\n'
commit "a README in .changeset/"
git -C "$repo" branch -f with-readme
branch readme-removed-and-versions with-readme
git -C "$repo" rm -q .changeset/README.md
for package in "${packages[@]}"; do manifest "${package%%:*}" "${package#*:}" 0.0.1; done
commit "the README removed and the versions moved"
refused "$no_note" "a head that removes the README, which is no note, and moves the versions" with-readme
branch versions-alone with-note
manifest apps/xrio xrio-dev 0.0.1
commit "a version moved by hand"
refused "$no_note" "a version moved with no note removed" with-note
branch removed-and-code with-note
git -C "$repo" rm -q .changeset/earlier.md
put packages/engine/src/Engine.ts "second"
commit "a note removed and a change"
refused "$no_note" "a note removed beside a change of code" with-note

# The head is compared with where it left the base: a shipped change the
# base gained since is not the head's.
branch base-moved
put packages/engine/src/Engine.ts "third"
commit "a shipped change on the base"
branch docs-only
put README.md "second"
commit "docs"
passes "a head that changes nothing shipped, after the base gained a shipped change" base-moved

# What it cannot check, it says, with status 2.
cannot_check "usage:" "one argument" main
cannot_check "no-such-branch is not a commit here" "an unknown head" main no-such-branch
cannot_check "the checkout is not main" "a head that is not checked out" main main
put .changeset/stray.md "$patch_note"
cannot_check "the checkout is not HEAD" "a note not committed" main HEAD
rm "$repo/.changeset/stray.md"
git -C "$repo" checkout -q --orphan unrelated
commit "unrelated"
cannot_check "no merge base" "an unrelated head" main unrelated

echo "check-release-note.sh: every case passed"
