#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Deletes the release run's five artifacts that hold the release's archives
# or their files: the macOS archive's two, macos-unsigned and macos-signed,
# the Windows files' two, windows-unsigned and windows-signed, and
# release-files. Run by release.yml's jobs remove-artifacts, once the jobs
# that upload and take them have ended, and windows-approval, at the end of
# its window, before it asks for the run's cancel, so that the files stop
# being downloadable whether or not GitHub takes the cancel.
#
# It reads the run from GITHUB_REPOSITORY and GITHUB_RUN_ID, and calls
# GitHub's API through gh, with the job's token in GITHUB_TOKEN. Each listing
# and deletion is tried, whatever the one before it did, so that a failure
# to delete the first leaves the others deleted. GitHub served an artifact
# deleted seconds before, by its id, on 2026-12-07, and no longer did 20
# seconds later; so, against a listing that lags the same way, each name is
# then listed again, every 10 seconds for a minute, until none of it is
# listed, and each id still listed is deleted again before the next
# listing, so that a deletion GitHub refused for a moment is tried again
# within that minute, and the last listing reads the last deletion's
# result. It ends 0 once no artifact of the five names is listed, whatever
# failed before, and 1 when one is still listed, or cannot be listed, at
# the last listing.
set -euo pipefail

failed=0
names=(macos-unsigned macos-signed windows-unsigned windows-signed release-files)
ids_of() { gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?name=$1" --jq '.artifacts[].id'; }
for name in "${names[@]}"; do
  if ! ids=$(ids_of "$name"); then
    echo "::warning::The run's artifacts named $name could not be listed; they are listed again below."
    continue
  fi
  for id in $ids; do
    if gh api -X DELETE "repos/$GITHUB_REPOSITORY/actions/artifacts/$id"; then
      echo "Deleted the artifact $name ($id)."
    else
      echo "::warning::The artifact $name ($id) could not be deleted; it is tried again below while it is listed."
    fi
  done
done
for name in "${names[@]}"; do
  for try in 1 2 3 4 5 6 7; do
    if ids=$(ids_of "$name"); then
      if [[ -z $ids ]]; then
        echo "No artifact named $name is listed."
        continue 2
      fi
    else
      ids=""
    fi
    ((try < 7)) || break
    for id in $ids; do
      if gh api -X DELETE "repos/$GITHUB_REPOSITORY/actions/artifacts/$id" >/dev/null 2>&1; then
        echo "Deleted the artifact $name ($id) again."
      fi
    done
    sleep 10
  done
  echo "::error::An artifact named $name is still listed, or cannot be listed, at the last listing, a minute after the deletions."
  failed=1
done
exit "$failed"
