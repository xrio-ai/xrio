#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-release-note.sh against branches of a repository made here,
# which holds this repository's browser/ and browser-inputs.sh, so that the
# browser's inputs are hashed as they are for a real pull request.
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
# Writes <text> to <file> in the repository, making its folder.
put() { # <file> <text>
  mkdir -p "$(dirname "$repo/$1")"
  printf '%s' "$2" >"$repo/$1"
}
commit() { # <message>
  git -C "$repo" add -A
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$1"
}
# A branch of its own for a case, from <start>, main by default.
branch() { # <name> [<start>]
  git -C "$repo" checkout -q -B "$1" "${2:-main}"
}
run() { # <base> <head>
  status=0
  (cd "$repo" && bash "$here/check-release-note.sh" "$@") >"$work/stdout" 2>"$work/stderr" || status=$?
}
passes() { # <the case> [<base> <head>]
  run "${2:-main}" "${3:-HEAD}"
  ((status == 0)) || {
    cat "$work/stderr" >&2
    fail "refused, with status $status: $1"
  }
}
refused() { # <what the refusal says> <the case> [<base> <head>]
  run "${3:-main}" "${4:-HEAD}"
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
  run "$@"
  if ((status != 2)) || ! grep -qF -- "$says" "$work/stderr"; then
    cat "$work/stderr" >&2
    fail "not stopped with status 2 and \"$says\" (status $status): $named"
  fi
}
patch_note='---
"xrio-dev": patch
---

The command reads its settings again.
'
empty_note=$'---\n\n---\n'

# The base: this repository's browser inputs, a file in each folder whose
# changes ship, and the packages at the version they have before a release.
git init -q -b main "$repo"
mkdir -p "$repo/infra/ci-runner"
cp -R "$source_repo/browser" "$repo/browser"
cp "$source_repo/infra/ci-runner/browser-inputs.sh" "$repo/infra/ci-runner/"
shipped=(
  apps/xrio/src/Cli.ts apps/xrio/skill/SKILL.md packages/contract/src/Contract.ts packages/sdk/src/Client.ts
  packages/engine/src/Engine.ts packages/engine/personas/linux.json packages/driver/src/Driver.ts
  packages/content/src/Content.ts sdks/python/src/xrio/client.py sdks/python/pyproject.toml pnpm-lock.yaml
  patches/effect.patch infra/image/Dockerfile infra/image/start.sh infra/image/seccomp.json
  infra/image/xrio-image.apparmor
)
not_shipped=(
  apps/xrio/test/Cli.test.ts packages/engine/test/fixtures/page.html packages/engine/src/Engine.test.ts
  packages/engine/tools/test-fetch.sh sdks/python/tests/test_client.py sdks/python/test_check.py
  infra/image/check-image.sh infra/release/release-files.sh tests/persona/Screen.test.ts README.md
)
for file in "${shipped[@]}" "${not_shipped[@]}"; do put "$file" "first"; done
put apps/xrio/package.json '{ "name": "xrio-dev", "version": "0.0.0" }'
put .changeset/config.json '{}'
commit base

# Nothing shipped changed: no note is needed.
for file in "${not_shipped[@]}"; do
  branch "unshipped"
  put "$file" "second"
  commit "change $file"
  passes "a change of $file alone"
  grep -qF "changes nothing a release ships" "$work/stdout" || fail "the pass of $file does not say why"
done

# Each shipped file: refused without a note, naming the file; passing with a
# note of a package, and with the empty note.
for file in "${shipped[@]}"; do
  branch "shipped"
  put "$file" "second"
  commit "change $file"
  refused "no note is added to .changeset/" "a change of $file without a note"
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

# The browser's inputs: a change that a Linux or a Windows release build
# takes is refused without a note, and one that neither takes passes.
first_patch=$(grep -v '^#' "$repo/browser/patches/series" | grep -m1 .)
browser_shipped=(chromium_version.txt args/common.gn args/release.gn args/win.gn "patches/$first_patch" xrio/browser/BUILD.gn)
browser_not_shipped=(args/dcheck.gn args/asan.gn tools/pack.py followed_upstream.txt patches/not-in-the-series.patch)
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
  passes "a change of browser/$file, which no release build takes"
