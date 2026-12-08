#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Finds, for a published release's tag, the run of image.yml that took and
# checked its image on the tag's push, and prints, as lines for
# GITHUB_OUTPUT, that run's ID, the version the tag names, and whether its
# release is the repository's newest stable release:
#
#   tag-run.sh [--wait-for-artifact <seconds>] <owner/name> <tag> <commit>
#
# With --wait-for-artifact, waits for the matching tag push instead of
# looking at published releases. Prints run, version and the exact artifact
# ID. A completed failed run or a successful run with no artifact is refused.
#
#   run=<run ID>
#   version=<version>
#   latest=true|false
#
# The run is the newest that succeeded on the tag's push at <commit>, the
# commit the release's tag names. It refuses a tag that is not v<version>,
# a tag with no such run, and a run whose artifact, kept 3 days, is gone,
# saying that the tag's run must be made again before its image is pushed.
# latest is true only when the tag's own release is published and not a prerelease, and no other such release has a tag
# v<version> of a higher version, so that neither a prerelease nor a push
# made again for an older release, after a newer one, moves the registries'
# latest. It is read when the job runs, not when the release was published,
# since a job made again runs later.
# It calls GitHub's API with gh, which reads the job's token from GH_TOKEN,
# and reads the answers with Python on standard input.
set -euo pipefail

die() {
  echo "::error::$*" >&2
  exit 1
}

wait_seconds=
if [[ ${1:-} == --wait-for-artifact ]]; then
  [[ ${2:-} =~ ^(0|[1-9][0-9]{0,3})$ ]] || die "Give a wait in whole seconds."
  wait_seconds=$2
  shift 2
fi
(($# == 3)) || die "usage: tag-run.sh [--wait-for-artifact <seconds>] <owner/name> <tag> <commit>"
repository=$1 tag=$2 commit=$3
[[ $repository =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "$repository is not a repository name."
release_tools=$(dirname "$0")/../release
version=$(python3 -B "$release_tools/package_tag.py" "$tag") || die "The tag $tag is not v<version>."
[[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || die "$commit is not a commit's full name."
artifact="xrio-image-$tag"

kept_artifact() {
  gh api "repos/$repository/actions/runs/$1/artifacts?name=$artifact&per_page=100" |
    python3 -c '
import json, sys
name = sys.argv[1]
kept = [artifact["id"] for artifact in json.load(sys.stdin)["artifacts"]
        if artifact["name"] == name and artifact["expired"] is False]
if len(kept) == 1 and type(kept[0]) is int and kept[0] > 0:
    print(kept[0])
' "$artifact"
}

if [[ -n $wait_seconds ]]; then
  deadline=$((SECONDS + wait_seconds))
  while :; do
    found=$(gh api "repos/$repository/actions/workflows/image.yml/runs?event=push&head_sha=$commit&branch=$tag&per_page=100" |
      python3 -c '
import json, sys
tag, commit = sys.argv[1:]
for run in json.load(sys.stdin)["workflow_runs"]:
    if run["head_branch"] == tag and run["head_sha"] == commit and run["event"] == "push":
        if run["status"] == "completed":
            if run["conclusion"] != "success":
                print("failed")
            elif type(run["id"]) is int and run["id"] > 0:
                print(run["id"])
        break
' "$tag" "$commit") || die "Could not read the image workflow run for $tag."
    [[ $found != failed ]] || die "The image workflow for $tag at $commit failed: no draft can be made."
    [[ -z $found ]] || break
    ((SECONDS < deadline)) || die "Timed out waiting for the image workflow for $tag at $commit."
    sleep 10
  done
  retained=$(kept_artifact "$found") || die "Could not read the image artifact for $tag."
  [[ -n $retained ]] || die "The image workflow for $tag kept no usable artifact $artifact."
  printf 'run=%s\nversion=%s\nartifact=%s\n' "$found" "$version" "$retained"
  exit 0
fi

# The runs are listed newest first; a tag's push is the run whose branch, as
# GitHub names it for a tag, is the tag.
runs=$(gh api "repos/$repository/actions/workflows/image.yml/runs?event=push&status=success&head_sha=$commit&per_page=100")
run=$(TAG=$tag python3 -c '
import json, os, sys
runs = json.load(sys.stdin)["workflow_runs"]
print(next((str(run["id"]) for run in runs if run["head_branch"] == os.environ["TAG"]), ""))
' <<<"$runs")
[[ -n $run ]] || die "No run of image.yml succeeded on the push of $tag at $commit, so there is no image to push: push the tag, or make its run again, then publish the release."

retained=$(kept_artifact "$run") || die "Could not read the image artifact for $tag."
[[ -n $retained ]] || die "The run $run of $tag no longer has its artifact $artifact, which is kept 3 days: make that run again, then run this workflow's push jobs again."

releases=$(gh api --paginate --slurp "repos/$repository/releases?per_page=100")
latest=$(PYTHONPATH="$release_tools" python3 -B -c '
import json, sys
from package_tag import parse_package_tag

def version_parts(version):
    return tuple(int(part) for part in version.split("."))

tag, version = sys.argv[1:]
version = version_parts(version)
stable = [release for page in json.load(sys.stdin) for release in page
          if release["draft"] is False and release["prerelease"] is False]
published = [
    version_parts(candidate)
    for release in stable
    if (candidate := parse_package_tag(release["tag_name"])) is not None
]
own = any(release["tag_name"] == tag for release in stable)
print("true" if own and not any(other > version for other in published) else "false")
' "$tag" "$version" <<<"$releases")

echo "run=$run"
echo "version=$version"
echo "latest=$latest"
