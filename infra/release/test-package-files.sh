#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks package-files.sh on this checkout, at the version its packages are
# at, with a changelog of its own written for the test and a draft's list
# of a build this release runs: it writes the five packages, each at that
# version, and SHA256SUMS naming them, xrio-dev pinning the list's first
# build, and the draft's text, the browser release pinned and then the
# changelog's section for the version alone, from its heading to the next.
# It refuses an invalid tag, a missing changelog section, conflicting
# manifest versions, an untrusted signed list or an existing output folder.
# It preserves any changelog or pin already in the checkout.
set -euo pipefail
shopt -s inherit_errexit
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fixtures/assertions.sh
source "$here/fixtures/assertions.sh"
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
changelog=$work/CHANGELOG.md
pin_file=$root/apps/xrio/pinned-build.json
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}
# The check of the packed xrio-dev reads the repository's paths from Git's
# list of its files, as test-check-command.sh says; outside CI, a copy
# without Git's data skips this test, saying so.
top=$(git -C "$root" rev-parse --show-toplevel 2>/dev/null) || top=""
if [[ $top != "$(cd "$root" && pwd -P)" && ${GITHUB_ACTIONS:-} != true ]]; then
  echo "skipped: $root is no Git checkout, whose list of files the check of the packed xrio-dev reads; CI runs this test in one"
  exit 0
fi
if [[ -e $pin_file || -L $pin_file ]]; then
  cp -a -- "$pin_file" "$work/original-pin"
fi
restore() {
  rm -f -- "$pin_file"
  if [[ -e $work/original-pin || -L $work/original-pin ]]; then
    mv -- "$work/original-pin" "$pin_file"
  fi
  rm -rf -- "$work"
}
trap restore EXIT
if [[ -f $root/apps/xrio/CHANGELOG.md ]]; then
  cp -- "$root/apps/xrio/CHANGELOG.md" "$work/checkout-changelog"
fi
version=$(node -p 'require(process.argv[1]).version' "$root/apps/xrio/package.json")
next=$(node -p 'const [a, b, c] = process.argv[1].split("."); [a, b, Number(c) + 1].join(".")' "$version")
printf '# xrio-dev\n\n## %s\n\n### Patch Changes\n\n- Later.\n\n## %s\n\n### Minor Changes\n\n- "The" first.\n\n## %s\n\n- Earlier.\n' \
  "$next" "$version" "$version-next.20261201" >"$changelog"
# A draft of the browser release of the Persona library's version, as
# pin-release.sh writes it, and the same release published, with a list
# signed by nothing.
mkdir "$work/draft" "$work/published"
browser=$(node -e "
  const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
  const [personas, draft, published] = process.argv.slice(1)
  const [version] = readdirSync(personas).filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(personas + '/' + name, 'utf8')).device.browserVersion)
  const at = 'https://github.com/o/r/releases/download/browser-' + version + '/'
  const download = { url: at + 'xrio-browser-' + version + '-linux-x64.tar.xz', sha256: 'a'.repeat(64), size: 10,
    executable: 'chrome', build: '0123456789abcdef', personaSchema: 1 }
  const database = { url: at + 'dbip-city-lite.mmdb.gz', sha256: 'c'.repeat(64), size: 20, buildEpoch: 1764547200 }
  const text = JSON.stringify({ issuedAt: Date.UTC(2026, 11, 7), builds: [{ version, security: true,
    downloads: { 'linux-x64': download }, locationDatabase: database }] })
  const release = { id: 7, tag_name: 'browser-' + version, draft: true, assets: [] }
  for (const [folder, isDraft] of [[draft, true], [published, false]]) {
    writeFileSync(folder + '/release.json', JSON.stringify({ ...release, draft: isDraft }))
    writeFileSync(folder + '/release-list.unsigned.json', text)
  }
  writeFileSync(published + '/release-list.json', JSON.stringify({ list: text, signatures: [] }))
  console.log(version)
" "$root/packages/engine/personas" "$work/draft" "$work/published")

package_files=$here/package-files.sh
run() { # <tag> [<pin>]
  rm -rf "$work/out"
  bash "$package_files" o/r "$1" "${2:-$work/draft}" "$work/out" "$changelog" >"$work/stdout" 2>"$work/stderr"
}
pin_refused() { # <what the refusal says> <the case> <run's arguments>...
  refused "$@"
  if [[ -L $work/original-pin ]]; then
    [[ -L $pin_file && $(readlink "$pin_file") == "$(readlink "$work/original-pin")" ]] ||
      fail "It changed the existing pin before refusing: $2"
  elif [[ -e $work/original-pin ]]; then
    cmp -s "$work/original-pin" "$pin_file" || fail "It changed the existing pin before refusing: $2"
  else
    [[ ! -e $pin_file ]] || fail "It built xrio-dev before refusing: $2"
  fi
}

