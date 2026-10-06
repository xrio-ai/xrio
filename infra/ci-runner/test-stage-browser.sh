#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises real Git, hashing and cached staging with external ELF fixtures.
# This tests provenance rejection, not binary stripping or browser operation.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/repo" "$work/chromium/src/chrome"
cp -R "$repo/browser" "$work/repo/browser"
fixture_src=$work/chromium/src
fixture_out=$fixture_src/out/xrio-release
touch "$work/chromium/.gclient"
version=$(cat "$repo/browser/chromium_version.txt")
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' "$major" "$minor" "$build" "$patch" >"$fixture_src/chrome/VERSION"
git -C "$fixture_src" init -q --initial-branch=xrio
git -C "$fixture_src" add chrome/VERSION
commit() {
  GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z \
    git -C "$fixture_src" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m "$1"
}
commit "Fixture base"
git -C "$fixture_src" tag "$version"
printf 'External staging fixture\n' >"$fixture_src/fixture.txt"
git -C "$fixture_src" add fixture.txt
commit "Fixture patch"
git -C "$fixture_src" format-patch --stdout -1 >"$work/repo/browser/patches/fixture.patch"
printf 'fixture.patch\n' >"$work/repo/browser/patches/series"
cp -R "$work/repo/browser/xrio" "$fixture_src/xrio"
mkdir -p "$fixture_out/locales"
for file in chrome chrome_crashpad_handler xrio_persona_validator_fixture; do
  cp /bin/true "$fixture_out/$file"
done
for file in resources.pak icudtl.dat chrome_100_percent.pak chrome_200_percent.pak snapshot_blob.bin locales/en-US.pak; do
  printf 'External asset fixture\n' >"$fixture_out/$file"
done
stage() { bash "$here/stage-browser.sh" "$work/repo" "$fixture_out" "$work/ci"; }
persona_record() (
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  persona_validator_build_record "$fixture_src" "$fixture_out" "$1"
)
reject() {
  if stage >"$work/rejection.log" 2>&1; then
    echo "Unexpected staging success: $1" >&2
    exit 1
  fi
  grep -qF "$2" "$work/rejection.log" || { cat "$work/rejection.log" >&2; exit 1; }
}
reject "missing native Persona provenance" "native Persona build record is missing or stale"
# A completed external build supplies this boundary record. Actual GN builds
# separately verify build.sh writes it only after the target completes.
persona_record release >"$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
cp "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$work/persona-release-record.txt"
inputs=$(bash "$here/browser-inputs.sh" "$work/repo")
mkdir -p "$work/ci/builds/$inputs"
printf 'External cached-build fixture\n' >"$work/ci/builds/$inputs/STAGED.txt"
stage >"$work/cached.log"
grep -qF "staged already" "$work/cached.log"
rm "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
reject "missing native provenance before cached return" "native Persona build record is missing or stale"
cp "$work/persona-release-record.txt" "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
cp /bin/false "$fixture_out/xrio_persona_validator_fixture"
reject "changed native Persona binary before cached return" "native Persona build record is missing or stale"
cp /bin/true "$fixture_out/xrio_persona_validator_fixture"
cp "$work/repo/browser/xrio/common/persona.cc" "$work/original-persona.cc"
printf '\n// Changed native Persona input.\n' >>"$work/repo/browser/xrio/common/persona.cc"
cp "$work/repo/browser/xrio/common/persona.cc" "$fixture_src/xrio/common/persona.cc"
reject "changed native Persona source" "native Persona build record is missing or stale"
cp "$work/original-persona.cc" "$work/repo/browser/xrio/common/persona.cc"
cp "$work/original-persona.cc" "$fixture_src/xrio/common/persona.cc"
persona_record dcheck >"$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
reject "DCHECK native record for release" "native Persona build record is missing or stale"
cp "$work/persona-release-record.txt" "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
rm "$fixture_out/xrio_persona_validator_fixture"
reject "missing native binary before cached return" "no executable xrio_persona_validator_fixture"
cp /bin/true "$fixture_out/xrio_persona_validator_fixture"
# External copy/compiler fixtures deterministically change repository source
# after copying. They exercise build-record timing, not GN or C++ correctness.
mkdir "$work/tools"
cat >"$work/tools/rsync" <<'PY'
#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
import os
from pathlib import Path
import shutil
import sys
shutil.copytree(sys.argv[-2], sys.argv[-1], dirs_exist_ok=True)
with Path(os.environ['XRIO_FIXTURE_SOURCE']).open('a') as source:
    source.write('\n// Concurrent source-only fixture change.\n')
PY
for tool in gn autoninja; do
  printf '#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\nexit 0\n' >"$work/tools/$tool"
done
chmod +x "$work/tools/rsync" "$work/tools/gn" "$work/tools/autoninja"
(
  # shellcheck source-path=SCRIPTDIR/../..
  # shellcheck source=browser/tools/common.sh
  source "$work/repo/browser/tools/common.sh"
  directory_checksums "$fixture_src/xrio" >"$(xrio_copy_record "$fixture_src")"
)
rm "$fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt"
if XRIO_FIXTURE_SOURCE="$work/repo/browser/xrio/common/persona.cc" PATH="$work/tools:$PATH" \
  bash "$work/repo/browser/tools/build.sh" "$fixture_src" release \
    xrio/common:xrio_persona_validator_fixture >"$work/native-build-race.log" 2>&1; then
  echo "A concurrent source-only change acquired a completed native Persona record" >&2
  exit 1
fi
grep -qF "browser inputs changed during the build" "$work/native-build-race.log"
[[ ! -e $fixture_out/XRIO_PERSONA_VALIDATOR_BUILD.txt ]]
echo "Provenance controls passed: cached staging, six stale/missing rejections and one concurrent source rejection"
