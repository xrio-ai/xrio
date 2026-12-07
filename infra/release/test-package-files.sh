#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks package-files.sh on this checkout, at the version its packages are
# at, with a changelog of its own written for the test and a draft's list
# of a build this release runs: it writes the five packages, each at that
# version, and SHA256SUMS naming them, xrio-dev pinning the list's first
# build, and the draft's text, the browser release pinned and then the
# changelog's section for the version alone, from its heading to the next.
# It refuses, saying why and before it builds anything: a tag that is not
# v<version>; a version the
# changelog has no section for; one the manifests do not give; a published
# browser release whose list is not signed by a key the Engine trusts; and
# an <out> that exists.
set -euo pipefail
shopt -s inherit_errexit
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
changelog=$root/apps/xrio/CHANGELOG.md
work=$(mktemp -d)

fail() {
  echo "$*" >&2
  exit 1
}
# The check of the packed xrio-dev reads the repository's paths from Git's
# list of its files, as test-check-command.sh says; outside CI, a copy
# without Git's data skips this test, saying so.
top=$(git -C "$root" rev-parse --show-toplevel 2>/dev/null) || top=""
if [[ $top != "$(cd "$root" && pwd -P)" && ${GITHUB_ACTIONS:-} != true ]]; then
  rm -rf "$work"
  echo "skipped: $root is no Git checkout, whose list of files the check of the packed xrio-dev reads; CI runs this test in one"
  exit 0
fi
[[ ! -e $changelog ]] || fail "$changelog exists: this test writes its own, and runs where there is none"
# The changelog written here, and the pin the build leaves in the package's folder.
trap 'rm -rf "$work"; rm -f "$changelog" "$root/apps/xrio/pinned-build.json"' EXIT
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

run() { # <tag> [<pin>]
  rm -rf "$work/out"
  bash "$here/package-files.sh" o/r "$1" "${2:-$work/draft}" "$work/out" >"$work/stdout" 2>"$work/stderr"
}
refused() { # <what the refusal says> <the case> <run's arguments>...
  if run "${@:3}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  [[ ! -e $root/apps/xrio/pinned-build.json ]] || fail "It built xrio-dev before refusing: $2"
}

refused "the tag v$version-rc.1 is not v<version>" "a prerelease's tag" "v$version-rc.1"
refused "has no section for 9.9.9" "a version the changelog lacks" v9.9.9
refused "apps/xrio/package.json gives $version, not $next" "a version the manifests do not give" "v$next"
refused "the list of browser-$browser is refused" "a published release's list signed by nothing" "v$version" "$work/published"
rm -rf "$work/out" && mkdir "$work/out"
if bash "$here/package-files.sh" o/r "v$version" "$work/draft" "$work/out" 2>"$work/stderr"; then fail "Not refused: an <out> that exists"; fi
grep -qF "cannot be made: name a new folder" "$work/stderr" || fail "Refused without saying why: an <out> that exists"

run "v$version" || {
  cat "$work/stdout" "$work/stderr" >&2
  fail "Refused: the draft's list at the packages' version"
}
expected=("SHA256SUMS" "xrio-$version-py3-none-any.whl" "xrio-$version.tar.gz" "xrio-contract-$version.tgz" "xrio-dev-$version.tgz" "xrio-sdk-$version.tgz")
[[ $(cd "$work/out/files" && LC_ALL=C ls) == "$(printf '%s\n' "${expected[@]}" | LC_ALL=C sort)" ]] ||
  fail "It wrote $(cd "$work/out/files" && ls | tr '\n' ' ')"
[[ $(cut -d' ' -f3 "$work/out/files/SHA256SUMS" | LC_ALL=C sort) == "$(printf '%s\n' "${expected[@]:1}" | LC_ALL=C sort)" ]] ||
  fail "SHA256SUMS names other files than the packages"
(cd "$work/out/files" && sha256sum --check --strict --quiet SHA256SUMS) || fail "A package is not of the SHA-256 SHA256SUMS gives"
pinned=$(tar -xzOf "$work/out/files/xrio-dev-$version.tgz" package/pinned-build.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
[[ $pinned == "$browser" ]] || fail "xrio-dev pins $pinned, not $browser"
[[ $(<"$work/out/notes.md") == "Pins Xrio Browser $browser, of the release browser-$browser."$'\n\n### Minor Changes\n\n- "The" first.' ]] ||
  fail "The draft's text is $(<"$work/out/notes.md")"
echo "package-files.sh: every case passed"