pin_refused "the tag v$version-rc.1 is not v<version>" "a prerelease's tag" "v$version-rc.1"
pin_refused "has no section for 9.9.9" "a version the changelog lacks" v9.9.9
pin_refused "apps/xrio/package.json gives $version, not $next" "a version the manifests do not give" "v$next"
pin_refused "the list of browser-$browser is refused" "a published release's list signed by nothing" "v$version" "$work/published"
rm -rf "$work/out" && mkdir "$work/out"
if bash "$here/package-files.sh" o/r "v$version" "$work/draft" "$work/out" "$changelog" 2>"$work/stderr"; then fail "Not refused: an <out> that exists"; fi
grep -qF "cannot be made: name a new folder" "$work/stderr" || fail "Refused without saying why: an <out> that exists"

run "v$version" || {
  cat "$work/stdout" "$work/stderr" >&2
  fail "Refused: the draft's list at the packages' version"
}
expected=("SHA256SUMS" "xrio-$version-py3-none-any.whl" "xrio-$version.tar.gz" "xrio-contract-$version.tgz" "xrio-dev-$version.tgz" "xrio-sdk-$version.tgz")
actual=$(find "$work/out/files" -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort)
[[ $actual == "$(printf '%s\n' "${expected[@]}" | LC_ALL=C sort)" ]] || fail "It wrote: $actual"
[[ $(cut -d' ' -f3 "$work/out/files/SHA256SUMS" | LC_ALL=C sort) == "$(printf '%s\n' "${expected[@]:1}" | LC_ALL=C sort)" ]] ||
  fail "SHA256SUMS names other files than the packages"
(cd "$work/out/files" && sha256sum --check --strict --quiet SHA256SUMS) || fail "A package is not of the SHA-256 SHA256SUMS gives"
for folder in apps/xrio packages/contract packages/sdk; do
  manifest=$root/$folder/package.json
  name=$(node -p 'require(process.argv[1]).name' "$manifest")
  flag=$(tar -xzOf "$work/out/files/$name-$version.tgz" package/package.json |
    node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).private')
  [[ $flag == "$(node -p 'require(process.argv[1]).private' "$manifest")" ]] ||
    fail "$name packed a different private flag than its source manifest"
  printf '%s: private=%s\n' "$name" "$flag"
