#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks, on Linux, as CI runs it, that sign-mac-app.py runs no code an
# archive carries: it imports Chromium's signing scripts only from a copy of
# its own, each copied once its bytes match mac-signing-scripts.txt, and never
# the build's build_props_config.py. Its scripts here are stand-ins, recorded
# in a record of the test's own beside a copy of sign-mac-app.py: each leaves
# a mark, naming the file Python imported it from, when imported, and
# config_factory stops the run once the scripts are in. test-sign-mac-app.sh
# runs the real scripts, on a Mac.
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

mkdir -p "$work/script" "$work/stand-ins" "$work/marks"
cp "$here/sign-mac-app.py" "$here/mac-entitlements.txt" "$work/script/"
# Each stand-in writes its mark, the file it was imported from, to
# MARKS/<its name>; config_factory stops the run.
for name in __init__ config invoker model notarize parts pipeline signing config_factory build_props_config; do
  printf 'import os\nopen(os.path.join(os.environ["MARKS"], "%s"), "w").write(__file__)\n' "$name" \
    >"$work/stand-ins/$name.py"
done
printf 'class CodeSignConfig:\n    pass\n' >>"$work/stand-ins/config.py"
printf 'def get_class():\n    raise SystemExit("stand-in config_factory: the scripts are in")\n' \
  >>"$work/stand-ins/config_factory.py"
{
  echo "# The stand-ins' SHA-256s."
  for file in "$work/stand-ins"/*.py; do
    [[ ${file##*/} != build_props_config.py ]] || continue
    sum=$(sha256sum "$file")
    echo "${sum%% *} ${file##*/}"
  done
} >"$work/script/mac-signing-scripts.txt"

# The input as an archive unpacks: the app's Info.plist, and the packaging
# folder with the stand-ins, the build's build_props_config.py among them.
fresh() {
  rm -rf "$work/input" "$work/out" "${work:?}/marks"/*
  mkdir -p "$work/input/Chromium.app/Contents" "$work/input/Chromium Packaging/signing"
  python3 -I -c '
import plistlib, sys
plistlib.dump({"CFBundleShortVersionString": "156.0.8078.80", "CFBundleIdentifier": "org.chromium.Chromium"}, open(sys.argv[1], "wb"))
' "$work/input/Chromium.app/Contents/Info.plist"
  cp "$work/stand-ins"/*.py "$work/input/Chromium Packaging/signing/"
}
run() {
  MARKS=$work/marks python3 -I "$work/script/sign-mac-app.py" sign - "$work/input" "$work/out" \
    >"$work/stdout" 2>"$work/stderr"
}
refused() { # <what the refusal says> <the case>
  if run; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
  [[ -z $(ls "$work/marks") ]] || fail "$2: a script was imported before the refusal: $(ls "$work/marks")"
}

fresh
if run; then fail "The stand-in config_factory did not stop the run"; fi
grep -qF "stand-in config_factory: the scripts are in" "$work/stderr" || {
  cat "$work/stderr" >&2
  fail "The recorded scripts were not imported"
}
for name in __init__ config invoker model notarize parts pipeline signing config_factory; do
  [[ -f $work/marks/$name ]] || fail "signing.$name was not imported"
  from=$(<"$work/marks/$name")
  [[ $from != "$work/input"/* ]] || fail "signing.$name was imported from the archive, $from, not from the checked copy"
done
[[ ! -e $work/marks/build_props_config ]] || fail "the build's build_props_config.py was imported"

fresh
echo "# changed" >>"$work/input/Chromium Packaging/signing/parts.py"
refused "parts.py is not the script mac-signing-scripts.txt records: its SHA-256 differs" "a changed script"
fresh
printf 'import os\nopen(os.path.join(os.environ["MARKS"], "os"), "w").write(__file__)\n' \
  >"$work/input/Chromium Packaging/signing/os.py"
refused "holds ['os.py'] beyond the scripts mac-signing-scripts.txt records" "a script the record does not name"
fresh
rm "$work/input/Chromium Packaging/signing/notarize.py"
refused "and lacks ['notarize.py']" "a recorded script missing"
fresh
mv "$work/input/Chromium Packaging/signing/model.py" "$work/model.py"
ln -s "$work/model.py" "$work/input/Chromium Packaging/signing/model.py"
refused "model.py is not a file" "a script that is a link"
fresh
mkdir "$work/input/Other Packaging"
refused "holds 2 entries named '<product> Packaging', not one folder" "two packaging folders"

echo "sign-mac-app.py: imports only its own copy of the recorded scripts, never the build's config, and refuses a changed, extra, missing or linked script before importing any"
