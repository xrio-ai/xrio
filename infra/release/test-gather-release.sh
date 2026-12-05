#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks gather-release.sh against a stand-in for release-files.sh, which
# test-release-files.sh checks: the stand-in records its arguments, writes
# SHA256SUMS into the folder it is given, prints two build arguments, and
# fails when FAKE_FAILS is set.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}

mkdir "$work/script"
cp "$here/gather-release.sh" "$work/script/"
cat >"$work/script/release-files.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$FAKE_LOG"
[[ -z ${FAKE_FAILS:-} ]] || exit 1
mkdir "$4"
echo "aaaa  xrio-browser-$2-linux-x64.tar.xz" >"$4/SHA256SUMS"
printf '%s\n' --security no
EOF
run() { # <tag>
  rm -rf "$work/out" "$work/log" "$work/outputs" "$work/stdout"
  : >"$work/outputs"
  FAKE_LOG=$work/log bash "$work/script/gather-release.sh" "$1" /releases/"$1" "$work/out" "$work/notes.md" \
    "$work/outputs" >"$work/stdout" 2>"$work/stderr"
}

for tag in browser-150.0.7800.12 browser-150.0.7800.12-2; do
  run "$tag" || {
    cat "$work/stderr" >&2
    fail "Refused: $tag"
  }
  [[ $(<"$work/log") == ". 150.0.7800.12 /releases/$tag $work/out $work/notes.md" ]] ||
    fail "$tag: release-files.sh was given $(<"$work/log")"
  [[ $(<"$work/stdout") == $'--security\nno' ]] || fail "$tag: the build's arguments are not printed"
  [[ $(<"$work/outputs") == $'sums<<SHA256SUMS\naaaa  xrio-browser-150.0.7800.12-linux-x64.tar.xz\nSHA256SUMS' ]] ||
    fail "$tag: the output sums is not SHA256SUMS: $(<"$work/outputs")"
done
for tag in browser-150.0.7800 browser-150.0.7800.12-x browser-150.0.7800.12- v150.0.7800.12 "browser-150.0.7800.12 -2"; do
  if run "$tag"; then fail "Not refused: the tag $tag"; fi
  grep -qF "the tag $tag is not browser-<version> or browser-<version>-<n>" "$work/stderr" ||
    fail "The tag $tag refused without saying why"
  [[ ! -e $work/log ]] || fail "The tag $tag reached release-files.sh"
done
if FAKE_FAILS=1 run browser-150.0.7800.12; then fail "Not refused: a release-files.sh that fails"; fi
[[ ! -s $work/outputs ]] || fail "The output sums was given though release-files.sh failed"

echo "gather-release.sh: takes the two tag forms alone, gives release-files.sh their version, prints its arguments and gives SHA256SUMS as sums"
