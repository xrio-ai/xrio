#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Stages a release build of Xrio Browser where the CI runner finds it. Run on
# the build server:
#
#   stage-browser.sh <repo-dir> <out-dir> [<ci-dir>]
#
# <repo-dir> is the copy of this repository whose browser/ the build was made
# from. <out-dir> is the Chromium output directory, such as
# ~/chromium/src/out/xrio-release. <ci-dir> is ~/xrio/ci if not given; the
# runner mounts it read-only at /opt/xrio.
#
# The build must be of the checkout's xrio branch holding exactly the patches
# of <repo-dir>/browser/patches, with nothing uncommitted, and newer than the
# branch's last commit. It is staged in <ci-dir>/builds/<hash>, the hash of
# what it is made from (browser-inputs.sh), which CI looks for. Only the files
# Chromium's own Linux installer ships are copied
# (chrome/installer/linux/common/installer.py), with libffmpeg.so, which our
# build keeps apart. Our native owner and its test-only writer
# fixture are also copied when the repository includes their source. Binaries
# are stripped. A build goes
# under a new name, never over one a job may be using; the newest five stay.
set -euo pipefail

repo=$(cd "${1:?usage: stage-browser.sh <repo-dir> <out-dir> [<ci-dir>]}" && pwd)
# shellcheck source-path=SCRIPTDIR/../..
# shellcheck source=browser/tools/common.sh
source "$repo/browser/tools/common.sh"
out=$(cd "${2:?usage: stage-browser.sh <repo-dir> <out-dir> [<ci-dir>]}" && pwd)
ci=${3:-$HOME/xrio/ci}
here=$(cd "$(dirname "$0")" && pwd)

src=$(chromium_src "$out/../..")
version=$(pinned_version)
require_xrio_branch "$src" "$version"
require_clean "$src"

# The branch holds the repository's patches, no more and no fewer, compared
# by content (git patch-id), and the build has our C++ code as it is here.
branch_ids=$(git -C "$src" log --reverse --format=%H "refs/tags/$version..xrio" |
  while read -r commit; do git -C "$src" show "$commit" | git patch-id --stable | cut -d' ' -f1; done)
repo_ids=$(grep -v -e '^#' -e '^$' "$browser_dir/patches/series" |
  while read -r patch; do git patch-id --stable <"$browser_dir/patches/$patch" | cut -d' ' -f1; done)
[[ $branch_ids == "$repo_ids" ]] ||
  die "the xrio branch of $src does not hold exactly the patches of $browser_dir/patches"
if [[ -d $browser_dir/xrio ]]; then
  diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null || die "$src/xrio differs from $browser_dir/xrio: build again"
fi
[[ -x $out/chrome ]] || die "$out has no chrome"
(($(stat -c %Y "$out/chrome") >= $(git -C "$src" log -1 --format=%ct refs/heads/xrio))) ||
  die "$out/chrome is older than the last commit of the xrio branch: build again"

inputs=$(bash "$here/browser-inputs.sh" "$repo")
if [[ -f $browser_dir/xrio/process/browser_owner.cc ]]; then
  for file in xrio_browser_owner xrio_browser_owner_fixture; do
    [[ -x $out/$file ]] || die "$out has no executable $file: build both owner targets"
  done
  record=$out/XRIO_BROWSER_OWNER_BUILD.txt
  [[ -f $record && $(<"$record") == "$(browser_owner_build_record "$src" "$out" release)" ]] ||
    die "the standalone owner build record is missing or stale: build both owner targets with build.sh"
fi
if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
  [[ -x $out/xrio_persona_validator_fixture ]] || die "$out has no executable xrio_persona_validator_fixture: build the native Persona target"
  record=$out/XRIO_PERSONA_VALIDATOR_BUILD.txt
  [[ -f $record && $(<"$record") == "$(persona_validator_build_record "$src" "$out" release)" ]] ||
    die "the native Persona build record is missing or stale: build its explicit target with build.sh"
fi
if [[ -f $browser_dir/xrio/browser/session_storage_directory.cc ]]; then
  [[ -x $out/xrio_session_storage_directory_fixture ]] || die "$out has no executable xrio_session_storage_directory_fixture: build the native Session directory target"
  record=$out/XRIO_SESSION_STORAGE_DIRECTORY_BUILD.txt
  [[ -f $record && $(<"$record") == "$(session_storage_directory_build_record "$src" "$out" release)" ]] ||
    die "the native Session directory build record is missing or stale: build its explicit target with build.sh"
