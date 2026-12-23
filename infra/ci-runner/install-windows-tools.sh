#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs on a GitHub-hosted Windows runner what the Windows jobs test with,
# at the versions the runners' image pins (Dockerfile): Node and pnpm with
# "node"; uv and the Pythons the Python SDK is tested on with "python". As in
# the image, Node's and uv's archives are checked against a SHA-256 pinned
# here, pnpm against the npm registry's integrity by npm, and the Pythons
# against the list of downloads and checksums uv's release carries. Each is
# put on the PATH of the job's later steps. Run by the runner's bash, Git for
# Windows'.
#
# usage: install-windows-tools.sh node|python...
set -euo pipefail

node_version=26.15.1
node_sha256=d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e
pnpm_version=11.22.0
uv_version=0.13.17
uv_sha256=36f0b1614657755db8782842a627bc56f293a6275cfc5d14fa2d62b215646a55
python_versions=(3.10.22 3.15.3)

# Downloads $1 to $RUNNER_TEMP/$2 and fails unless its SHA-256 is $3.
fetch() {
  curl -fsSL --retry 3 -o "$RUNNER_TEMP/$2" "$1"
  echo "$3  $RUNNER_TEMP/$2" | sha256sum -c -
}

# Extracts the zip $RUNNER_TEMP/$1 into the new folder $RUNNER_TEMP/$2 with
# Windows' own tar, a bsdtar that reads zips: some runner images' Git for
# Windows has no unzip, and its own tar, GNU tar, reads no zip. Named by its
# full path, so that Git's tar is never the one run.
windows_tar=$(cygpath -u 'C:\Windows\System32\tar.exe')
extract() {
  if [[ ! -f $windows_tar ]]; then
    echo "install-windows-tools.sh: cannot extract $1: Windows' tar is missing at $windows_tar" >&2
    exit 1
  fi
  mkdir "$RUNNER_TEMP/$2"
  "$windows_tar" -xf "$(cygpath -w "$RUNNER_TEMP/$1")" -C "$(cygpath -w "$RUNNER_TEMP/$2")"
}

for tool in "$@"; do
  case $tool in
    node)
      archive=node-v$node_version-win-x64.zip
      fetch "https://nodejs.org/dist/v$node_version/$archive" "$archive" "$node_sha256"
      extract "$archive" node
      node=$RUNNER_TEMP/node/node-v$node_version-win-x64
      "$node/npm.cmd" install --global --prefix "$node" "pnpm@$pnpm_version"
      cygpath -w "$node" >>"$GITHUB_PATH"
      ;;
    python)
      archive=uv-x86_64-pc-windows-msvc.zip
      fetch "https://github.com/astral-sh/uv/releases/download/$uv_version/$archive" "$archive" "$uv_sha256"
      extract "$archive" uv
      # The Pythons go in the runner's temporary folder, where the listener
      # watch takes a program whose parent has ended for one of the job's.
      pythons=$(cygpath -w "$RUNNER_TEMP/python")
      echo "UV_PYTHON_INSTALL_DIR=$pythons" >>"$GITHUB_ENV"
      UV_PYTHON_INSTALL_DIR=$pythons "$RUNNER_TEMP/uv/uv.exe" python install "${python_versions[@]}"
      cygpath -w "$RUNNER_TEMP/uv" >>"$GITHUB_PATH"
      ;;
    *)
      echo "usage: install-windows-tools.sh node|python..." >&2
      exit 2
      ;;
  esac
done
