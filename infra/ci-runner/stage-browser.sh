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
# against the unstripped output directory, and a failure, a filter with no
# passing test, or a pattern of a filter that matched no test, refuses the
# build. Runtime skips are counted separately. Each line runs under the
# listener watch (watch-listeners.sh): a socket of its tests off loopback,
# or a watch that fails, refuses the build too. It is
# staged in <ci-dir>/builds/<hash>, the hash of what the variant is made from
# (browser-inputs.sh), which CI looks for, with the variant, the native
# tests' results and the archive's build identifier in its STAGED.txt.
#
# What CI tests is what a user's archive holds: staging packs the build with
# browser/tools/pack.py, which needs depot_tools' gn on PATH, and stages the
# archive unpacked, as xrio browser install unpacks it. A DCHECK build is
# packed the same way, though no user gets one. So a stage holds the files
# Chromium's own Linux installer ships
# (chrome/installer/linux/common/installer.py) that this build made, as gn
# names them, with libffmpeg.so, which our build keeps apart, the fonts
# Sessions present, the Persona library and the archive's xrio-build.json,
# with its binaries as pack.py strips them, byte for byte; staging strips
# nothing itself. The Persona library is the repository's as it was when the
# build was staged, which a later commit of the same browser inputs may
# change without staging again: CI runs the stage's browser with the commit's
# library in place of the stage's (find-browsers.sh). A file an earlier build
# left in <out-dir> that no installer list names is not staged, and neither
# is a pseudo-locale's pack an earlier build left; any other a list names,
# but what pack.py leaves out whatever gn names, refuses the build, as
# pack.py says, and so does a pseudo-locale's pack the build made. Each
# staged font is linked from one shared copy, with the bytes the archive
# holds, read-only. Beside the archive's files goes the
# test-only native Persona fixture, as built, when the repository includes its
# source.
# A build goes under a new name, never over one a job may be using; a stage
# of these inputs that was not unpacked from an archive is refused, to be
# removed and staged again. The newest hundred of each variant stay, about
# 100 GB in all: more than twice the most staged so far while one browser
# pull request was open, with up to four browser branches staging. Main's
# release build, which record-main-inputs.sh names, stays however old it is.
# After retention, shared font files that no stage links are removed.
# Linking, retention and that pruning hold <ci-dir>/fonts.lock, and so does
# remove-stage.sh, which removes a stage, for retention as for a person,
# leaving the shared copies' modes as they are.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH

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
# Whole, since steps below make their temporary files from other folders,
# the inputs' hash from the browser folder and the native tests from the
# output folder, where a relative TMPDIR names another place.
if [[ -n ${TMPDIR:-} ]]; then
  TMPDIR=$(cd "$TMPDIR" && pwd) || die "TMPDIR, $TMPDIR, is no folder"
  export TMPDIR
fi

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

# The checkout holds exactly its patches, with nothing uncommitted: src and
# each patched dependency on its xrio branch, and each branch holding its
# series' patches, no more and no fewer (check-series.sh); and the upstream
# files our code follows unchanged since someone last read them.
check_checkout() {
  require_no_import_in_progress "$src"
  require_patched_checkout "$src" "$version"
  bash "$browser_dir/tools/check-series.sh" "$src" >/dev/null ||
    die "the checkout does not hold exactly the patches of $browser_dir/patches"
  # What our code copies from upstream changes only with a new Chromium
  # version, which this makes someone read before the version reaches CI. It
  # runs before listing, so that a new version's changed installer module is
  # refused for this, not for how listing fails on it.
  bash "$browser_dir/tools/check-followed-upstream.sh" "$src"
}
# Listing runs the checkout's installer module and gn on its build files, so
# the checkout is checked first; and again once the fingerprint below is
# taken, which holds what was checked.
check_checkout
# Listed once, before the fingerprint, which holds the listed files.
shipped=$(python3 -B "$browser_dir/tools/pack.py" --list "$src" "$out") ||
  die "the files of the build a user's archive takes cannot be listed"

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

