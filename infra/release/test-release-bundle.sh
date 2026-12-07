#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks release-bundle.sh on bundles made here: one it writes, taken in a
# checkout of the release's parent alone, as the pushing job's is; and each
# bundle take must refuse, or a SHA-256 that is not the bundle's.
set -euo pipefail
unset CDPATH
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo=$work/repo

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
commit() { # <message> [<git commit option>...]
  local message=$1
  shift
  git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$message" "$@"
}
# A checkout of <commit> alone, as the pushing job's of depth 1.
pushing() { # <commit>
  rm -rf "$work/push"
  git init -q -b checkout "$work/push"
  git -C "$work/push" fetch -q --depth 1 "file://$repo" "$1"
  git -C "$work/push" checkout -q --detach FETCH_HEAD
}
# A bundle of <range> at <bundle>, with its SHA-256 in sum.
bundle_of() { # <bundle> <range>...
  local file=$1
  shift
  git -C "$repo" bundle create -q "$file" "$@"
  sum=$(sha256sum "$file")
  sum=${sum%% *}
}
take() { # <bundle> <sha256>
  status=0
  (cd "$work/push" && bash "$here/release-bundle.sh" take "$1" "$2") >"$work/stdout" 2>"$work/stderr" || status=$?
}
refused() { # <what it says> <the case> <bundle> <sha256>
  take "$3" "$4"
  { ((status == 1)) && grep -qF -- "$1" "$work/stderr"; } || {
    cat "$work/stderr" >&2
    fail "not refused with status 1 and \"$1\" (status $status): $2"
  }
}

git init -q -b main "$repo"
commit base
base=$(git -C "$repo" rev-parse HEAD)
commit "chore: release v0.0.1"
release=$(git -C "$repo" rev-parse HEAD)

# Written and taken: the one commit, kept as refs/xrio/release, nothing checked out.
sha256=$(cd "$repo" && bash "$here/release-bundle.sh" write "$work/release.bundle")
[[ $sha256 =~ ^[0-9a-f]{64}$ && $sha256 == "$(sha256sum "$work/release.bundle" | cut -d' ' -f1)" ]] ||
  fail "write does not print the bundle's SHA-256"
pushing "$base"
take "$work/release.bundle" "$sha256"
((status == 0)) || {
  cat "$work/stderr" >&2
  fail "the bundle written is not taken (status $status)"
}
[[ $(<"$work/stdout") == "$release" && $(git -C "$work/push" rev-parse refs/xrio/release) == "$release" ]] ||
  fail "take does not keep and print the release's commit"
[[ $(git -C "$work/push" rev-parse HEAD) == "$base" ]] || fail "take checked out the bundle's commit"
(cd "$repo" && bash "$here/release-bundle.sh" write "$work/release.bundle") >/dev/null 2>&1 &&
  fail "write over a bundle that exists is not stopped"

# Refused: another SHA-256, or one that is no SHA-256; a file Git cannot read.
pushing "$base"
refused "is not $(printf '0%.0s' {1..64})" "another SHA-256" "$work/release.bundle" "$(printf '0%.0s' {1..64})"
refused "is not a SHA-256" "no SHA-256" "$work/release.bundle" "${sha256^^}"
printf 'not a bundle\n' >"$work/garbage.bundle"
refused "is not one Git reads" "a file Git cannot read" "$work/garbage.bundle" "$(sha256sum "$work/garbage.bundle" | cut -d' ' -f1)"

# Refused: a bundle that needs a commit other than the one checked out, as a
# release written on another commit.
pushing "$release"
refused "is not one Git reads, or needs a commit other than" "a release of another commit" "$work/release.bundle" "$sha256"

# Refused: two commits; a commit of two parents; another ref beside HEAD.
commit "a second commit"
pushing "$base"
bundle_of "$work/two.bundle" "$base..HEAD"
refused "is not one commit whose only parent is" "two commits" "$work/two.bundle" "$sum"
git -C "$repo" checkout -q -b side "$base"
commit "on the side"
git -C "$repo" checkout -q main
git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid merge -q --no-ff --no-edit side
# The merge alone, both its parents in the checkout.
bundle_of "$work/merge.bundle" HEAD ^HEAD^1 ^HEAD^2
pushing "$(git -C "$repo" rev-parse HEAD^1)"
git -C "$work/push" fetch -q "file://$repo" side
refused "is not one commit whose only parent is" "a merge commit" "$work/merge.bundle" "$sum"
git -C "$repo" branch -q other "$release"
bundle_of "$work/refs.bundle" "$base..HEAD" "$base..other"
pushing "$base"
refused "holds other refs than HEAD alone" "another ref beside HEAD" "$work/refs.bundle" "$sum"

echo "release-bundle.sh hands on one commit on the commit checked out, and refuses every other bundle"
