#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Make a small source archive in two parts for release script tests.

fixture_source_parts() ( # <folder> <version> [<system> <record.json>]...
  destination=$1/xrio-browser-$2.source.tar.xz.part
  shift 2
  tree=$(mktemp -d)
  trap 'rm -rf "$tree"' EXIT
  mkdir -p "$tree/src"
  printf 'int main(void) { return 0; }\n' >"$tree/src/browser.c"
  entries=(src)
  while (($#)); do
    mkdir -p "$tree/platforms/$1"
    node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).chromeBuild)' \
      "$2" >"$tree/platforms/$1/XRIO_CHROME_BUILD.txt"
    entries+=("platforms/$1")
    shift 2
  done
  tar -cJf "$tree/source.tar.xz" -C "$tree" "${entries[@]}"
  head -c 32 "$tree/source.tar.xz" >"${destination}1"
  tail -c +33 "$tree/source.tar.xz" >"${destination}2"
)