# What a stage takes from the output directory, relative to it: the files of
# the build its archive takes, the native Persona fixture and its record when
# the repository has its source, and the fonts.
artifacts() {
  if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
    printf '%s\n' xrio_persona_validator_fixture XRIO_PERSONA_VALIDATOR_BUILD.txt
  fi
  echo "$shipped"
  if [[ -f $browser_dir/fonts/sources.txt ]]; then echo xrio_fonts; fi
}

# What staging checks, taken once the checkout is checked and the build's
# files listed, and again once the build is staged: the inputs, the Chromium
# revision, and every artifact, build record and listed test binary, each by
# its checksum. A build that finishes meanwhile, or new inputs, would
# otherwise be staged under the hash checked with the earlier tests'
# results.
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

check_checkout
# The build has our C++ code as it is here, and is newer than src's last
# commit; a patched dependency's revision is checked through chrome's build
# record below.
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
# What a refusal of a stage of these inputs asks for.
readonly restage="when no job uses it, remove it with $here/remove-stage.sh $builds/$inputs, and stage again"

# The line a stage's STAGED.txt holds once it was unpacked from the build's
# archive, which find-browsers.sh looks for, for both variants.
readonly unpacked='unpacked from its archive, build '
if [[ -d $builds/$inputs ]]; then
  cat "$builds/$inputs/STAGED.txt"
  grep -qE "^${unpacked}[0-9a-f]{16}\$" "$builds/$inputs/STAGED.txt" ||
    die "the build staged for these inputs was not unpacked from its archive: $restage"
  if [[ -n $entries ]]; then
    grep -qxF 'native tests: runtime skips counted' "$builds/$inputs/STAGED.txt" ||
      die "the build staged for these inputs has no runtime-skip check: $restage"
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
    $found || die "the build staged for these inputs has no passing result for $binary $filter, which browser/unit_tests.txt lists: $restage"
  done <<<"$entries"
  if [[ -n $entries ]]; then
    # A stage made before each pattern was checked may have passed a filter
    # with one of its suites absent from the build.
    grep -qxF 'native tests: every pattern matched' "$builds/$inputs/STAGED.txt" ||
      die "the build staged for these inputs has no check that each pattern of its native filters matched: $restage"
  fi
  echo "A build of these inputs is staged already."
  exit 0
fi


next=$(mktemp -d "$builds/.staging.XXXXXX")
trap 'rm -rf "$next"' EXIT

# Runs each entry of the native test list against the unstripped output
# directory, as the list's owner measured it, and records each entry's passing
# and skipped counts and time. A failure, an entry with no passing test, or a
# pattern of an entry's filter that matches no test stops the staging.
tests=$next/.native-tests.txt
: >"$tests"
summary=$next/.summary.json
# Each entry runs under the listener watch (watch-listeners.sh), since the
# tests run on the machine's own network: a socket of theirs off loopback
# stops them and the staging, and so does a watch that fails. Its records are
# kept, outside the stage, for whoever stages to read; another process's new
# socket off loopback, as a host shared with other work has, is printed and
# counted on the staging's last line, and stops nothing.
watch_records=''
other_sockets=0
if [[ -n $entries ]]; then
  watch_records=$(mktemp -d "${TMPDIR:-/tmp}/stage-browser-watch.XXXXXX")
