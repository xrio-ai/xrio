#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks target selection, build priority and input identity without
# compiling Chromium.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$browser_dir" "$work/browser"
src=$work/src
mkdir -p "$src/chrome" "$work/bin"
: >"$work/.gclient"
version=$(pinned_version)
IFS=. read -r major minor build patch <<<"$version"
printf 'MAJOR=%s\nMINOR=%s\nBUILD=%s\nPATCH=%s\n' \
  "$major" "$minor" "$build" "$patch" >"$src/chrome/VERSION"
git -C "$src" init -q
git -C "$src" config user.name "Build test"
git -C "$src" config user.email "test@example.invalid"
git -C "$src" add chrome/VERSION
git -C "$src" commit -q -m "Release fixture"
git -C "$src" tag "$version"
git -C "$src" switch -q -c xrio

cat >"$work/bin/gn" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
# A process's CPU and disk priority: its niceness, and its I/O class where
# Linux has one.
priority() {
  ps -o nice= -p "$1" | tr -d ' '
  if command -v ionice >/dev/null; then ionice -p "$1"; fi
}
export -f priority
cat >"$work/bin/autoninja" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -C ]]
out=$2
shift 2
printf '%s\n' "$@" >"$XRIO_TEST_TARGETS"
priority $$ >"$XRIO_TEST_PRIORITY"
for target in "$@"; do
  case $target in
    chrome)
      printf '#!/usr/bin/env bash\nprintf "Chromium %%s\\n" "%s"\n' "$XRIO_TEST_VERSION" >"$out/chrome"
      chmod +x "$out/chrome"
      ;;
    xrio/common:xrio_persona_validator_fixture)
      : >"$out/xrio_persona_validator_fixture"
      ;;
    *_unittests)
      [[ ${XRIO_TEST_NATIVE_MODE:-} != missing ]] || continue
      printf '#!/usr/bin/env bash\nexit 0\n' >"$out/$target"
      if [[ ${XRIO_TEST_NATIVE_MODE:-} != not-executable ]]; then chmod +x "$out/$target"; fi
      ;;
  esac
done
if [[ -n ${XRIO_TEST_CHANGE_INPUTS:-} ]]; then
  echo '# Changed during compilation' >>"$XRIO_TEST_CHANGE_INPUTS"
fi
[[ ${XRIO_TEST_FAIL_BUILD:-false} == false ]]
EOF
chmod +x "$work/bin/gn" "$work/bin/autoninja"
export PATH="$work/bin:$PATH"
export XRIO_TEST_TARGETS="$work/targets.txt" XRIO_TEST_VERSION="$version"
export XRIO_TEST_PRIORITY="$work/priority.txt"
unset XRIO_BUILD_JOBS

hash_variant() {
  bash -c 'source "$1"; browser_input_hash "$2"' bash "$work/browser/tools/common.sh" "$1"
}

check_chrome_record() {
  local variant=$1
  {
    echo "inputs $(hash_variant "$variant")"
    echo "variant $variant"
    echo "source $(git -C "$src" rev-parse HEAD)"
    echo "chrome $(sha256sum <"$src/out/xrio-$variant/chrome" | cut -d' ' -f1)"
  } >"$work/chrome-expected.txt"
  diff -u "$work/chrome-expected.txt" "$src/out/xrio-$variant/XRIO_CHROME_BUILD.txt"
}

check_native_record() {
  local variant=$1 binary
  shift
  {
    echo "inputs $(hash_variant "$variant")"
    echo "variant $variant"
    echo "source $(git -C "$src" rev-parse HEAD)"
    for binary in "$@"; do
      echo "$binary $(sha256sum <"$src/out/xrio-$variant/$binary" | cut -d' ' -f1)"
    done
  } >"$work/native-expected.txt"
  diff -u "$work/native-expected.txt" "$src/out/xrio-$variant/XRIO_NATIVE_TESTS_BUILD.txt"
}

