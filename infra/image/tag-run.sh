#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Finds, for a published release's tag, the run of image.yml that took and
# checked its image on the tag's push, and prints, as lines for
# GITHUB_OUTPUT, that run's ID, the version the tag names, and whether that
# version is the newest of the repository's published releases:
#
#   tag-run.sh <owner/name> <tag> <commit>
#
#   run=<run ID>
#   version=<version>
#   latest=true|false
#
# The run is the newest that succeeded on the tag's push at <commit>, the
# commit the release's tag names. It refuses a tag that is not v<version>,
# a tag with no such run, and a run whose artifact, kept 3 days, is gone,
# saying that the tag's run must be made again before its image is pushed.
# latest is true only when the tag's own release is among the newest 100,
# published and not a prerelease, and no other such release has a tag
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

(($# == 3)) || die "usage: tag-run.sh <owner/name> <tag> <commit>"
repository=$1 tag=$2 commit=$3
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "The tag $tag is not v<version>."
version=${BASH_REMATCH[1]}
[[ $commit =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || die "$commit is not a commit's full name."

# The runs are listed newest first; a tag's push is the run whose branch, as
# GitHub names it for a tag, is the tag.
runs=$(gh api "repos/$repository/actions/workflows/image.yml/runs?event=push&status=success&head_sha=$commit&per_page=100")
run=$(TAG=$tag python3 -c '
import json, os, sys
runs = json.load(sys.stdin)["workflow_runs"]
print(next((str(run["id"]) for run in runs if run["head_branch"] == os.environ["TAG"]), ""))
' <<<"$runs")
[[ -n $run ]] || die "No run of image.yml succeeded on the push of $tag at $commit, so there is no image to push: push the tag, or make its run again, then publish the release."

artifact="xrio-image-$tag"
artifacts=$(gh api "repos/$repository/actions/runs/$run/artifacts?name=$artifact&per_page=100")
kept=$(NAME=$artifact python3 -c '
import json, os, sys
artifacts = json.load(sys.stdin)["artifacts"]
print(sum(1 for artifact in artifacts if artifact["name"] == os.environ["NAME"] and not artifact["expired"]))
' <<<"$artifacts")
((kept > 0)) || die "The run $run of $tag no longer has its artifact $artifact, which is kept 3 days: make that run again, then run this workflow's push jobs again."

releases=$(gh api "repos/$repository/releases?per_page=100")
latest=$(TAG=$tag VERSION=$version python3 -c '
import json, os, re, sys
version = tuple(int(part) for part in os.environ["VERSION"].split("."))
stable = [release for release in json.load(sys.stdin) if not release["draft"] and not release["prerelease"]]
published = [
    tuple(int(part) for part in match.groups())
    for release in stable
    for match in [re.fullmatch(r"v([0-9]+)\.([0-9]+)\.([0-9]+)", release["tag_name"])]
    if match
]
own = any(release["tag_name"] == os.environ["TAG"] for release in stable)
print("true" if own and not any(other > version for other in published) else "false")
' <<<"$releases")

echo "run=$run"
echo "version=$version"
echo "latest=$latest"
