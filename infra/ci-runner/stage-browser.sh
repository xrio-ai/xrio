#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Stages a build of Xrio Browser where the CI runner finds it. Run on the
# build server:
#
#   stage-browser.sh [--variant <variant>] <repo-dir> <out-dir> [<ci-dir>]
#
# <variant> is release, the default, or dcheck: the browser/args file the
# build was made with. <repo-dir> is the copy of this repository whose browser/
# the build was made from. <out-dir> is the Chromium output directory, such as
# ~/chromium/src/out/xrio-release. <ci-dir> is ~/xrio/ci if not given; the
# runner mounts it read-only at /opt/xrio.
#
# The build must be of the checkout's xrio branch holding exactly the patches
# of <repo-dir>/browser/patches, and of each patched dependency's xrio branch
# holding exactly those of <repo-dir>/browser/patches/<path>, with every other
# dependency's HEAD at the revision the release pins. Nothing may be
# uncommitted in src or in any repository below it, whether a gitlink leads
# to it or not. The build must be newer than src's last commit, with
# chrome's build record naming each patched dependency's revision, the native
# Persona fixture's record for the variant, and the native test binaries'
# record when browser/unit_tests.txt lists any. Every path in
# browser/followed_upstream.txt must hold its recorded id in the release
# (tools/check-followed-upstream.sh). Every line of
# browser/unit_tests.txt, a test binary and its GoogleTest filter, runs
# against the unstripped output directory, and a failure, or a filter with no
# passing test, refuses the build. Runtime skips are counted separately. It is
# staged in <ci-dir>/builds/<hash>, the hash of what the variant is made from
# (browser-inputs.sh), which CI looks for, with the variant and the native
# tests' results in its STAGED.txt. Only the files Chromium's own Linux
# installer ships are copied (chrome/installer/linux/common/installer.py),
# with libffmpeg.so, which our build keeps apart, the fonts Sessions present,
# checked against browser/fonts/sources.txt and linked from one shared copy,
# and the test-only native Persona fixture when the repository includes its
# source. Binaries are stripped. A build goes under a new name, never over one
# a job may be using. The newest hundred of each variant stay, about 100 GB in
# all: more than twice the most staged so far while one browser pull request
# was open, with up to four browser branches staging. Main's release build,
# which record-main-inputs.sh names, stays however old it is. After retention,
# shared font files that no stage links are removed, with linking and removal
# both holding <ci-dir>/fonts.lock.
set -euo pipefail

readonly usage="usage: stage-browser.sh [--variant <variant>] <repo-dir> <out-dir> [<ci-dir>]"
variant=release
if [[ ${1:-} == --variant ]]; then
  variant=${2:?$usage}
  shift 2
fi
repo=$(cd "${1:?$usage}" && pwd)
# shellcheck source-path=SCRIPTDIR/../..
# shellcheck source=browser/tools/common.sh
source "$repo/browser/tools/common.sh"
case $variant in
  release | dcheck) ;;
  *) die "CI stages release and dcheck builds, not '$variant'" ;;
esac
out=$(cd "${2:?$usage}" && pwd)
ci=${3:-$HOME/xrio/ci}
here=$(cd "$(dirname "$0")" && pwd)

src=$(chromium_src "$out/../..")
version=$(pinned_version)
inputs=$(bash "$here/browser-inputs.sh" "$repo" "$variant")
dependencies=$(patched_dependencies)

