#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Exports the Chrome DevTools Protocol of a Chromium checkout as JSON, the
# input of the driver's type generator (packages/driver/scripts/generate-protocol.ts).
#
#   browser/tools/export-protocol.sh CHROMIUM_SRC [OUT_DIR]
#
# CHROMIUM_SRC is the `src` directory of a Chromium checkout at the version in
# browser/chromium_version.txt, with or without our patches. OUT_DIR defaults
# to packages/driver/protocol in the repository this directory belongs to.
# Afterwards, run `pnpm --filter @xrio/driver generate:protocol`.
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname "$0")/common.sh"

(( $# == 1 || $# == 2 )) || die "usage: export-protocol.sh CHROMIUM_SRC [OUT_DIR]"
src=$(chromium_src "$1")
version=$(pinned_version)
actual=$(source_version "$src")
[[ $actual == "$version" ]] || die "$src is at $actual, but browser/chromium_version.txt pins $version"

if (( $# == 2 )); then
  out=$2
else
  # Only a copy of browser/ inside the repository has a driver to write to.
  [[ -d $browser_dir/../packages/driver ]] ||
    die "$browser_dir is not inside the repository: give OUT_DIR"
  out=$browser_dir/../packages/driver/protocol
fi

# Binary fields travel as base64 strings over CDP, so they are mapped to strings.
convert() {
  python3 "$src/third_party/inspector_protocol/convert_protocol_to_json.py" --map_binary_to_string=true "$1" "$2"
}

mkdir -p "$out"
convert "$src/third_party/blink/public/devtools_protocol/browser_protocol.pdl" "$out/browser_protocol.json"
convert "$src/v8/include/js_protocol.pdl" "$out/js_protocol.json"
echo "Exported the protocol of Chromium $version to $out"