fi
builds=$ci/builds
mkdir -p "$builds"
chmod 755 "$ci" "$builds"
if [[ -d $builds/$inputs ]]; then
  cat "$builds/$inputs/STAGED.txt"
  echo "A build of these inputs is staged already."
  exit 0
fi

next=$(mktemp -d "$builds/.staging.XXXXXX")
trap 'rm -rf "$next"' EXIT

# Copies one file or directory of the build, stripping binaries; a missing
# one stops the staging.
copy() {
  local file=$1
  [[ -e $out/$file ]] || die "$out has no $file"
  mkdir -p "$(dirname "$next/$file")"
  if [[ -d $out/$file ]]; then
    cp -R "$out/$file" "$next/$file"
  elif [[ $file == chrome || $file == chrome_crashpad_handler || $file == xrio_browser_owner || $file == xrio_browser_owner_fixture || $file == xrio_persona_validator_fixture || $file == xrio_session_storage_directory_fixture || $file == *.so || $file == *.so.* ]]; then
    strip --strip-unneeded -o "$next/$file" "$out/$file"
  else
    cp "$out/$file" "$next/$file"
  fi
}

# As the installer has them: what it requires, its alternatives, and what it
# ships when the build has it. chrome_management_service is required by the
# installer, which builds it for itself, not by the browser.
for file in chrome chrome_crashpad_handler resources.pak icudtl.dat; do copy "$file"; done
# The record was checked before even the cached-build path. It identifies
# both completed standalone targets and their original, unstripped checksums.
if [[ -f $browser_dir/xrio/process/browser_owner.cc ]]; then
  copy xrio_browser_owner
  copy xrio_browser_owner_fixture
  copy XRIO_BROWSER_OWNER_BUILD.txt
fi
if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
  copy xrio_persona_validator_fixture
  copy XRIO_PERSONA_VALIDATOR_BUILD.txt
fi
if [[ -f $browser_dir/xrio/browser/session_storage_directory.cc ]]; then
  copy xrio_session_storage_directory_fixture
  copy XRIO_SESSION_STORAGE_DIRECTORY_BUILD.txt
fi
if [[ -e $out/chrome_100_percent.pak ]]; then
  copy chrome_100_percent.pak
  copy chrome_200_percent.pak
else
  copy theme_resources_100_percent.pak
  copy ui_resources_100_percent.pak
fi
if [[ -e $out/v8_context_snapshot.bin ]]; then copy v8_context_snapshot.bin; else copy snapshot_blob.bin; fi
if [[ -e $out/PrivacySandboxAttestationsPreloaded/manifest.json ]]; then
  copy PrivacySandboxAttestationsPreloaded/manifest.json
  copy PrivacySandboxAttestationsPreloaded/privacy-sandbox-attestations.dat
fi
if [[ -e $out/MEIPreload/manifest.json ]]; then
  copy MEIPreload/manifest.json
  copy MEIPreload/preloaded_data.pb
fi
optional=(
  chrome_management_service default_apps lib/libc++.so libEGL.so libGLESv2.so libLiteRtWebGpuAccelerator.so
  liboptimization_guide_internal.so libqt5_shim.so libqt6_shim.so libvk_swiftshader.so libvulkan.so.1
  vk_swiftshader_icd.json libffmpeg.so
)
for file in "${optional[@]}"; do
  if [[ -e $out/$file ]]; then copy "$file"; fi
done
compgen -G "$out/locales/*.pak" >/dev/null || die "$out has no locales"
mkdir -p "$next/locales"
cp "$out"/locales/*.pak "$next/locales/"

{
  "$next/chrome" --version
  echo "inputs $inputs"
  echo "xrio branch at $(git -C "$src" rev-parse refs/heads/xrio), built $(date -u -d "@$(stat -c %Y "$out/chrome")" +%FT%TZ)"
  echo "staged $(date -u +%FT%TZ) from $out"
} >"$next/STAGED.txt"
chmod -R a+rX "$next"

# Under its own name at once: a job that looks for these inputs finds all of
# the build or none of it.
mv -T "$next" "$builds/$inputs"
trap - EXIT
# The oldest builds go, beyond the newest five.
find "$builds" -mindepth 1 -maxdepth 1 -type d -not -name '.*' -printf '%T@ %p\n' | sort -rn | tail -n +6 |
  cut -d' ' -f2- | while read -r old; do rm -rf "$old"; done
cat "$builds/$inputs/STAGED.txt"
