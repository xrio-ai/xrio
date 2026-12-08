#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks the published release handoff with a real version tag, package
# archives, and the stand-in for GitHub's API. It makes no registry request.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
token=fixture-github-token
fail() { echo "test-prepare-package-publish.sh: $*" >&2; exit 1; }
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"

mkdir -p "$work/bin" "$work/files" "$work/assets" "$work/repository/apps/xrio" "$work/package"
ln -s "$here/fixtures/curl.sh" "$work/bin/curl"
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
[[ $GH_TOKEN == fixture-github-token ]]
[[ $1 == attestation && $2 == verify ]]
manifest=$3
shift 3
[[ $* == "--repo o/r --signer-workflow o/r/.github/workflows/package-release.yml --source-ref refs/tags/$TEST_TAG --source-digest $TEST_COMMIT --deny-self-hosted-runners" ]]
cmp -s "$manifest" "$TEST_ATTESTED_MANIFEST"
GH
chmod +x "$work/bin/gh"
cd "$work/repository"
git init -q --initial-branch=main
git config user.name "Release fixture"
git config user.email "fixture@example.org"
printf '{"version":"0.0.0"}\n' >apps/xrio/package.json
git add apps/xrio/package.json
git commit -qm "Initial version"
printf '{"version":"0.1.0"}\n' >apps/xrio/package.json
git commit -qam "Release version"
git tag v0.1.0
commit=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/main "$commit"

version=0.1.0
tag=v$version
prerelease=false
names=(xrio-contract-0.1.0.tgz xrio-dev-0.1.0.tgz xrio-sdk-0.1.0.tgz xrio-0.1.0-py3-none-any.whl xrio-0.1.0.tar.gz)
npm_archive() {
  printf '{"name":"%s","version":"%s","private":%s}\n' "$1" "$version" "$2" >"$work/package/package.json"
  tar -C "$work" -czf "$work/files/$3" package/package.json
}
for name in xrio-contract xrio-dev xrio-sdk; do npm_archive "$name" false "$name-0.1.0.tgz"; done
printf 'wheel\n' >"$work/files/${names[3]}"
printf 'source distribution\n' >"$work/files/${names[4]}"
source_name=xrio-image-0.1.0-source.tar.xz
printf 'image source bundle\n' >"$work/files/$source_name"
release() {
  (
    cd "$work/files"
    sha256sum -- "${names[@]}" >SHA256SUMS
    id=0
    for name in "${names[@]}" SHA256SUMS "$source_name"; do
      id=$((id + 1))
      cp -- "$name" "$work/assets/$id"
      sum=$(sha256sum <"$name")
      printf '%s %s %s %s\n' "$id" "$name" "${sum%% *}" "$(wc -c <"$name")"
    done
  ) | node -e '
    const lines = require("node:fs").readFileSync(0, "utf8").trim().split("\n")
    const assets = lines.map((line) => {
      const [id, name, digest, size] = line.split(" ")
      return { id: Number(id), name, digest: "sha256:" + digest, size: Number(size), state: "uploaded" }
    })
    console.log(JSON.stringify({
      id: 7, tag_name: process.argv[1], draft: false, prerelease: process.argv[2] === "true",
      published_at: "2026-10-01T00:00:00Z", assets
    }))
  ' "$tag" "$prerelease"
}

run() {
  rm -rf "$work/out" "$work/log"
  mkdir "$work/log"
  PATH=$work/bin:$PATH GITHUB_API_URL=https://api.example GITHUB_TOKEN=$token FAKE_LOG=$work/log \
    FAKE_ASSETS_DIR=$work/assets FAKE_TAG_SHAS=${TEST_TAG_SHAS:-$commit} FAKE_RELEASE="$published" \
    TEST_COMMIT=$commit TEST_TAG="${1:-v0.1.0}" TEST_ATTESTED_MANIFEST=${ATTESTED_MANIFEST:-$work/attested} \
    bash "$here/prepare-package-publish.sh" o/r "${1:-v0.1.0}" "$work/out" >"$work/stdout" 2>"$work/stderr"
}
published=$(release)
{
  printf 'release 7\n'
  cat "$work/files/SHA256SUMS"
  (cd "$work/files" && sha256sum -- "$source_name")
} >"$work/attested"
cp "$work/files/xrio-dev-0.1.0.tgz" "$work/original.tgz"
passes "the stable published release even with no retained workflow artifact"
for name in "${names[@]}"; do
  cmp -s "$work/files/$name" "$work/out/$name" || fail "expected $name byte for byte"
done
token_kept "the stable published release"
authorization_read "the stable published release"

