#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Writes the release that the notes pending at the commit checked out plan,
# as one commit on it, the head of the release pull request. Run in a clean
# checkout of that commit with the workspace installed:
#
#   version-release.sh <version file>
#
# Changesets plans the release from every pending note, `changeset status`,
# and release-plan.mjs reads the version the plan gives the release's own
# fixed group, the one that holds xrio-dev. When the plan moves none of its
# packages, as with no note or only empty ones, there is no release: it says
# so, changes nothing and writes no file. Otherwise `changeset version`
# writes the release: the group's packages at that version, their
# changelogs, and the notes removed; set-python-version.py sets the Python
# SDK to the same version, which Changesets does not know. Then the result is
# held to the plan:
# - every released package, each workspace package under apps/ and
#   packages/, is at the planned version, and so is the Python SDK, which
#   set-python-version.py holds by Python's own TOML reader;
# - every note the plan read is removed;
# - the commit passes check-release-note.sh against the commit it is made on,
#   as the release pull request it heads will: it removes notes, adds none,
#   and changes no shipped file but a changelog or a version line.
# A plan that would make the release 1.0.0 or more from below it is refused
# before anything is written, since no note chooses that version.
#
# The commit is made as GitHub Actions' bot, unless Git's environment
# variables name another author or committer, with the message `chore: release v<version>`, and the
# version written to <version file>. Changesets' output stays in a file, so
# that no text of a note reaches the log.
#
# Changesets compares with the branch its configuration names, baseBranch,
# which must be a commit here, though with notes to read that changes
# nothing.
#
# Exits 0 when it wrote the release or no release is planned, 1 when the plan
# or the release is refused, saying why, and 2 when it cannot write it.
set -euo pipefail
unset CDPATH

die() {
  echo "version-release.sh: $*" >&2
  exit 2
}

(($# == 1)) || die "usage: version-release.sh <version file>"
version_file=$1
[[ ! -e $version_file ]] || die "$version_file exists: name a file that does not"
here=$(cd "$(dirname "$0")" && pwd)
top=$(git rev-parse --show-toplevel) || die "it runs in a checkout of the repository"
version_file=$(realpath -m -- "$version_file")
cd "$top"
[[ -z $(git status --porcelain --untracked-files=all) ]] || die "the checkout has changes: run it in a clean one"
base=$(git rev-parse --verify HEAD) || die "the checkout has no commit"
changeset=$top/node_modules/.bin/changeset
[[ -x $changeset ]] || die "Changesets is not installed here: run pnpm install"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

base_branch=$(node -p 'JSON.parse(require("node:fs").readFileSync(".changeset/config.json", "utf8")).baseBranch ?? "main"') ||
  die "Changesets' configuration could not be read"
git rev-parse --verify --quiet "$base_branch^{commit}" >/dev/null ||
  die "Changesets compares with $base_branch, its configuration's baseBranch, which is no commit here: make a branch" \
    "$base_branch at $base"

# Its words are not printed: they quote the notes, which may hold text that
# must not reach a public log.
"$changeset" status --output="$work/plan.json" >"$work/status.log" 2>&1 ||
  {
    echo "version-release.sh: Changesets cannot read a note pending here, one names a package outside the" \
      "workspace, or Changesets could not run; \`pnpm changeset status\` says which" >&2
    exit 1
  }
status=0
version=$(node "$here/release-plan.mjs" --version "$work/plan.json" .changeset/config.json) || status=$?
case $status in
  0) ;;
  1) exit 1 ;;
  *) die "the release plan could not be read" ;;
esac
if [[ -z $version ]]; then
  echo "version-release.sh: no release is planned: no note pending at $base moves the release's packages"
  exit 0
fi
# The notes the plan read, each a path, one per line: their ids are file names
# Changesets made, without a line break.
# shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
node -e 'for (const { id } of JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).changesets)
  console.log(`.changeset/${id}.md`)' "$work/plan.json" >"$work/notes" || die "the release plan's notes could not be read"

"$changeset" version >"$work/version.log" 2>&1 || die "\`changeset version\` failed; \`pnpm changeset version\` says why"
python3 -B "$here/set-python-version.py" sdks/python "$version" || die "the Python SDK could not be set to $version"

refused=0
git ls-files -z -- 'apps/*/package.json' 'packages/*/package.json' >"$work/manifests" ||
  die "the released packages could not be listed"
# shellcheck disable=SC2016 # JavaScript's template strings, not the shell's
node -e '
  const { readFileSync } = require("node:fs")
  const [list, version] = process.argv.slice(1)
  let refused = false
  for (const file of readFileSync(list, "utf8").split("\0").filter(Boolean)) {
    const found = JSON.parse(readFileSync(file, "utf8")).version
    if (found !== version) {
      console.error(`version-release.sh: ${file} is at ${found}, not the planned ${version}`)
      refused = true
    }
  }
  process.exit(refused ? 1 : 0)
' "$work/manifests" "$version" || refused=1
while IFS= read -r note; do
  if [[ -e $note ]]; then
    echo "version-release.sh: $note, a note the plan read, is not removed" >&2
    refused=1
  fi
done <"$work/notes"
((refused == 0)) || exit 1

git add -A
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  -c commit.gpgsign=false commit -q -m "chore: release v$version" || die "the release could not be committed"
bash "$here/check-release-note.sh" "$base" HEAD >"$work/check.log" 2>&1 || {
  cat "$work/check.log" >&2
  echo "version-release.sh: the release does not pass check-release-note.sh as a release" >&2
  exit 1
}
grep -qF "the head is a release" "$work/check.log" || {
  cat "$work/check.log" >&2
  echo "version-release.sh: check-release-note.sh does not read the commit as a release" >&2
  exit 1
}
printf '%s\n' "$version" >"$version_file" || die "$version_file could not be written"
echo "version-release.sh: v$version written as $(git rev-parse HEAD) on $base"
