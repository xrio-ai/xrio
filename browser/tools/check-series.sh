#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Says whether a checkout's xrio branches hold exactly the patches of this
# directory's series: src's from the release tag, and each patched
# dependency's from the revision the release pins it at. A build's records
# name the input hash, which covers the patch files, but the build compiles
# the checkout's commits, so a record means what it says only where the two
# are the same.
#
#   browser/tools/check-series.sh CHROMIUM_SRC
#
# It prints one line and exits with its status:
#
#   same                               0, the branches hold the series
#   version <checkout's> <pinned>      3, the source is another Chromium version
#   patches <repository>...            3, naming src or each dependency path
#                                         whose xrio branch differs from its
#                                         series, or that has none, and each
#                                         dependency off the revision the
#                                         release pins that no series patches
#
# and, for a difference, says on its error output what differs and what to do.
# Any other status means it could not read the checkout or the series, a
# series entry that holds no change included.
#
# Each commit is compared with its series entry by what it changes, as
# export.sh writes it: every line from the patch's first file header on,
# whitespace and binary data included, but for the hunk headers, which keep
# only their "@@" since git versions write other function names there, and
# the index lines, which only name blobs. A branch differs where it holds a
# merge, which export.sh refuses, or does not start from its base. A commit
# that changes nothing is no patch, as format-patch leaves it out.
#
# It reads the branches named xrio, not what is checked out, and leaves
# uncommitted changes to the checks that read them (require_patched_checkout
# in common.sh).
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 )) || die "usage: check-series.sh CHROMIUM_SRC"
src=$(chromium_src "$1")
version=$(pinned_version)
actual=$(source_version "$src")
if [[ $actual != "$version" ]]; then
  echo "version $actual $version"
  echo "the checkout's source is $actual, not the pinned $version: run sync.sh, then import.sh" >&2
  exit 3
fi

# What a patch changes, as the header above says, as one checksum, or nothing
# for a patch that changes nothing. Read from standard input. awk and the
# checksum read bytes, so that no locale changes what they see.
patch_digest() {
  local changes sum
  # A signature, "-- " and the git version, which format-patch adds unless
  # told not to, is the last "-- " line when lines follow it and none of them
  # is a diff's: a removed line "- " reads "-- " too, but diff lines or
  # nothing follow it.
  changes=$(LC_ALL=C awk '
    !body && $0 == "---" { message_ended = 1; next }
    message_ended && !body && /^diff --git / { body = 1 }
    !body { next }
    /^@@ / { line[++n] = "@@"; next }
    /^index / { next }
    { line[++n] = $0; if ($0 == "-- ") last_dashes = n }
    END {
      end = n
      if (last_dashes && last_dashes < n) {
        end = last_dashes - 1
        for (i = last_dashes + 1; i <= n; i++)
          if (line[i] ~ /^([-+ \\]|@@|diff |GIT binary patch|literal |delta |old mode|new mode|new file|deleted file|similarity|rename |copy )/) end = n
      }
      for (i = 1; i <= end; i++) print line[i]
    }') || return 1
  [[ -n $changes ]] || return 0
  sum=$(printf '%s\n' "$changes" | sha256sum) || return 1
  echo "${sum%% *}"
}

# A commit's patch as export.sh writes it, with the same options and without
# personal or system git settings, so that both sides of the comparison are
# made alike.
commit_patch() {
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -C "$1" format-patch --stdout -1 \
    --zero-commit --no-signature --no-numbered --full-index --keep-subject \
    --no-cover-letter --no-thread --no-attach --no-notes --no-signoff \
    --no-to --no-cc --no-add-header --src-prefix=a/ --dst-prefix=b/ --no-relative "$2"
}

# The digests of a series' patches, one per line in order. A patch file that
# cannot be read, or that changes nothing, as one cut short does not, fails.
series_digests() {
  local patches=$1 list patch digest
  list=$(<"$patches/series") || return 1
  while IFS= read -r patch; do
    [[ -z $patch || $patch == \#* ]] && continue
    [[ -f $patches/$patch ]] || { echo "error: $patches/series names $patch, which is not there" >&2; return 1; }
    digest=$(patch_digest <"$patches/$patch") || return 1
    [[ -n $digest ]] || { echo "error: $patches/$patch changes nothing: export the series again" >&2; return 1; }
    echo "$digest"
  done <<<"$list"
}

# The digests of a branch's commits from its base, one per line in order;
# a commit that changes nothing gives none.
branch_digests() {
  local directory=$1 base=$2 commits commit patch digest
  commits=$(git -C "$directory" rev-list --reverse "$base..refs/heads/xrio") || return 1
  while IFS= read -r commit; do
    [[ -n $commit ]] || continue
    patch=$(commit_patch "$directory" "$commit") || return 1
    digest=$(patch_digest <<<"$patch") || return 1
    if [[ -n $digest ]]; then echo "$digest"; fi
  done <<<"$commits"
}

# Whether a repository's xrio branch holds its series; says why not on the
# error output. Exits 0 for the same, 3 for a difference, other for a
# failure to read.
compare_repository() {
  local repository=$1 directory base patches expected held merges
  directory=$(repository_dir "$src" "$repository") || return 1
  base=$(repository_base "$src" "$version" "$repository") || return 1
  patches=$(repository_patches "$repository")
  expected=$(series_digests "$patches") || return 1
  # A dependency the series has only begun to patch may have no xrio branch
  # yet: it holds none of the patches.
  if ! git -C "$directory" show-ref --verify --quiet refs/heads/xrio; then
    echo "$directory has no xrio branch: run import.sh" >&2
    return 3
  fi
  # A branch from another start holds other files under the same patches.
  if ! git -C "$directory" merge-base --is-ancestor "$base" refs/heads/xrio 2>/dev/null; then
    echo "the xrio branch of $directory does not start from $base: run import.sh" >&2
    return 3
  fi
  # A merge's own changes are in no patch, which export.sh refuses.
  merges=$(git -C "$directory" rev-list --merges "$base..refs/heads/xrio") || return 1
  if [[ -n $merges ]]; then
    echo "the xrio branch of $directory holds a merge: run import.sh" >&2
    return 3
  fi
  held=$(branch_digests "$directory" "$base") || return 1
  if [[ $held != "$expected" ]]; then
    echo "the xrio branch of $directory does not hold exactly the patches of $patches: run export.sh, or import.sh" >&2
    return 3
  fi
}

dependencies=$(patched_dependencies)
differing=()
repositories=(.)
while IFS= read -r path; do
  if [[ -n $path ]]; then repositories+=("$path"); fi
done <<<"$dependencies"
for repository in "${repositories[@]}"; do
  status=0
  compare_repository "$repository" || status=$?
  case $status in
    0) ;;
    3) differing+=("$(repository_name "$repository")") ;;
    *) die "the xrio branch of $(repository_name "$repository") cannot be compared with its series" ;;
  esac
done
# A dependency off its revision that no series patches puts changes in a
# build that no patch holds, which build.sh refuses and import.sh puts back.
moved=$(moved_dependencies "$src")
while IFS= read -r path; do
  if [[ -n $path ]] && ! grep -qxF "$path" <<<"$dependencies"; then
    differing+=("$path")
    echo "the dependency $path is not at the revision $version pins, and browser/patches has no patches for it: run export.sh, or import.sh" >&2
  fi
done <<<"$moved"
if (( ${#differing[@]} > 0 )); then
  echo "patches ${differing[*]}"
  exit 3
fi
echo same
