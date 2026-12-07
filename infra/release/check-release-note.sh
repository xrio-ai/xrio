#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Holds that a pull request that changes what a release ships adds a release
# note, a Changesets note in .changeset/, from which the release pull request
# writes the changelog and the version. Run in a checkout of <head>, with the
# workspace installed, that holds both commits and their history:
#
#   check-release-note.sh <base> <head>
#
# <head> is compared with where it left <base>, their merge base, as a pull
# request's changes are, so that commits <base> gained since are not read as
# the head's.
#
# What a release ships, each at the release's version:
# - the npm packages and what the command's package bundles: the folders of
#   xrio-dev, xrio-contract and xrio-sdk, and of the Engine, the driver and
#   the content package, the Persona library among the Engine's; with the
#   TypeScript settings they all extend, the lockfile and the dependency
#   patches, which set the code they are built to and the code the bundle
#   holds;
# - the files of the Python SDK's archives;
# - the files the Docker image takes from infra/image;
# - Xrio Browser's build, which each release pins by the build's inputs: so
#   its inputs count as browser-inputs.sh hashes them, for a Linux build and
#   a Windows one, each commit by its own copy of that script.
# In each folder, tests are not shipped: a folder named test or tests, and a
# file whose name starts with test- or test_ or holds .test.
#
# The notes are read by Changesets itself, `changeset status`, which reads
# the notes the head adds or changes as `changeset version` will, refuses one
# it cannot read or that names a package outside the workspace, and plans
# the release; its output stays in a file, so that no text of a note reaches
# the log. A note it was to read and did not is refused. A note the head adds counts when it is Changesets' empty note,
# `pnpm changeset --empty`, the marker for a change no user sees, or when it
# moves the release's own packages (release-plan.mjs). A plan that would
# make the release 1.0.0 is refused, since no note chooses that version.
#
# The release pull request that `changeset version` writes adds no note: it
# removes the notes it used and moves the packages' versions and their
# changelogs. A head that removes a note, as Changesets reads one, adds none, and changes no shipped
# file but a CHANGELOG.md, or a package.json or pyproject.toml in its version
# line alone, passes as such a release.
#
# Exits 0 when the head passes, 1 when it is refused, saying why, and 2 when
# it cannot check.
set -euo pipefail
unset CDPATH

die() {
  echo "check-release-note.sh: $*" >&2
  exit 2
}
refuse() {
  echo "check-release-note.sh: $*" >&2
  refused=1
}