done
# Inputs that cannot be hashed stop the check, rather than pass it.
branch browser
rm "$repo/browser/patches/$first_patch"
commit "a patch of the series removed"
cannot_check "could not be hashed" "a patch of the series removed" main HEAD

# Only a note the head adds counts: not one it edits, nor a Markdown file
# Changesets does not read as a note.
branch earlier-note
put .changeset/earlier.md "$patch_note"
commit "an earlier note"
git -C "$repo" branch -f with-note
branch edited with-note
put packages/engine/src/Engine.ts "second"
put .changeset/earlier.md "${patch_note}More."
commit "a change and an edited note"
refused "no note is added" "a note edited, not added" with-note HEAD
for file in .changeset/README.md .changeset/notes/a.md .changeset/a.txt changeset/a.md; do
  branch not-a-note
  put packages/engine/src/Engine.ts "second"
  put "$file" "$patch_note"
  commit "a change and $file"
  refused "no note is added" "a change with $file, which is not a note"
done

# A note's head: refused when it is not between two lines of ---, or a line
# of it is not a package and its bump; every note at the head is read.
for note in $'"xrio-dev": patch\n\nNo head.' $'---\n"xrio-dev": patch\n\nNo end.' \
  $'---\r\n"xrio-dev": patch\r\n---\r\n' $' ---\n"xrio-dev": patch\n---\n' $'---\n"xrio-dev": huge\n---\n' \
  $'---\n"xrio-dev":patch\n---\n' $'---\n{ "xrio-dev": major }\n---\n' $'---\n"xrio-dev": patch # a comment\n---\n'; do
  branch malformed
  put packages/engine/src/Engine.ts "second"
  put .changeset/odd.md "$note"
  commit "a malformed note"
  refused ".changeset/odd.md" "the note $(printf %q "$note")"
done
branch malformed-earlier
put .changeset/odd.md $'"xrio-dev": patch\n'
commit "a malformed note"
git -C "$repo" branch -f with-malformed
branch unshipped-after with-malformed
put README.md "second"
commit "docs"
refused ".changeset/odd.md" "a malformed note already on the base" with-malformed HEAD
for line in "\"xrio-dev\": minor" "'xrio-sdk': none" "xrio-contract: patch"; do
  branch formed
  put packages/engine/src/Engine.ts "second"
  put .changeset/formed.md $'---\n'"$line"$'\n"@xrio-dev/engine": patch\n---\n\nText.\n'
  commit "a note"
  passes "a note whose head holds $line"
done

# A major note: refused below 1.0.0, a note added or not; taken from 1.0.0.
branch major
put packages/engine/src/Engine.ts "second"
put .changeset/big.md $'---\n"xrio-dev": major\n---\n\nBig.\n'
commit "a major note"
refused "would make the release 1.0.0" "a major note at 0.0.0"
grep -qF ".changeset/big.md" "$work/stderr" || fail "the refusal of a major note does not name it"
put apps/xrio/package.json '{ "name": "xrio-dev", "version": "0.9.3" }'
commit "at 0.9.3"
refused "would make the release 1.0.0" "a major note at 0.9.3"
put apps/xrio/package.json '{ "name": "xrio-dev", "version": "1.2.3" }'
commit "at 1.2.3"
passes "a major note at 1.2.3"

# The head is compared with where it left the base: a shipped change the
# base gained since is not the head's.
branch docs-only
put README.md "second"
commit "docs"
branch base-moved
put packages/engine/src/Engine.ts "third"
commit "a shipped change on the base"
passes "a head that changes nothing shipped, after the base gained a shipped change" base-moved docs-only

# What it cannot check, it says, with status 2.
cannot_check "usage:" "one argument" main
cannot_check "no-such-branch is not a commit here" "an unknown head" main no-such-branch
git -C "$repo" checkout -q --orphan unrelated
commit "unrelated"
cannot_check "no merge base" "an unrelated head" main unrelated

echo "check-release-note.sh: every case passed"
