#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Holds that a pull request that changes what a release ships adds a release
# note, a Changesets note in .changeset/, from which the release pull request
# writes the changelog and the version. Run in a clone that holds both
# commits and their history:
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
#   lockfile and the dependency patches, which set the code the bundle holds;
# - the Python SDK's folder;
# - the files the Docker image takes from infra/image;
# - Xrio Browser's build, which each release pins by the build's inputs: so
#   its inputs count as browser-inputs.sh hashes them, for a Linux build and
#   a Windows one, each commit by its own copy of that script.
# In each folder, tests are not shipped: a folder named test or tests, and a
# file whose name starts with test- or test_ or holds .test.
#
# A note is a Markdown file the head adds at the top of .changeset/, as
# `pnpm changeset` writes one. Where nothing a user sees changes, the marker
# is Changesets' own empty note, `pnpm changeset --empty`, which names no
# package, and which the release pull request removes without moving the
# version. Every note at the head is read, an added one or not: one whose
# head Changesets' format does not hold is refused, and so is a major one
# while the packages' version is below 1.0.0, so that no note makes a
# release 1.0.0 before that is chosen.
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
base=$(git rev-parse --verify --quiet "$1^{commit}") || die "$1 is not a commit here"
head=$(git rev-parse --verify --quiet "$2^{commit}") || die "$2 is not a commit here"
from=$(git merge-base "$base" "$head") || die "$1 and $2 have no merge base here: fetch their history"
refused=0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

shipped=(
  apps/xrio packages/contract packages/sdk
  packages/engine packages/driver packages/content
  pnpm-lock.yaml patches
  sdks/python
  infra/image/Dockerfile infra/image/start.sh infra/image/seccomp.json infra/image/xrio-image.apparmor
  ':(glob,exclude)**/test/**' ':(glob,exclude)**/tests/**'
  ':(glob,exclude)**/test-*' ':(glob,exclude)**/test_*' ':(glob,exclude)**/*.test.*'
)
# Changesets reads the Markdown files at the top of .changeset/ as notes, all
# but its README.
notes=(':(glob).changeset/*.md' ':(exclude).changeset/README.md')

# The shipped files the head changes, a renamed one by both its names. Each
# list is written to a file first, so that a failure of git's is not lost in
# a process substitution.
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

# The notes the head adds, and every note at the head.
git diff --name-only --no-renames --diff-filter=A -z "$from" "$head" -- "${notes[@]}" >"$work/added" ||
  die "the notes $2 adds could not be listed"
# Against the empty tree, which reads pathspec magic where git ls-tree does not.
empty=$(git hash-object -t tree /dev/null) || die "git cannot name the empty tree"
git diff --name-only --no-renames -z "$empty" "$head" -- "${notes[@]}" >"$work/notes" ||
  die "the notes of $2 could not be listed"
added=()
while IFS= read -r -d '' file; do added+=("$file"); done <"$work/added"

# Each note by Changesets' format: a head between two lines of ---, each line
# of it a package and its bump, none for an empty note.
majors=()
while IFS= read -r -d '' file; do
  text=$(git show "$head:$file") || die "$file could not be read"
  front=$(awk '
    NR == 1 { if ($0 != "---") exit 1; next }
    $0 == "---" { closed = 1; exit }
    { print }
    END { if (!closed) exit 1 }
  ' <<<"$text") || {
    refuse "$file has no head between two lines of ---, as \`pnpm changeset\` writes"
    continue
  }
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    if [[ ! $line =~ ^(\"[^\"]+\"|\'[^\']+\'|[A-Za-z0-9@/._-]+):\ (major|minor|patch|none)$ ]]; then
      refuse "$file: a line of its head is not a package and its bump, as \`pnpm changeset\` writes: $line"
    elif [[ ${BASH_REMATCH[2]} == major ]]; then
      majors+=("$file")
    fi
  done <<<"$front"
done <"$work/notes"

if ((${#majors[@]} > 0)); then
  version=$(git show "$head:apps/xrio/package.json" | node -e '
    let text = ""
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => console.log(JSON.parse(text).version))
  ') || die "the packages' version could not be read from apps/xrio/package.json"
  if [[ $version =~ ^0\. ]]; then
    refuse "a major note, while the packages are at $version, would make the release 1.0.0, which no note chooses: ${majors[*]}"
  fi
fi

if ((${#changed[@]} > 0 && ${#added[@]} == 0)); then
  refuse "these change what a release ships, and no note is added to .changeset/:"
  printf '  %s\n' "${changed[@]}" >&2
  echo "Add one with \`pnpm changeset\`, or, where nothing a user sees changes, \`pnpm changeset --empty\`." >&2
fi

((refused == 0)) || exit 1
if ((${#changed[@]} > 0)); then
  echo "check-release-note.sh: the head changes what a release ships and adds a note: ${added[*]}"
else
  echo "check-release-note.sh: the head changes nothing a release ships"
fi
