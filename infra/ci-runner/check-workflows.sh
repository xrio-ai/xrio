#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks the workflows under .github/workflows/ with actionlint, which reads
# them as GitHub does and finds what GitHub would refuse before a push shows
# it: GitHub runs no job of a file it refuses, so the push shows only a failed
# run with no job and no log, as for a job's env that names the runner
# context, which GitHub gives no job's env. actionlint also checks each run
# script with ShellCheck, the expressions' types, and each action's inputs.
#
# Usage: check-workflows.sh
#
# It fetches actionlint's release for Linux on x64 at the version pinned here,
# checks the archive by the SHA-256 pinned here, which is the one the release's
# own checksum list gives, and runs it in a folder of its own that it removes
# after. It needs ShellCheck on the PATH, as the runners' image pins it, and
# names it to actionlint: actionlint passes over the run scripts in silence
# when it finds none. It reads .github/actionlint.yaml, which declares our own
# runners' label and passes over one message in one file, as it says why, and
# exits with actionlint's status: 0 when nothing is found, 1 when something is,
# printed one finding a line, and 2, or actionlint's own 3, as for settings it
# cannot read, when it cannot check.
set -euo pipefail

# Moved with the tools the runners' image pins in infra/ci-runner/Dockerfile,
# ShellCheck's among them, though the image does not hold it: the job fetches
# it here. When the version moves, read whether its release knows
# concurrency's key queue, which .github/actionlint.yaml passes over in
# release-pr.yml until one does, and remove that entry if it does.
version=1.7.12
sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8

die() {
  echo "check-workflows.sh: $*" >&2
  exit 2
}

(($# == 0)) || die "usage: check-workflows.sh"
[[ $(uname -s)/$(uname -m) == Linux/x86_64 ]] || die "it fetches actionlint for Linux on x64, not for $(uname -s) on $(uname -m)"
for tool in curl sha256sum tar; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
shellcheck=$(command -v shellcheck) || die "shellcheck not found: actionlint would check no run script without it"
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
cd "$(dirname "$0")/../.."
config=.github/actionlint.yaml
[[ -f $config ]] || die "$PWD/$config is missing"
shopt -s nullglob
workflows=(.github/workflows/*.yml .github/workflows/*.yaml)
((${#workflows[@]} > 0)) || die "$PWD/.github/workflows holds no workflow"

folder=$(mktemp -d) || die "could not make a folder for actionlint"
trap 'rm -rf "$folder"' EXIT
archive=actionlint_${version}_linux_amd64.tar.gz
url=https://github.com/rhysd/actionlint/releases/download/v$version/$archive
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
  --output "$folder/$archive" "$url" || die "could not download $url"
[[ $(sha256sum <"$folder/$archive" | cut -d' ' -f1) == "$sha256" ]] ||
  die "the download from $url does not have the SHA-256 pinned here"
tar -xzf "$folder/$archive" -C "$folder" actionlint || die "the download from $url holds no actionlint"

# The last command, so that its status is the script's, the trap still
# removing the folder.
"$folder/actionlint" -no-color -oneline -config-file "$config" -shellcheck "$shellcheck" "${workflows[@]}"