stable=$published
check_source_asset() {
  PATH=$work/bin:$PATH GITHUB_API_URL=https://api.example GITHUB_TOKEN=$token FAKE_LOG=$work/log \
    FAKE_RELEASE="$published" bash "$here/check-image-source-asset.sh" o/r "$tag" "$1"
}
source_sum=$(sha256sum <"$work/files/$source_name")
check_source_asset "${source_sum%% *}" || fail "the published image source digest was refused"
if check_source_asset "$(printf '%064d' 0)" >"$work/stdout" 2>"$work/stderr"; then
  fail "a different image source digest passed"
fi
grep -Fq "differs from the image source that was checked" "$work/stderr" || fail "wrong source digest refusal"
published=$(node -e '
  const release = JSON.parse(process.argv[1])
  release.assets = release.assets.filter(({ name }) => name !== process.argv[2])
  console.log(JSON.stringify(release))
' "$stable" "$source_name")
refused "has no verified image source asset" "missing image source"
published=$stable
printf 'substituted image source bundle\n' >"$work/files/$source_name"
published=$(release)
refused "no matching attestation" "different image source"
printf 'image source bundle\n' >"$work/files/$source_name"
published=$(release)
published=${stable/\"draft\":false/\"draft\":true}
refused "has no published release with the matching prerelease flag" "draft"
[[ ! -e $work/log/downloaded ]] || fail "a draft's assets were downloaded"
published=${stable/\"prerelease\":false/\"prerelease\":true}
refused "has no published release with the matching prerelease flag" "prerelease"
published=$stable
refused "expected a stable or nightly package release tag" "other tag" browser-1.2.3.4
git update-ref refs/remotes/origin/main "$commit^"
refused "is not on origin/main" "tag outside main"
git update-ref refs/remotes/origin/main "$commit"

rm "$work/assets/2"
refused "cannot verify xrio-dev-0.1.0.tgz" "missing asset"
cp -- "$work/files/xrio-dev-0.1.0.tgz" "$work/assets/2"
printf 'damaged\n' >>"$work/assets/2"
refused "as downloaded, is not the file GitHub keeps" "wrong asset digest"

# A new asset with a valid GitHub digest, but not the digest in SHA256SUMS.
published=$(node -e '
  const release = JSON.parse(process.argv[1])
  release.assets[1].digest = "sha256:" + process.argv[2]
  console.log(JSON.stringify(release))
' "$stable" "$(sha256sum <"$work/assets/2" | cut -d' ' -f1)")
refused "is not of the SHA-256" "wrong release checksum"

npm_archive xrio-dev true xrio-dev-0.1.0.tgz
published=$(release)
refused "is not a publishable package" "private npm manifest"
npm_archive a-different-package false xrio-dev-0.1.0.tgz
published=$(release)
refused "is not a publishable package" "wrong npm name"
cp "$work/original.tgz" "$work/files/xrio-dev-0.1.0.tgz"
published=$(release)
ATTESTED_MANIFEST=$work/missing refused "no matching attestation" "missing attestation"
TEST_TAG_SHAS=cccccccccccccccccccccccccccccccccccccccc refused "no longer names the checked commit" "moved tag"
FAKE_RELEASE_LATER=${published/\"id\":7/\"id\":8} refused "release changed while downloading" "changed release"
[[ ! -e $work/out ]] || fail "a refused release left files to publish"
printf '{"name":"xrio-dev","version":"0.1.0","description":"a replacement"}\n' >"$work/package/package.json"
tar -C "$work" -czf "$work/files/xrio-dev-0.1.0.tgz" package/package.json
published=$(release)
refused "no matching attestation" "replaced package and matching release checksum"
version=0.1.1-next.20261208
tag=v$version
prerelease=true
git tag "$tag" "$commit"
names=("xrio-contract-$version.tgz" "xrio-dev-$version.tgz" "xrio-sdk-$version.tgz"
  xrio-0.1.1.dev20261208-py3-none-any.whl xrio-0.1.1.dev20261208.tar.gz)
for name in xrio-contract xrio-dev xrio-sdk; do npm_archive "$name" false "$name-$version.tgz"; done
printf 'nightly wheel\n' >"$work/files/${names[3]}"
printf 'nightly source distribution\n' >"$work/files/${names[4]}"
source_name=xrio-image-$version-source.tar.xz
printf 'nightly image source bundle\n' >"$work/files/$source_name"
published=$(release)
{
  printf 'release 7\n'
  cat "$work/files/SHA256SUMS"
  (cd "$work/files" && sha256sum -- "$source_name")
} >"$work/attested"
passes "the checked prerelease uses the npm and Python nightly version forms" "$tag"
for name in "${names[@]}"; do
  cmp -s "$work/files/$name" "$work/out/$name" || fail "expected nightly $name byte for byte"
done
source_sum=$(sha256sum <"$work/files/$source_name")
check_source_asset "${source_sum%% *}" || fail "the published nightly image source digest was refused"
published=${published/\"prerelease\":true/\"prerelease\":false}
refused "matching prerelease flag" "a nightly marked stable" "$tag"

echo "prepare-package-publish.sh checks the release, version tag, assets and npm manifests before handing on any package"