fi
entry=0
while read -r binary filter; do
  [[ -n $binary ]] || continue
  [[ -x $out/$binary ]] || die "$out has no executable $binary, which browser/unit_tests.txt lists: build it"
  # Each run writes its own summary, never read from an earlier run.
  rm -f "$summary"
  entry=$((entry + 1))
  watch_record=$watch_records/$entry-$binary.txt
  started=$(date +%s)
  if ! (cd "$out" && bash "$here/watch-listeners.sh" "$watch_record" \
    timeout 30m bash "$browser_dir/tools/run-native-tests.sh" "./$binary" "$filter" "$summary") \
    >"$next/.native-test.log" 2>&1; then
    tail -n 40 "$next/.native-test.log" >&2
    grep -e "^the command's socket off loopback" -e '^the watch failed:' "$watch_record" >&2 || true
    grep -q "^the command's socket off loopback" "$watch_record" &&
      die "the native tests of $binary opened a socket off loopback, which stopped them: the build is not staged (the watch's record: $watch_record)"
    grep -q '^watched: ' "$watch_record" ||
      die "the listener watch of $binary's native tests did not run whole: the build is not staged (its record: $watch_record)"
    die "$binary did not pass for the filter $filter: the build is not staged"
  fi
  # A watch that passed without its last line has not run whole.
  grep -q '^watched: ' "$watch_record" ||
    die "the listener watch of $binary's native tests did not run whole: the build is not staged (its record: $watch_record)"
  grep "^another process's socket off loopback" "$watch_record" || true
  other_sockets=$((other_sockets + $(grep -c "^another process's socket off loopback" "$watch_record" || true)))
  counts=$(python3 -B - "$summary" "$next/.native-test.log" "$browser_dir/tools" "$filter" <<'PY'
import json
import sys

sys.path.insert(0, sys.argv[3])
from native_test_results import native_test_statuses, unmatched_patterns

# The test launcher's summary: each test's runs, in its one iteration.
with open(sys.argv[1]) as summary:
    iteration = json.load(summary)["per_iteration_data"][0]
with open(sys.argv[2], errors="replace") as log:
    statuses = native_test_statuses(iteration, log.read())
failed = sorted(f"{name} ({status})" for name, status in statuses.items() if status not in ("SUCCESS", "SKIPPED"))
if failed:
    sys.exit("tests that did not pass: " + ", ".join(failed))
# Each suite the filter names counts on its own: one left out of the build
# would otherwise pass behind the others. An entry that ran no test at all is
# refused below as such.
unmatched = unmatched_patterns(sys.argv[4], statuses) if statuses else []
if unmatched:
    sys.exit("patterns of the filter that matched no test: " + ", ".join(unmatched))
print(list(statuses.values()).count("SUCCESS"), list(statuses.values()).count("SKIPPED"))
PY
  ) || die "$binary did not pass every test of $filter: the build is not staged"
  read -r passed skipped <<<"$counts"
  ((passed + skipped > 0)) || die "$binary ran no test for the filter $filter: the build is not staged"
  ((passed > 0)) || die "$binary ran no passing test for the filter $filter: the build is not staged"
  echo "native tests $binary $filter: $passed passed, $skipped skipped in $(($(date +%s) - started)) seconds" >>"$tests"
done <<<"$entries"

# The fonts take a few hundred MB and change rarely, so each staged build
# links one copy of each, kept in <ci-dir>/fonts under its checksum, in place
# of the one unpacked from its archive. The copies are read-only, as a write
# through one build's link would change every build's font: each copy this
# staging links is made so, the one it finds as the one it writes, so that a
# copy left writable, by an older staging or by hand, is read-only again. A
# Linux font set's files keep their paths below xrio_fonts.
link_fonts() (
  local font sha256 part fonts=()
  # A copy this staging writes or reuses has one link until this staging
  # links it; pruning must not remove it in that interval.
  flock -x 9
  mkdir -p "$ci/fonts"
  # Listed whole first, as each is replaced by its link below.
  mapfile -d '' fonts < <(find "$next/xrio_fonts" -mindepth 1 -type f -print0)
  for font in "${fonts[@]}"; do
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
    # Read-only before it is checked, so that nothing can open it for writing
    # between the check and the link.
    chmod a=r "$ci/fonts/$sha256" || die "could not make $ci/fonts/$sha256 read-only"
    # The shared copy may be another staging's, or older than the checks on
    # the build: link it only if it is the font it is named after.
    [[ $(sha256sum <"$ci/fonts/$sha256" | cut -d' ' -f1) == "$sha256" ]] ||
      die "$ci/fonts/$sha256 is not the font it is named after; remove it and stage again"
    rm "$font"
    ln "$ci/fonts/$sha256" "$font"
  done
) 9>"$fonts_lock"

