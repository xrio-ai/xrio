# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by check-command.sh, which checks the xrio package as packed, as
# every release's draft does, and by infra/image/check-image.sh, which checks
# the xrio package an image was built from, before Docker is asked anything.
#
# check_no_widevine_download fails when any file under the folder given, an
# unpacked package/, holds what only the Widevine download names
# (apps/xrio/src/WidevineDownload.ts): the address of Google's component
# update server, or the SHA-256 of Widevine's key. It says which, and in
# which files, by their paths under the folder's parent. No package carries
# the download, whatever widevineShips in apps/xrio/src/WidevineRelease.ts
# says, so that turning that switch on takes a change to this check as well.
#
# usage: check_no_widevine_download <unpacked package folder>
check_no_widevine_download() {
  local folder=$1 mark found parent problems=0
  local marks=(
    'update.googleapis.com/service/update2'
    'e8cecf4206d093496dd989e14104864a8fbd8612b9589bfb4fbb1ba9d38537ef'
  )
  for mark in "${marks[@]}"; do
    found="$(grep -rlF -- "$mark" "$folder")" || continue
    # Each file by its path under the folder's parent, on one line.
    parent="$(dirname "$folder")/"
    found="${found//$'\n'/ }"
    echo "the package holds the Widevine download, which names $mark: ${found//"$parent"/}" >&2
    problems=1
  done
  return "$problems"
}
