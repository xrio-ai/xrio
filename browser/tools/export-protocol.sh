#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Exports the Chrome DevTools Protocol of a Chromium checkout as JSON, the
# input of the driver's type generator (packages/driver/scripts/generate-protocol.ts).
#
#   browser/tools/export-protocol.sh CHROMIUM_SRC [OUT_DIR]
#
# CHROMIUM_SRC is the `src` directory of a Chromium checkout at the version in
# browser/chromium_version.txt. OUT_DIR defaults to packages/driver/protocol.
# Afterwards, run `pnpm --filter @xrio/driver generate:protocol`.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
src=${1:?usage: export-protocol.sh CHROMIUM_SRC [OUT_DIR]}
out=${2:-$repo/packages/driver/protocol}

expected=$(<"$repo/browser/chromium_version.txt")
actual=$(git -C "$src" describe --tags --exact-match HEAD 2>/dev/null || echo "an untagged commit")
if [[ $actual != "$expected" ]]; then
  echo "error: $src is at $actual, but browser/chromium_version.txt pins $expected" >&2
  exit 1
fi

# Binary fields travel as base64 strings over CDP, so they are mapped to strings.
convert() {
  python3 "$src/third_party/inspector_protocol/convert_protocol_to_json.py" --map_binary_to_string=true "$1" "$2"
}

mkdir -p "$out"
convert "$src/third_party/blink/public/devtools_protocol/browser_protocol.pdl" "$out/browser_protocol.json"
convert "$src/v8/include/js_protocol.pdl" "$out/js_protocol.json"
echo "Exported the protocol of Chromium $expected to $out"
