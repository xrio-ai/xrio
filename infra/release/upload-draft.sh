#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Makes a draft release of a tag and uploads a release's files to it:
#
#   GITHUB_TOKEN=... upload-draft.sh <owner/name> <tag> <notes> <file>...
#
# The release stays a draft: publishing it is a person's step, once they
# have read it. A tag that has a release already, a draft among them, is
# refused, so that a second run makes no second draft beside the first.
# Each file is uploaded under its own name, which must be of letters,
# digits, dots, dashes and underscores alone, as GitHub keeps it. It prints
# the draft's address.
#
# It talks to GitHub's REST API with curl, which the runner's image has.
# The token reaches curl as a header read from its standard input, never as
# an argument, so that no process listing or log shows it; nothing printed
# holds it. GITHUB_API_URL names the API, as in GitHub Actions; by default
# https://api.github.com.
set -euo pipefail

die() {
  echo "upload-draft.sh: $*" >&2
  exit 1
}

(($# >= 4)) || die "usage: GITHUB_TOKEN=... upload-draft.sh <owner/name> <tag> <notes> <file>..."
repository=$1
tag=$2
notes=$3
shift 3
[[ -n ${GITHUB_TOKEN:-} ]] || die "GITHUB_TOKEN is not set"
[[ $repository =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "$repository is not <owner>/<name>"
[[ $tag =~ ^[A-Za-z0-9_.-]+$ ]] || die "the tag $tag is not of letters, digits, dots, dashes and underscores"
[[ -f $notes ]] || die "$notes is not a file"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || die "$file is not a regular file"
  [[ ${file##*/} =~ ^[A-Za-z0-9_.-]+$ ]] || die "${file##*/} is not named with letters, digits, dots, dashes and underscores alone"
done
api=${GITHUB_API_URL:-https://api.github.com}

# curl with the token's header from standard input; its other arguments as
# given. It fails on an HTTP error, printing GitHub's answer, which never
# holds the token.
github() {
  printf 'Authorization: Bearer %s\nAccept: application/vnd.github+json\nX-GitHub-Api-Version: 2022-11-28\n' \
    "$GITHUB_TOKEN" | curl --silent --show-error --fail-with-body --header @- "$@"
}
# The field <name> of the JSON object on standard input, which must be a string or a number.
field() {
  node -e '
    let text = ""
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const value = JSON.parse(text)[process.argv[1]]
      if (typeof value !== "string" && typeof value !== "number") process.exit(1)
      console.log(value)
    })
  ' "$1"
}

# The newest hundred releases, drafts among them, which GitHub lists only to
# those who can write: enough to find a release of a tag made for one build.
releases=$(github "$api/repos/$repository/releases?per_page=100") || die "the releases of $repository cannot be listed"
taken=$(node -e '
  const tag = process.argv[1]
  const releases = JSON.parse(process.argv[2])
  console.log(releases.filter((release) => release.tag_name === tag).length)
' "$tag" "$releases") || die "the releases of $repository cannot be read"
((taken == 0)) || die "$tag has a release already, draft or not: remove it, or tag the build again"

request=$(node -e '
  const [tag, notes] = process.argv.slice(1)
  console.log(JSON.stringify({ tag_name: tag, name: tag, body: notes, draft: true, prerelease: false }))
' "$tag" "$(<"$notes")")
release=$(github -X POST --data-binary "$request" "$api/repos/$repository/releases") ||
  die "the draft of $tag cannot be made"
id=$(field id <<<"$release") || die "GitHub's answer names no release"
node -e 'process.exit(JSON.parse(process.argv[1]).draft === true ? 0 : 1)' "$release" ||
  die "the release $id of $tag is not a draft: unpublish it by hand before anyone reads it"
uploads=$(field upload_url <<<"$release") || die "GitHub's answer names no address for uploads"
address=$(field html_url <<<"$release") || die "GitHub's answer names no address"
# The answer's upload address is a template, ending in {?name,label}.
uploads=${uploads%%\{*}

for file in "$@"; do
  github -X POST --header "Content-Type: application/octet-stream" --data-binary "@$file" \
    "$uploads?name=${file##*/}" >/dev/null || die "${file##*/} was not uploaded to the draft $id"
  echo "Uploaded ${file##*/}"
done
echo "The draft release of $tag, which a person publishes: $address"
