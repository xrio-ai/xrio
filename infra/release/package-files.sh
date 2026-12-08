#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the packages of a release of xrio, with the build of Xrio Browser the release pins, checks them, and
# writes what its draft holds:
#
#   package-files.sh <owner/name> <tag> <pin> <out> (--workspace <checkout> | <changelog>...)
#
# Run from the checkout of the tagged commit. Stable packages use its
# installed workspace. Nightly packages set their versions in a temporary
# checkout and use the browser release for the same night. <pin> is the folder pin-release.sh wrote: the browser
# release the release pins, release.json, and its list's text,
# release-list.unsigned.json, with, where that release is published, its
# list as served, release-list.json. In order, each of these must hold, or
# it says which does not and exits 1, the checks that build nothing first:
# 1. The package and browser releases agree on the channel and nightly date.
#    For a stable release, the workflow gives --workspace <checkout> to find
#    the group's Changesets changelogs and read the notes for <version>.
# 2. The npm and Python manifests match the versions encoded in the tag.
# 3. A published browser release's list passes check-published-list.ts, as
#    the release-list branch's writer holds one: signed by a key this
#    commit's Engine trusts, signing the text byte for byte, its newest build
#    the browser tag's version with its files in that release. A draft's
#    list, a rehearsal's, is signed with a key thrown away, so only
#    pin-release.sh's reading of its text holds it.
# 4. Each npm package built and packed as pack.sh says, xrio-dev's build
#    given the list's text, and each packed file passing the checks CI runs
#    on it, check-command.sh's and check-packed.sh's, which hold its files,
#    manifest and name, its packed manifest at <version>; xrio-dev holding
#    pinned-build.json, of the list's first build.
# 5. The Python SDK, xrio, built by uv as a wheel and a source archive of
#    <version>, by their names, which twine checks as PyPI would.
# Into <out>, a new folder, it writes files/, the five packages and
# SHA256SUMS, which names each of them, and notes.md, the draft's text: the
# browser release the packages pin, then that version's release notes. Nothing
# is published. The npm packages keep their manifests' private flag until
# it is removed on main for launch. The archives this script checks are
# the archives a release will publish, byte for byte.
set -euo pipefail

die() {
  echo "package-files.sh: $*" >&2
  exit 1
}