# The native test list's entries, a binary and its GoogleTest filter each,
# without comments and blank lines. A last line without its newline counts
# too, and a line that is not a binary and one filter stops the staging.
native_tests() {
  local list=$browser_dir/unit_tests.txt binary filter extra
  [[ -f $list ]] || return 0
  while read -r binary filter extra || [[ -n ${binary:-} ]]; do
    [[ -z $binary || $binary == \#* ]] && continue
    [[ -n $filter && -z ${extra:-} ]] || die "browser/unit_tests.txt: '$binary $filter ${extra:-}' is not a binary and one filter"
    echo "$binary $filter"
  done <"$list"
}
entries=$(native_tests)

# The fonts Sessions present (browser/fonts/sources.txt), each installed with
# its listed checksum, and nothing else: a build whose fonts are missing or
# changed is not staged.
check_fonts() {
  local name sha256 _ count=0
  [[ -d $out/xrio_fonts ]] || die "$out has no xrio_fonts: build chrome with build.sh, which installs them"
  # A last line without its newline counts, as fetch-fonts.sh counts it.
  while read -r name sha256 _ || [[ -n ${name:-} ]]; do
    [[ -z $name || $name == \#* ]] && continue
    [[ -f $out/xrio_fonts/$name && $(sha256sum <"$out/xrio_fonts/$name" | cut -d' ' -f1) == "$sha256" ]] ||
      die "$out/xrio_fonts/$name is missing or differs from browser/fonts/sources.txt: build again"
    count=$((count + 1))
  done <"$browser_dir/fonts/sources.txt"
  # A Linux font set's files sit in directories of their own, which hold
  # nothing but those files.
  [[ $(find "$out/xrio_fonts" -mindepth 1 ! -type d | wc -l) == "$count" &&
    -z $(find "$out/xrio_fonts" -mindepth 1 -type d -empty) ]] ||
    die "$out/xrio_fonts holds files browser/fonts/sources.txt does not list: build again"
}

# What a staged build holds, relative to the output directory, as Chromium's
# installer has it: what it requires, its alternatives, and what it ships when
# the build has it, with libffmpeg.so, and the native Persona fixture and its
# record when the repository has its source. chrome_management_service is
# required by the installer, which builds it for itself, not by the browser.
artifacts() {
  local file
  printf '%s\n' chrome chrome_crashpad_handler resources.pak icudtl.dat
  if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
    printf '%s\n' xrio_persona_validator_fixture XRIO_PERSONA_VALIDATOR_BUILD.txt
  fi
  if [[ -e $out/chrome_100_percent.pak ]]; then
    printf '%s\n' chrome_100_percent.pak chrome_200_percent.pak
  else
    printf '%s\n' theme_resources_100_percent.pak ui_resources_100_percent.pak
  fi
  if [[ -e $out/v8_context_snapshot.bin ]]; then echo v8_context_snapshot.bin; else echo snapshot_blob.bin; fi
  if [[ -e $out/PrivacySandboxAttestationsPreloaded/manifest.json ]]; then
    printf '%s\n' PrivacySandboxAttestationsPreloaded/manifest.json PrivacySandboxAttestationsPreloaded/privacy-sandbox-attestations.dat
  fi
  if [[ -e $out/MEIPreload/manifest.json ]]; then
    printf '%s\n' MEIPreload/manifest.json MEIPreload/preloaded_data.pb
  fi
  for file in chrome_management_service default_apps lib/libc++.so libEGL.so libGLESv2.so \
    libLiteRtWebGpuAccelerator.so liboptimization_guide_internal.so libqt5_shim.so libqt6_shim.so \
    libvk_swiftshader.so libvulkan.so.1 vk_swiftshader_icd.json libffmpeg.so; do
    if [[ -e $out/$file ]]; then echo "$file"; fi
  done
  for file in "$out"/locales/*.pak; do
    if [[ -e $file ]]; then echo "locales/${file##*/}"; fi
  done
  if [[ -f $browser_dir/fonts/sources.txt ]]; then echo xrio_fonts; fi
}

# What staging checks, taken before its first check and again once the build
# is copied: the inputs, the Chromium revision, and every artifact, build
# record and listed test binary, each by its checksum. A build that finishes
# meanwhile, or new inputs, would otherwise be staged under the hash checked
# with the earlier tests' results.
fingerprint() {
  local file current_inputs path dependency
  current_inputs=$(bash "$here/browser-inputs.sh" "$repo" "$variant") || return
  echo "inputs $current_inputs"
  echo "source $(git -C "$src" rev-parse HEAD) xrio $(git -C "$src" rev-parse --verify --quiet refs/heads/xrio || true)"
  while IFS= read -r path; do
    [[ -n $path ]] || continue
    dependency=$(dependency_dir "$src" "$path") || return
    echo "dependency $path $(git -C "$dependency" rev-parse HEAD) xrio $(git -C "$dependency" rev-parse --verify --quiet refs/heads/xrio || true)"
  done <<<"$dependencies"
  {
    artifacts
    echo XRIO_NATIVE_TESTS_BUILD.txt
    while read -r file _; do
      if [[ -n $file ]]; then echo "$file"; fi
    done <<<"$entries"
  } | sort -u | while read -r file; do
    if [[ -d $out/$file ]]; then
      (cd "$out" && find "$file" -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum)
    elif [[ -f $out/$file ]]; then
      echo "$file $(sha256sum <"$out/$file" | cut -d' ' -f1)"
    else
      echo "$file absent"
    fi
  done
}
verified=$(fingerprint)
# The hash the build is staged under is the one the fingerprint holds.
[[ $(head -n 1 <<<"$verified") == "inputs $inputs" ]] || die "the browser inputs changed as staging started: stage it again"
# Checked after the fingerprint, which holds the fonts, so that a font changed
# after this check is caught when the fingerprint is taken again.
if [[ -f $browser_dir/fonts/sources.txt ]]; then check_fonts; fi

require_no_import_in_progress "$src"
require_patched_checkout "$src" "$version"
# What our code copies from upstream changes only with a new Chromium version,
# which this makes someone read before the version reaches CI.
bash "$browser_dir/tools/check-followed-upstream.sh" "$src"

# Each repository's branch holds its series' patches, no more and no fewer,
# compared by content (git patch-id): src's from the release tag, each patched
# dependency's from the revision the release pins it at. The build has our
# C++ code as it is here, and is newer than src's last commit; a patched
# dependency's revision is checked through chrome's build record below.
repositories=(.)
while IFS= read -r path; do
  if [[ -n $path ]]; then repositories+=("$path"); fi
done <<<"$dependencies"
for repository in "${repositories[@]}"; do
  directory=$(repository_dir "$src" "$repository")
  base=$(repository_base "$src" "$version" "$repository")
  patches=$(repository_patches "$repository")
  branch_ids=$(git -C "$directory" log --reverse --format=%H "$base..xrio" |
    while read -r commit; do git -C "$directory" show "$commit" | git patch-id --stable | cut -d' ' -f1; done)
  repo_ids=$(grep -v -e '^#' -e '^$' "$patches/series" |
    while read -r patch; do git patch-id --stable <"$patches/$patch" | cut -d' ' -f1; done)
  [[ $branch_ids == "$repo_ids" ]] ||
    die "the xrio branch of $directory does not hold exactly the patches of $patches"
done
diff -r -q "$browser_dir/xrio" "$src/xrio" >/dev/null || die "$src/xrio differs from $browser_dir/xrio: build again"
[[ -x $out/chrome ]] || die "$out has no chrome"
(($(stat -c %Y "$out/chrome") >= $(git -C "$src" log -1 --format=%ct refs/heads/xrio))) ||
  die "$out/chrome is older than the last commit of the xrio branch: build again"
# A patched dependency builds into a library chrome loads, such as
# libvk_swiftshader.so, so its later commits need not make chrome newer.
# build.sh's record of a build of chrome, which builds those libraries too,
# names each dependency's revision instead: it must name the ones checked out.
if [[ -n $dependencies ]]; then
  [[ -f $out/XRIO_CHROME_BUILD.txt && $(<"$out/XRIO_CHROME_BUILD.txt") == "$(chrome_build_record "$src" "$out" "$variant")" ]] ||
    die "$out/XRIO_CHROME_BUILD.txt is missing or names other inputs or revisions than the checkout's: build chrome with build.sh"
fi


# The record that ties the listed test binaries to the browser inputs, as the
# Persona record ties its fixture: build.sh writes it once it has built them
# with the inputs unchanged. It names the inputs, the variant, the Chromium
# revision and each listed binary's SHA-256, so a binary left from an earlier
# build does not match.
native_tests_build_record() {
  local revisions
  revisions=$(source_revisions "$src") || return
  echo "inputs $inputs"
  echo "variant $variant"
  echo "$revisions"
  while read -r binary _; do
    if [[ -n $binary ]]; then echo "$binary"; fi
  done <<<"$entries" | sort -u | while read -r binary; do
    [[ -x $out/$binary ]] || die "$out has no executable $binary, which browser/unit_tests.txt lists: build it"
    echo "$binary $(sha256sum <"$out/$binary" | cut -d' ' -f1)"
  done
}
if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
  [[ -x $out/xrio_persona_validator_fixture ]] || die "$out has no executable xrio_persona_validator_fixture: build the native Persona target"
  record=$out/XRIO_PERSONA_VALIDATOR_BUILD.txt
  [[ -f $record && $(<"$record") == "$(persona_validator_build_record "$src" "$out" "$variant")" ]] ||
    die "the native Persona build record is missing or stale: build its explicit target with build.sh"
fi
if [[ -n $entries ]]; then
  native_record=$out/XRIO_NATIVE_TESTS_BUILD.txt
  expected=$(native_tests_build_record)
  [[ -f $native_record && $(<"$native_record") == "$expected" ]] ||
    die "the native test build record is missing or stale: build the listed test binaries with build.sh"
fi
# Absolute, since the native tests run from the output directory.
mkdir -p "$ci/builds"
ci=$(cd "$ci" && pwd)
builds=$ci/builds
readonly fonts_lock=$ci/fonts.lock
chmod 755 "$ci" "$builds"

if [[ -d $builds/$inputs ]]; then
  cat "$builds/$inputs/STAGED.txt"
  if [[ -n $entries ]]; then
    grep -qxF 'native tests: runtime skips counted' "$builds/$inputs/STAGED.txt" ||
      die "the build staged for these inputs has no runtime-skip check: remove $builds/$inputs when no job uses it, and stage again"
  fi
  # A stage of these inputs counts only with a passing result for every entry
  # of the current list, checked for runtime skips: older stages may have
  # counted a skipped case as passed.
  while read -r binary filter; do
    [[ -n $binary ]] || continue
    found=false
    while IFS= read -r line; do
      if [[ $line == "native tests $binary $filter: "*" passed, "*" skipped in "*" seconds" ]]; then found=true; fi
    done <"$builds/$inputs/STAGED.txt"
    $found || die "the build staged for these inputs has no passing result for $binary $filter, which browser/unit_tests.txt lists: remove $builds/$inputs when no job uses it, and stage again"
  done <<<"$entries"
  echo "A build of these inputs is staged already."
  exit 0
fi


next=$(mktemp -d "$builds/.staging.XXXXXX")
trap 'rm -rf "$next"' EXIT

# Runs each entry of the native test list against the unstripped output
# directory, as the list's owner measured it, and records each entry's passing
# and skipped counts and time. A failure, or an entry with no passing test,
# stops the staging.
tests=$next/.native-tests.txt
: >"$tests"
summary=$next/.summary.json
while read -r binary filter; do
  [[ -n $binary ]] || continue
  [[ -x $out/$binary ]] || die "$out has no executable $binary, which browser/unit_tests.txt lists: build it"
  # Each run writes its own summary, never read from an earlier run.
  rm -f "$summary"
  started=$(date +%s)
  if ! (cd "$out" && timeout 30m bash "$browser_dir/tools/run-native-tests.sh" "./$binary" "$filter" "$summary") \
    >"$next/.native-test.log" 2>&1; then
    tail -n 40 "$next/.native-test.log" >&2
    die "$binary did not pass for the filter $filter: the build is not staged"
  fi
  counts=$(python3 -B - "$summary" "$next/.native-test.log" "$browser_dir/tools" <<'PY'
import json
import sys

sys.path.insert(0, sys.argv[3])
from native_test_results import native_test_statuses

# The test launcher's summary: each test's runs, in its one iteration.
with open(sys.argv[1]) as summary:
    iteration = json.load(summary)["per_iteration_data"][0]
with open(sys.argv[2], errors="replace") as log:
    statuses = native_test_statuses(iteration, log.read())
failed = sorted(f"{name} ({status})" for name, status in statuses.items() if status not in ("SUCCESS", "SKIPPED"))
if failed:
    sys.exit("tests that did not pass: " + ", ".join(failed))
print(list(statuses.values()).count("SUCCESS"), list(statuses.values()).count("SKIPPED"))
PY
  ) || die "$binary did not pass every test of $filter: the build is not staged"
  read -r passed skipped <<<"$counts"
  ((passed + skipped > 0)) || die "$binary ran no test for the filter $filter: the build is not staged"
  ((passed > 0)) || die "$binary ran no passing test for the filter $filter: the build is not staged"
  echo "native tests $binary $filter: $passed passed, $skipped skipped in $(($(date +%s) - started)) seconds" >>"$tests"
done <<<"$entries"

# The fonts take a few hundred MB and change rarely, so each staged build
# links one copy of each, kept in <ci-dir>/fonts under its checksum, instead
# of holding its own. The copies are read-only, as a write through one
# build's link would change every build's font. A Linux font set's files keep
# their paths below xrio_fonts.
link_fonts() (
  local font sha256 part name
  # A copy this staging writes or reuses has one link until this staging
  # links it; pruning must not remove it in that interval.
  flock -x 9
  mkdir -p "$ci/fonts" "$next/xrio_fonts"
  while IFS= read -r -d '' font; do
    name=${font#"$out/xrio_fonts/"}
    sha256=$(sha256sum <"$font" | cut -d' ' -f1)
    if [[ ! -f $ci/fonts/$sha256 ]]; then
      # An interrupted copy must not leave partial bytes under the checksum.
      # Keep a complete copy an older staging without the lock put there.
      part=$(mktemp "$ci/fonts/$sha256.XXXXXX")
      if ! cp "$font" "$part" || ! chmod a=r "$part"; then
        rm -f "$part"
        die "could not copy $font to $ci/fonts"
      fi
      ln "$part" "$ci/fonts/$sha256" 2>/dev/null || [[ -f $ci/fonts/$sha256 ]] ||
        { rm -f "$part"; die "could not write $ci/fonts/$sha256"; }
      rm -f "$part"
    fi
    # The shared copy may be another staging's, or older than the checks on
    # the build: link it only if it is the font it is named after.
    [[ $(sha256sum <"$ci/fonts/$sha256" | cut -d' ' -f1) == "$sha256" ]] ||
      die "$ci/fonts/$sha256 is not the font it is named after; remove it and stage again"
    mkdir -p "$(dirname "$next/xrio_fonts/$name")"
    ln "$ci/fonts/$sha256" "$next/xrio_fonts/$name"
  done < <(find "$out/xrio_fonts" -mindepth 1 -type f -print0)
) 9>"$fonts_lock"

# Copies one file or directory of the build, stripping binaries; a missing
# one stops the staging.
copy() {
  local file=$1
  [[ -e $out/$file ]] || die "$out has no $file"
  mkdir -p "$(dirname "$next/$file")"
  if [[ $file == xrio_fonts ]]; then
    link_fonts
  elif [[ -d $out/$file ]]; then
    cp -R "$out/$file" "$next/$file"
  elif [[ $file == chrome || $file == chrome_crashpad_handler || $file == xrio_persona_validator_fixture || $file == *.so || $file == *.so.* ]]; then
    strip --strip-unneeded -o "$next/$file" "$out/$file"
  else
    cp "$out/$file" "$next/$file"
  fi
}

compgen -G "$out/locales/*.pak" >/dev/null || die "$out has no locales"
while read -r file; do copy "$file"; done < <(artifacts)

{
  "$next/chrome" --version
  echo "variant $variant"
  echo "inputs $inputs"
  echo "xrio branch at $(git -C "$src" rev-parse refs/heads/xrio), built $(date -u -d "@$(stat -c %Y "$out/chrome")" +%FT%TZ)"
  while IFS= read -r path; do
    if [[ -n $path ]]; then echo "xrio branch of $path at $(git -C "$src/$path" rev-parse refs/heads/xrio)"; fi
  done <<<"$dependencies"
  echo "staged $(date -u +%FT%TZ) from $out"
  if [[ -s $tests ]]; then
    echo "native tests: runtime skips counted"
    cat "$tests"
  else
    echo "native tests: none listed"
  fi
} >"$next/STAGED.txt"
rm -f "$tests" "$next/.summary.json" "$next/.native-test.log"
[[ $(fingerprint) == "$verified" ]] || die "the build or its inputs changed while it was staged: stage it again"
chmod -R a+rX "$next"

# Under its own name at once: a job that looks for these inputs finds all of
# the build or none of it.
mv -T "$next" "$builds/$inputs"
trap - EXIT
# The oldest builds of this variant go, beyond the newest hundred, but never
# main's release build. A build staged before variants were recorded is a
# release build.
main_inputs=
if [[ -f $ci/main-inputs.txt ]]; then main_inputs=$(<"$ci/main-inputs.txt"); fi
find "$builds" -mindepth 1 -maxdepth 1 -type d -not -name '.*' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2- |
  while read -r staged; do
    staged_variant=$(sed -n 's/^variant //p' "$staged/STAGED.txt" 2>/dev/null || true)
    if [[ ${staged_variant:-release} == "$variant" ]]; then echo "$staged"; fi
  done | tail -n +101 | while read -r old; do
    [[ ${old##*/} == "$main_inputs" ]] || rm -rf "$old"
  done
# Retention drops the stages' links first. Under the same lock as linking,
# one remaining link means only the shared copy's own name refers to it.
(
  flock -x 9
  if [[ -d $ci/fonts ]]; then
    find "$ci/fonts" -maxdepth 1 -type f -links 1 -delete
  fi
) 9>"$fonts_lock"
cat "$builds/$inputs/STAGED.txt"