done
pinned=$(tar -xzOf "$work/out/files/xrio-dev-$version.tgz" package/pinned-build.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
[[ $pinned == "$browser" ]] || fail "xrio-dev pins $pinned, not $browser"
[[ $(<"$work/out/notes.md") == "Pins Xrio Browser $browser, of the release browser-$browser."$'\n\n### Minor Changes\n\n- "The" first.' ]] ||
  fail "The draft's text is $(<"$work/out/notes.md")"
if [[ -f $work/checkout-changelog ]]; then
  cmp -s "$work/checkout-changelog" "$root/apps/xrio/CHANGELOG.md" || fail "It changed the checkout's changelog"
else
  [[ ! -e $root/apps/xrio/CHANGELOG.md ]] || fail "It created a changelog in the checkout"
fi

nightly_date=20261208
nightly_tag=browser-$browser-next.$nightly_date
nightly_npm=$next-next.$nightly_date
nightly_python=$next.dev$nightly_date
mkdir "$work/nightly"
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs"
  const [source, target, tag, version] = process.argv.slice(1)
  const document = JSON.parse(readFileSync(source + "/release-list.unsigned.json", "utf8"))
  const [build] = document.builds
  build.channel = "next"
  build.downloads["linux-x64"].sha256 = "e".repeat(64)
  const list = JSON.stringify(document).replaceAll("/download/browser-" + version + "/", "/download/" + tag + "/")
  writeFileSync(target + "/release-list.unsigned.json", list)
  writeFileSync(target + "/release.json", JSON.stringify({ tag_name: tag, draft: true, prerelease: true, assets: [] }))
' "$work/draft" "$work/nightly" "$nightly_tag" "$browser"

refused "does not match the package release channel and date" "a stable list for nightly packages" "v$nightly_npm"
# The real verifier runs in the packaging checkout with a key minted by
# this test, so exercising its CLI cannot use the release signing key.
checkout=$work/repository
git clone --quiet --shared --no-checkout -- "$root" "$checkout"
git -C "$checkout" checkout --quiet --detach "$(git -C "$root" rev-parse HEAD)"
mkdir "$work/nightly-published"
# shellcheck disable=SC2016 # The template is evaluated by Node.
node --input-type=module -e '
  import { createHash, generateKeyPairSync, sign } from "node:crypto"
  import { readFileSync, writeFileSync } from "node:fs"
  const [draft, published, verifier] = process.argv.slice(1)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")
  const key = createHash("sha256").update(raw).digest("hex").slice(0, 16)
  const list = readFileSync(draft + "/release-list.unsigned.json", "utf8")
  const signature = sign(null, Buffer.from(list), privateKey).toString("base64")
  const badSignature = sign(null, Buffer.from(list), generateKeyPairSync("ed25519").privateKey).toString("base64")
  writeFileSync(published + "/release-list.unsigned.json", list)
  writeFileSync(published + "/release-list.json", JSON.stringify({ list, signatures: [{ key, signature }] }))
  writeFileSync(published + "/invalid.json", JSON.stringify({ list, signatures: [{ key, signature: badSignature }] }))
  const [build] = JSON.parse(list).builds
  const assets = [...Object.values(build.downloads), build.locationDatabase].map(({ url, sha256, size }) => ({
    name: url.split("/").at(-1), digest: "sha256:" + sha256, size
  }))
  const release = JSON.parse(readFileSync(draft + "/release.json", "utf8"))
  writeFileSync(published + "/release.json", JSON.stringify({ ...release, draft: false, assets }))
  writeFileSync(verifier, `// SPDX-License-Identifier: AGPL-3.0-only
import { main } from "./PublishedListCheck.ts"
import { trustedKey } from "../src/ReleaseKeys.ts"
const key = trustedKey("${raw.toString("base64")}")
if (key._tag !== "Success") process.exit(2)
main([key.success])
`)
' "$work/nightly" "$work/nightly-published" "$checkout/packages/engine/scripts/check-published-list.ts"
git -C "$checkout" add packages/engine/scripts/check-published-list.ts
git -C "$checkout" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false \
  commit -qm "Trust the test signing key"
package_files=$checkout/infra/release/package-files.sh
mkdir "$work/nightly-invalid"
cp "$work/nightly-published/"{release.json,release-list.unsigned.json} "$work/nightly-invalid/"
cp "$work/nightly-published/invalid.json" "$work/nightly-invalid/release-list.json"
refused "its signature does not verify" "a published nightly list with a bad signature" "v$nightly_npm" "$work/nightly-invalid"
manifests=(":(glob)apps/*/package.json" ":(glob)packages/*/package.json" sdks/python/pyproject.toml sdks/python/uv.lock)
before=$(git -C "$root" diff HEAD -- "${manifests[@]}")
cp "$pin_file" "$work/stable-pin"
for nightly_pin in "$work/nightly" "$work/nightly-published"; do
  run "v$nightly_npm" "$nightly_pin" || {
    cat "$work/stdout" "$work/stderr" >&2
    fail "Refused: ${nightly_pin##*/}"
  }
  [[ -f $work/out/files/xrio-dev-$nightly_npm.tgz && -f $work/out/files/xrio-contract-$nightly_npm.tgz &&
    -f $work/out/files/xrio-sdk-$nightly_npm.tgz && -f $work/out/files/xrio-$nightly_python-py3-none-any.whl &&
    -f $work/out/files/xrio-$nightly_python.tar.gz ]] || fail "Nightly package filenames give the wrong versions"
  tar -xzOf "$work/out/files/xrio-dev-$nightly_npm.tgz" package/pinned-build.json |
    node -e '
      const pin = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
      if (pin.channel === "next" && pin.downloads["linux-x64"].sha256 === "e".repeat(64)) process.exit(0)
      process.exit(1)
    ' || fail "The command does not pin the nightly build"
done
[[ $(git -C "$root" diff HEAD -- "${manifests[@]}") == "$before" ]] ||
  fail "Nightly packaging changed the source checkout"
cmp -s "$pin_file" "$work/stable-pin" || fail "Nightly packaging changed the source checkout's pin"
[[ -z $(git -C "$checkout" status --porcelain) ]] || fail "Nightly packaging changed the tagged checkout"

# The image uses the same package version and pin, from the exported
# commit. The fixture stands in for downloaded browser and database bytes,
# not the context builder or the package build.
commit=$(git -C "$checkout" rev-parse HEAD)
git -C "$checkout" update-ref refs/remotes/origin/main "$commit"
printf 'browser\n' >"$work/browser.tar.xz"
printf 'database\n' | gzip >"$work/database.gz"
archive_sum=$(sha256sum <"$work/browser.tar.xz")
database_sum=$(sha256sum <"$work/database.gz")
bash "$checkout/infra/image/build.sh" context "$work/context" "$commit" \
  "$work/browser.tar.xz" "${archive_sum%% *}" "$work/database.gz" "${database_sum%% *}" \
  --release-list "$work/nightly/release-list.unsigned.json" --nightly-tag "v$nightly_npm"
grep -Fxq "XRIO_VERSION=$nightly_npm" "$work/context/build-args" || fail "The image uses the stable version"
grep -Fxq "XRIO_REVISION=$commit" "$work/context/build-args" || fail "The image uses another commit"
tar -xzOf "$work/context/xrio.tgz" package/pinned-build.json >"$work/image-pin.json"
tar -xzOf "$work/out/files/xrio-dev-$nightly_npm.tgz" package/pinned-build.json |
  cmp -s "$work/image-pin.json" - || fail "The image and package use different pins"
[[ -z $(git -C "$checkout" status --porcelain) ]] || fail "Image packaging changed the tagged checkout"

echo "package-files.sh: every case passed"
