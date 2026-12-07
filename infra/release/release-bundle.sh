#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Hands the release version-release.sh wrote from the job that wrote it, which
# can only read the repository, to the job that pushes it, which installs
# nothing, as a Git bundle of the release's one commit:
#
#   release-bundle.sh write <bundle>
#   release-bundle.sh take <bundle> <sha256>
#
# write, in the checkout whose HEAD is the release's commit, writes <bundle>,
# which must not exist, holding that commit alone, its parent left out as
# what the bundle needs; and prints the bundle's SHA-256.
#
# take, in a checkout of the branch the release was written from, as it is
# now, with its history, holds <bundle> to <sha256>, and the bundle to one
# commit whose only parent is the commit checked out, its one ref HEAD; it
# keeps that commit as refs/xrio/release and prints it. Nothing of the bundle
# is checked out or run: the scripts the job runs are its own checkout's.
# The commit the bundle needs is read from its header, which Git writes as
# text: when it is a commit before the one checked out, the branch moved
# since the release was written, so take keeps nothing, says so and passes,
# and a later run, of a push or started by a person, writes the release.
# When it is neither, the branch was rewritten since, or the bundle is not
# this run's release, and take refuses it, naming both.
#
# Exits 0 once it wrote or took the bundle, or found the branch moved, 1 when
# take refuses one, saying why, and 2 when it cannot.
set -euo pipefail
unset CDPATH

die() {
  echo "release-bundle.sh: $*" >&2
  exit 2
}
refuse() {
  echo "release-bundle.sh: $*" >&2
  exit 1
}

case ${1:-} in
  write) (($# == 2)) || die "usage: release-bundle.sh write <bundle>" ;;
  take) (($# == 3)) || die "usage: release-bundle.sh take <bundle> <sha256>" ;;
  *) die "usage: release-bundle.sh write <bundle> | take <bundle> <sha256>" ;;
esac
bundle=$2
git rev-parse --verify --quiet HEAD >/dev/null || die "it runs in a checkout of the repository"

if [[ $1 == write ]]; then
  [[ ! -e $bundle ]] || die "$bundle exists: name a file that does not"
  git rev-parse --verify --quiet "HEAD^" >/dev/null || die "the release's commit has no parent"
  git bundle create -q "$bundle" "HEAD^..HEAD" || die "the bundle could not be written"
  sum=$(sha256sum "$bundle") || die "the bundle's SHA-256 could not be read"
  echo "${sum%% *}"
  exit 0
fi

sha256=$3
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || refuse "$sha256 is not a SHA-256"
[[ -f $bundle ]] || die "$bundle is not a file"
echo "$sha256  $bundle" | sha256sum --check --strict --status || refuse "the bundle's SHA-256 is not $sha256"
from=$(git rev-parse HEAD)
# The commits the bundle needs, each a line of its header that starts with -.
needs=$(sed -n '2,/^$/s/^-\([0-9a-f]\{40\}\).*/\1/p' "$bundle") || die "the bundle's header could not be read"
if [[ $needs =~ ^[0-9a-f]{40}$ && $needs != "$from" ]]; then
  if git merge-base --is-ancestor "$needs" "$from" 2>/dev/null; then
    echo "release-bundle.sh: the release was written from $needs, and the branch has moved to $from since:" \
      "nothing is taken, and a later run, of a push or started by a person, writes the release"
    exit 0
  fi
  refuse "the release was written from $needs, which is neither $from, checked out, nor a commit before it:" \
    "the branch was rewritten since the release was written, or the bundle is not this run's release"
fi
git bundle verify -q "$bundle" >/dev/null 2>&1 ||
  refuse "the bundle is not one Git reads, or needs a commit other than $from, which is checked out"
heads=$(git bundle list-heads "$bundle") || die "the bundle's refs could not be read"
[[ $heads =~ ^[0-9a-f]{40}\ HEAD$ ]] || refuse "the bundle holds other refs than HEAD alone"
git fetch -q --no-tags "$bundle" "+HEAD:refs/xrio/release" || die "the bundle's commit could not be taken"
release=$(git rev-parse refs/xrio/release)
[[ $(git rev-list --count "$from..$release") == 1 && $(git rev-parse "$release^@") == "$from" ]] ||
  refuse "the bundle's commit is not one commit whose only parent is $from"
echo "$release"