(($# >= 5)) || die "usage: package-files.sh <owner/name> <tag> <pin> <out> (--workspace <checkout> | <changelog>...)"
repository=$1
tag=$2
unset CDPATH
pin=$(cd "$3" && pwd) || die "$3 is not a folder"
out=$4
shift 4
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
# shellcheck source=package-tag.sh
source "$here/package-tag.sh"
read_package_tag "$tag" || die "the tag $tag is not v<version> or v<version>-next.<yyyymmdd>"
# shellcheck source=github-api.sh
source "$here/github-api.sh"
# shellcheck source=../packages/pack.sh
source "$root/infra/packages/pack.sh"

# A stable pin cannot carry a nightly build, and a nightly pin must come
# from the same date even when two nights built identical browser inputs.
browser_tag=$(json 'return value.tag_name' <"$pin/release.json") || die "$pin/release.json names no release"
channel=$(browser_channel "$browser_tag")
browser_version=$(browser_release_version "$browser_tag" "$channel") || die "$browser_tag is no browser release's tag"
prerelease=false
if [[ -z $nightly_date ]]; then
  [[ $channel == stable ]] || die "$browser_tag does not match the package release channel and date"
  section=$(node "$here/package-notes.mjs" "$npm_version" "$@") ||
    die "the release notes for $npm_version cannot be read"
else
  [[ $channel == next && $browser_tag == *"-next.$nightly_date" ]] ||
    die "$browser_tag does not match the package release channel and date"
  prerelease=true
  section="Nightly build for $nightly_date."
fi
json 'return (value.prerelease ?? false) === (args[0] === "true") ? "" : undefined' "$prerelease" \
  <"$pin/release.json" >/dev/null || die "$browser_tag has the wrong prerelease flag"
json 'return (value.builds?.[0]?.channel ?? "stable") === args[0] ? "" : undefined' "$channel" \
  <"$pin/release-list.unsigned.json" >/dev/null || die "$browser_tag has the wrong list channel"

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xrio-packages.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

if [[ -n $nightly_date ]]; then
  # The source checkout stays suitable for another run at the same commit.
  git clone --quiet --shared --no-checkout -- "$root" "$work/checkout"
  git -C "$work/checkout" checkout --quiet --detach "$(git -C "$root" rev-parse HEAD)"
  root=$work/checkout
  (
    cd "$root"
    node "$here/set-nightly-versions.mjs" "$npm_version"
    python3 "$here/set-python-version.py" sdks/python "$python_version"
    pnpm install --frozen-lockfile
  ) >&2
fi

for folder in apps/xrio packages/contract packages/sdk; do
  given=$(json 'return value.version' <"$root/$folder/package.json") || die "$folder/package.json gives no version"
  [[ $given == "$npm_version" ]] || die "$folder/package.json gives $given, not $npm_version"
done
given=$(cd "$root/sdks/python" && uv version --short) || die "sdks/python/pyproject.toml gives no version"
[[ $given == "$python_version" ]] || die "sdks/python/pyproject.toml gives $given, not $python_version"

mkdir -- "$out" "$out/files" || die "$out cannot be made: name a new folder"

flag=()
[[ $channel != next ]] || flag+=(--nightly)
if json 'return value.draft === false ? "" : undefined' <"$pin/release.json" >/dev/null; then
  json 'return JSON.stringify(value.assets)' <"$pin/release.json" >"$work/assets.json" || die "$pin/release.json lists no files"
  (cd "$root/packages/engine" && node scripts/check-published-list.ts --unsigned "$pin/release-list.unsigned.json" \
    --version "$browser_version" --downloads-at "https://github.com/$repository/releases/download/$browser_tag/" \
    --assets "$work/assets.json" "${flag[@]}" "$pin/release-list.json") || die "the list of $browser_tag is refused"
fi

# 4. The npm packages, each packed into a folder of its own under work.
mkdir "$work/xrio" "$work/contract" "$work/sdk"
command=$(pack_package "$root/apps/xrio" "$work/xrio" --release-list "$pin/release-list.unsigned.json" "${flag[@]}") ||
  die "xrio-dev cannot be built and packed with the list of $browser_tag"
contract=$(pack_package "$root/packages/contract" "$work/contract") || die "xrio-contract cannot be built and packed"
sdk=$(pack_package "$root/packages/sdk" "$work/sdk") || die "xrio-sdk cannot be built and packed"
bash "$root/infra/packages/check-command.sh" --packed "$command" || die "the packed xrio-dev is refused"
bash "$root/infra/packages/check-packed.sh" --packed-from "$root/packages/contract" "$contract" ||
  die "the packed xrio-contract is refused"
bash "$root/infra/packages/check-packed.sh" --packed-from "$root/packages/sdk" "$sdk" || die "the packed xrio-sdk is refused"
pinned=$(tar -xzOf "$command" package/pinned-build.json | json 'return value.version') ||
  die "the packed xrio-dev holds no pin"
[[ $pinned == "$browser_version" ]] || die "the packed xrio-dev pins $pinned, not $browser_version"
for packed in "$command" "$contract" "$sdk"; do
  manifest=$(tar -xzOf "$packed" package/package.json | json 'return value.name + " " + value.version') ||
    die "${packed##*/} has no manifest"
  [[ ${manifest#* } == "$npm_version" ]] || die "the packed ${manifest% *} is at ${manifest#* }, not $npm_version"
  cp -- "$packed" "$out/files/"
done

# 5. The Python SDK.
(cd "$root/sdks/python" && uv build --quiet --out-dir "$work/python" && uv run --locked twine check --strict "$work"/python/*) ||
  die "the Python SDK cannot be built, or twine refuses it"
python=("xrio-$python_version-py3-none-any.whl" "xrio-$python_version.tar.gz")
# Its archives, whatever else uv writes beside them, as its own .gitignore.
built=$(find "$work/python" -mindepth 1 \( -name '*.whl' -o -name '*.tar.gz' \) -printf '%f\n' | LC_ALL=C sort)
[[ $built == "$(printf '%s\n' "${python[@]}" | LC_ALL=C sort)" ]] ||
  die "the Python SDK's archives are not ${python[*]}: $(tr '\n' ' ' <<<"$built")"
cp -- "${python[@]/#/$work/python/}" "$out/files/"

printf 'Pins Xrio Browser %s, of the release %s.\n\n%s\n' "$browser_version" "$browser_tag" "$section" >"$out/notes.md"
if ! (cd "$out/files" && sha256sum -- * >"$work/SHA256SUMS") || ! mv -- "$work/SHA256SUMS" "$out/files/"; then
  die "SHA256SUMS cannot be written"
fi
ls "$out/files"