(($# == 2)) || die "usage: check-release-note.sh <base> <head>"
here=$(cd "$(dirname "$0")" && pwd)
top=$(git rev-parse --show-toplevel) || die "it runs in a checkout of the repository"
cd "$top"
base=$(git rev-parse --verify --quiet "$1^{commit}") || die "$1 is not a commit here"
head=$(git rev-parse --verify --quiet "$2^{commit}") || die "$2 is not a commit here"
from=$(git merge-base "$base" "$head") || die "$1 and $2 have no merge base here: fetch their history"
# Changesets reads the notes from the files, so they must be the head's.
[[ $(git rev-parse HEAD) == "$head" && -z $(git status --porcelain --untracked-files=all -- .changeset) ]] ||
  die "the checkout is not $2 with its .changeset/ as committed: check $2 out"
refused=0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

shipped=(
  apps/xrio packages/contract packages/sdk
  packages/engine packages/driver packages/content
  tsconfig.base.json pnpm-lock.yaml patches
  sdks/python/src sdks/python/pyproject.toml sdks/python/README.md sdks/python/LICENSE sdks/python/NOTICE
  infra/image/Dockerfile infra/image/start.sh infra/image/seccomp.json infra/image/xrio-image.apparmor
  ':(glob,exclude)**/test/**' ':(glob,exclude)**/tests/**'
  ':(glob,exclude)**/test-*' ':(glob,exclude)**/test_*' ':(glob,exclude)**/*.test.*'
)

# Each list git gives is written to a file first, so that a failure of git's
# is not lost in a process substitution.
# The shipped files the head changes, a renamed one by both its names.
git diff --name-only --no-renames -z "$from" "$head" -- "${shipped[@]}" >"$work/changed" ||
  die "the files $2 changes could not be listed"
changed=()
while IFS= read -r -d '' file; do changed+=("$file"); done <"$work/changed"

# The build inputs' hashes of <commit>, for Linux and Windows, by its own
# browser-inputs.sh, from a copy of what that script reads.
inputs_of() { # <commit>
  local tree=$work/$1
  mkdir "$tree"
  git archive --format=tar "$1" browser infra/ci-runner/browser-inputs.sh | tar -x -C "$tree" ||
    die "browser/ of $1 could not be copied"
  bash "$tree/infra/ci-runner/browser-inputs.sh" "$tree" release || die "the browser's inputs of $1 could not be hashed"
  bash "$tree/infra/ci-runner/browser-inputs.sh" "$tree" release win ||
    die "the Windows build's inputs of $1 could not be hashed"
}
if ! git diff --quiet "$from" "$head" -- browser; then
  before=$(inputs_of "$from")
  after=$(inputs_of "$head")
  [[ $before == "$after" ]] || changed+=("the inputs of Xrio Browser's build (browser-inputs.sh)")
fi

# The notes the head adds, removes, and adds or changes, as Changesets'
# reader takes a file for a note (@changesets/read): at the top of
# .changeset/ or in its folder pre/, a Markdown file whose name starts with
# no dot and is not a README, in any letter case, nor AGENTS.md, CLAUDE.md or
# GEMINI.md. Each list holds the notes' ids, their paths there without .md,
# each ended by a NUL, as the names git gives, whatever they hold.
is_note() { # <path>
  local name=${1##*/} rest=${1#.changeset/}
  [[ $rest == "$name" || $rest == "pre/$name" ]] && [[ $name == *.md && $name != .* ]] &&
    [[ ${name,,} != readme.md && $name != AGENTS.md && $name != CLAUDE.md && $name != GEMINI.md ]]
}
notes_of() { # <git diff filter> <list>
  local file
  git diff --name-only --no-renames --diff-filter="$1" -z "$from" "$head" -- \
    ':(glob).changeset/*' ':(glob).changeset/pre/*' >"$work/files" || die "the notes $head changes could not be listed"
  : >"$2"
  while IFS= read -r -d '' file; do
    if is_note "$file"; then
      file=${file#.changeset/}
      printf '%s\0' "${file%.md}" >>"$2"
    fi
  done <"$work/files"
}
notes_of A "$work/added"
notes_of D "$work/removed"
notes_of d "$work/read"
count() { tr -cd '\0' <"$1" | wc -c; }

# The added notes that count, from Changesets' own reading of every note the
# head adds or changes, which runs only when there is one: so that whatever
# else its words say, it fails only on a note it cannot read or a package
# outside the workspace, or when it cannot run.
counted=()
if (($(count "$work/read") > 0)); then
  changeset=$top/node_modules/.bin/changeset
  [[ -x $changeset ]] || die "Changesets is not installed here: run pnpm install"
  if "$changeset" status --since="$from" --output="$work/plan.json" >"$work/status.log" 2>&1; then
    status=0
    node "$here/release-plan.mjs" "$work/plan.json" .changeset/config.json "$work/read" "$work/added" \
      >"$work/counted" || status=$?
    case $status in
      0) ;;
      1) refused=1 ;;
      *) die "the release plan could not be read" ;;
    esac
    while IFS= read -r -d '' note; do counted+=("$note"); done <"$work/counted"
  else
    # Its words are not printed: they quote the note, which may hold text that
    # must not reach a public log.
    refuse "Changesets cannot read a note $2 adds or changes, one names a package outside the workspace, or" \
      "Changesets could not run; \`pnpm changeset status --since=$from\` says which"
  fi
fi

# Whether the head changes <file> as `changeset version` does and no more:
# a changelog, or the version line alone of a package's manifest.
version_write() { # <file>
  local pattern lines
  case ${1##*/} in
    CHANGELOG.md) return 0 ;;
    package.json) pattern='^[-+]  "version": "[^"]*",$' ;;
    pyproject.toml) pattern='^[-+]version = "[^"]*"$' ;;
    *) return 1 ;;
  esac
  lines=$(git diff -U0 --no-color --no-ext-diff "$from" "$head" -- "$1") || die "the change of $1 could not be read"
  lines=$(grep -v -e '^+++ ' -e '^--- ' <<<"$lines" | grep '^[-+]') || return 1
  [[ $(grep -c '^-' <<<"$lines") == 1 && $(grep -c '^+' <<<"$lines") == 1 ]] && ! grep -qvE "$pattern" <<<"$lines"
}
release=false
if ((${#changed[@]} > 0)) && (($(count "$work/added") == 0 && $(count "$work/removed") > 0)); then
  release=true
  for file in "${changed[@]}"; do version_write "$file" || release=false; done
fi

if ((${#changed[@]} > 0 && ${#counted[@]} == 0)) && ! $release; then
  refuse "these change what a release ships, and no note that counts is added to .changeset/:"
  printf '  %s\n' "${changed[@]}" >&2
  echo "Add one with \`pnpm changeset\`, naming a package of the release, or, where nothing a user sees" \
    "changes, \`pnpm changeset --empty\`." >&2
fi

((refused == 0)) || exit 1
if $release; then
  echo "check-release-note.sh: the head is a release: it removes notes and moves versions and changelogs alone"
elif ((${#changed[@]} > 0)); then
  names=("${counted[@]/#/.changeset/}")
  echo "check-release-note.sh: the head changes what a release ships and adds a note: ${names[*]/%/.md}"
else
  echo "check-release-note.sh: the head changes nothing a release ships"
fi