# The build must run at this test's own priority. At niceness 19, or in the
# idle I/O class, a build that lowered its own would look the same.
(( $(ps -o nice= -p $$) < 19 )) || die "run this test below niceness 19, where a lowered build priority would show"
if command -v ionice >/dev/null && [[ $(ionice -p $$) == idle ]]; then
  die "run this test above the idle I/O class, where a lowered build priority would show"
fi
priority $$ >"$work/priority-expected.txt"
for variant in release dcheck; do
  "$work/browser/tools/build.sh" "$src" "$variant" >"$work/build.log" 2>&1 || {
    cat "$work/build.log" >&2
    exit 1
  }
  printf '%s\n' chrome xrio/common:xrio_persona_validator_fixture content_unittests >"$work/expected.txt"
  diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS"
  test -f "$src/out/xrio-$variant/XRIO_PERSONA_VALIDATOR_BUILD.txt"
  check_chrome_record "$variant"
  check_native_record "$variant" content_unittests
  diff -u "$work/priority-expected.txt" "$XRIO_TEST_PRIORITY" || die "the build ran at a lower priority than it was started with"
done

rm "$src/out/xrio-release/xrio_persona_validator_fixture" "$src/out/xrio-release/XRIO_PERSONA_VALIDATOR_BUILD.txt" \
  "$src/out/xrio-release/XRIO_CHROME_BUILD.txt"
"$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  exit 1
}
printf '%s\n' content_unittests >"$work/expected.txt"
diff -u "$work/expected.txt" "$XRIO_TEST_TARGETS"
[[ ! -e $src/out/xrio-release/xrio_persona_validator_fixture ]]
[[ ! -e $src/out/xrio-release/XRIO_PERSONA_VALIDATOR_BUILD.txt ]]
[[ ! -e $src/out/xrio-release/XRIO_CHROME_BUILD.txt ]]
check_native_record release content_unittests

if XRIO_TEST_FAIL_BUILD=true "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a failed native build succeeded"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
[[ ! -e $src/out/xrio-release/XRIO_CHROME_BUILD.txt ]]

"$work/browser/tools/build.sh" "$src" release chrome >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
check_chrome_record release
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
"$work/browser/tools/build.sh" --gen-only "$src" release >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]

if XRIO_TEST_CHANGE_INPUTS="$work/browser/unit_tests.txt" "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a native build with changing inputs succeeded"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]

printf 'other_unittests *\ncontent_unittests *\nother_unittests *' >"$work/browser/unit_tests.txt"
"$work/browser/tools/build.sh" "$src" release other_unittests content_unittests >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
check_native_record release content_unittests other_unittests
rm "$src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt"
"$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
cp "$browser_dir/unit_tests.txt" "$work/browser/unit_tests.txt"
for mode in missing not-executable; do
  rm -f "$src/out/xrio-release/content_unittests"
  if XRIO_TEST_NATIVE_MODE=$mode "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
    die "a native build with $mode output succeeded"
  fi
  [[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
done

printf 'content_unittests * extra\n' >"$work/browser/unit_tests.txt"
if "$work/browser/tools/build.sh" "$src" release content_unittests >"$work/build.log" 2>&1; then
  die "a malformed native test entry was accepted"
fi
[[ ! -e $src/out/xrio-release/XRIO_NATIVE_TESTS_BUILD.txt ]]
cp "$browser_dir/unit_tests.txt" "$work/browser/unit_tests.txt"

release_before=$(hash_variant release)
dcheck_before=$(hash_variant dcheck)
printf '\n# Test-list change\n' >>"$work/browser/unit_tests.txt"
[[ $release_before != "$(hash_variant release)" ]] || die "release inputs ignore the unit-test list"
[[ $dcheck_before != "$(hash_variant dcheck)" ]] || die "DCHECK inputs ignore the unit-test list"
echo "Default targets, build priority, browser and native build records and unit-test input identity passed."