# The build's archive, packed and checked by pack.py, and unpacked into the
# stage, then removed.
archive=$next/.archive.tar.xz
python3 -B "$browser_dir/tools/pack.py" --variant "$variant" "$src" "$repo" "$out" "$archive" ||
  die "the build cannot be packed, so it is not staged"
tar -xf "$archive" -C "$next"
rm "$archive"
build=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["build"])' "$next/xrio-build.json")
if [[ -d $next/xrio_fonts ]]; then link_fonts; fi
if [[ -f $browser_dir/xrio/common/persona.cc ]]; then
  cp "$out/xrio_persona_validator_fixture" "$out/XRIO_PERSONA_VALIDATOR_BUILD.txt" "$next/"
fi

{
  "$next/chrome" --version
  echo "variant $variant"
  echo "inputs $inputs"
  echo "xrio branch at $(git -C "$src" rev-parse refs/heads/xrio), built $(date -u -d "@$(stat -c %Y "$out/chrome")" +%FT%TZ)"
  while IFS= read -r path; do
    if [[ -n $path ]]; then echo "xrio branch of $path at $(git -C "$src/$path" rev-parse refs/heads/xrio)"; fi
  done <<<"$dependencies"
  echo "staged $(date -u +%FT%TZ) from $out"
  echo "$unpacked$build"
  if [[ -s $tests ]]; then
    echo "native tests: runtime skips counted"
    echo "native tests: every pattern matched"
    cat "$tests"
  else
    echo "native tests: none listed"
  fi
} >"$next/STAGED.txt"
rm -f "$tests" "$next/.summary.json" "$next/.native-test.log"
[[ $(fingerprint) == "$verified" ]] || die "the build or its inputs changed while it was staged: stage it again"
# Readable by the runner: the stage's folders and the files only it holds. A
# file with more than one link is a shared font copy, the store's, whose mode
# link_fonts sets; a mode set through a stage would be set on every stage's
# copy. Links are left alone, as chmod -R leaves those it meets.
find "$next" ! -type l \( -type d -o -links 1 \) -exec chmod a+rX {} +

# Under its own name at once: a job that looks for these inputs finds all of
# the build or none of it.
mv -T "$next" "$builds/$inputs"
trap - EXIT
# The oldest builds of this variant go, beyond the newest hundred, but never
# main's release build. A build staged before variants were recorded is a
# release build. Listed and removed under the lock, so that another staging's
# retention, or a person's removal, cannot remove a listed stage before this
# one does. remove-stage.sh takes the lock this holds on descriptor 9, which
# it inherits, rather than waiting for it.
main_inputs=
if [[ -f $ci/main-inputs.txt ]]; then main_inputs=$(<"$ci/main-inputs.txt"); fi
(
  flock -x 9
  find "$builds" -mindepth 1 -maxdepth 1 -type d -not -name '.*' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2- |
    while read -r staged; do
      staged_variant=$(sed -n 's/^variant //p' "$staged/STAGED.txt" 2>/dev/null || true)
      if [[ ${staged_variant:-release} == "$variant" ]]; then echo "$staged"; fi
    done | tail -n +101 | while read -r old; do
      [[ ${old##*/} == "$main_inputs" ]] || bash "$here/remove-stage.sh" "$old"
    done
  # Retention drops the stages' links first. Under the same lock as linking,
  # one remaining link means only the shared copy's own name refers to it.
  if [[ -d $ci/fonts ]]; then
    find "$ci/fonts" -maxdepth 1 -type f -links 1 -delete
  fi
) 9>"$fonts_lock"
cat "$builds/$inputs/STAGED.txt"
# Last, for whoever stages to read: another process's sockets the watch saw
# stopped nothing, and each is printed above.
if [[ -n $watch_records ]]; then
  echo "listener watch: no socket of the native tests off loopback; $other_sockets of other processes, printed above; its records: $watch_records"
fi
