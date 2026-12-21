# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# Stand-ins for what a Windows build cross-compiled on Linux uses, for the
# tests of build.sh and release-build.sh, which source this file. Nothing is
# compiled, mounted or downloaded. Not run on its own.
#
#   windows_toolchain_stand_ins <src> <bin> <folder>
#
# Microsoft's toolchain stands in as <folder>/toolchain, laid out as
# depot_tools lays it out, mode 700, which a build names in
# XRIO_WIN_TOOLCHAIN. The tools that mount and check it are scripts that
# record what they were asked: ciopfs and Linux's rc in the checkout <src>,
# with the pins Chromium's tree keeps beside them, where a sync with
# target_os = ["win"] puts them, so that the checkout has
# Chromium's tools for a Windows build; mountpoint, fusermount and stat in
# <bin>, which the test puts first on PATH; and depot_tools' script and
# Chromium's vs_toolchain.py in the checkout, where the build runs them.
# ciopfs, mountpoint and fusermount share <folder>/mounts.txt, a line for each
# folder mounted. It sets toolchain and mounts to those two paths, and
# exports what the stand-ins read:
# - XRIO_TEST_MOUNTS and XRIO_TEST_TOOLCHAIN, the two paths;
# - XRIO_TEST_TOOLCHAIN_CALL, where depot_tools' stand-in writes the folder it
#   ran in and its arguments, beside the record it writes as depot_tools does:
#   the Visual Studio version, the toolchain's folder and its Windows SDK.
# The stand-ins also read, where a case sets them: XRIO_TEST_UNMOUNT_FAILS,
# for an unmount that fails as a busy mount's does; XRIO_TEST_VS_VERSION, the
# Visual Studio version vs_toolchain.py expects, 2026 by default; and
# XRIO_TEST_BIND, <path>:<path it shows>, for a folder stat reads as another,
# as a bind mount of that other one is.
windows_toolchain_stand_ins() { # <src> <bin> <folder>
  local src=$1 bin=$2 folder=$3
  toolchain=$folder/toolchain
  mounts=$folder/mounts.txt
  # The toolchain's own layout, which the build's source capture reads for
  # the versions of Visual Studio's compilers and of the Windows SDK.
  mkdir -p "$toolchain/vs_files.ciopfs" "$toolchain/vs_files/0123456789/VC/Tools/MSVC/14.50.35717" \
    "$toolchain/vs_files/0123456789/Windows Kits/10/Include/10.0.26100.0" "$bin"
  chmod 700 "$toolchain"
  : >"$mounts"
  mkdir -p "$src/build/toolchain/win/rc/linux64" "$src/third_party/depot_tools/win_toolchain"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$src/build/toolchain/win/rc/linux64/rc"
  # The pins Chromium's tree keeps beside each tool its sync downloads, which
  # a build's source capture records as the tool's version.
  printf '%040d\n' 1 >"$src/build/ciopfs.sha1"
  printf '%040d\n' 2 >"$src/build/toolchain/win/rc/linux64/rc.sha1"
  cat >"$src/build/ciopfs" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# The lock's descriptor must not reach the mount's process.
[[ -z $(find /proc/$$/fd -lname "$XRIO_TEST_TOOLCHAIN/lock") ]] || exit 3
[[ $* == "-o use_ino vs_files.ciopfs vs_files" ]] || exit 4
# It holds a file open for each one a compiler has open through it.
[[ $(ulimit -n) == "$(ulimit -Hn)" ]] || exit 5
echo "$(pwd -P)/vs_files" >>"$XRIO_TEST_MOUNTS"
STUB
  cat >"$bin/mountpoint" <<'STUB'
#!/usr/bin/env bash
[[ $1 == -q ]] && grep -qxF "$2" "$XRIO_TEST_MOUNTS"
STUB
  cat >"$bin/fusermount" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -u ]] && grep -qxF "$2" "$XRIO_TEST_MOUNTS"
# A mount still busy, as a process left running in it keeps it.
[[ -z ${XRIO_TEST_UNMOUNT_FAILS:-} ]] || { echo "fusermount: $2: Device or resource busy" >&2; exit 1; }
grep -vxF "$2" "$XRIO_TEST_MOUNTS" >"$XRIO_TEST_MOUNTS.new" || true
mv "$XRIO_TEST_MOUNTS.new" "$XRIO_TEST_MOUNTS"
STUB
  cat >"$src/third_party/depot_tools/win_toolchain/get_toolchain_if_necessary.py" <<'STUB'
import json, os, sys
args = sys.argv[1:]
with open(os.environ["XRIO_TEST_TOOLCHAIN_CALL"], "w") as f:
    f.write(os.getcwd() + "\n" + " ".join(args) + "\n")
# As depot_tools' script records the toolchain, by its hash's folder.
root = os.path.join(os.getcwd(), "vs_files", args[-1])
with open(args[args.index("--output-json") + 1], "w") as f:
    json.dump({"version": "2026", "path": root, "win_sdk": os.path.join(root, "Windows Kits", "10")}, f)
STUB
  cat >"$src/build/vs_toolchain.py" <<'STUB'
import json, os
def ShouldUpdateToolchain():
    with open(os.path.join(os.path.dirname(__file__), "win_toolchain.json")) as f:
        return json.load(f)["version"] != os.environ.get("XRIO_TEST_VS_VERSION", "2026")
STUB
  cat >"$bin/stat" <<STUB
#!/usr/bin/env bash
arguments=("\$@")
if [[ -n \${XRIO_TEST_BIND:-} && \${arguments[-1]} == "\${XRIO_TEST_BIND%%:*}" ]]; then
  arguments[-1]=\${XRIO_TEST_BIND#*:}
fi
exec "$(command -v stat)" "\${arguments[@]}"
STUB
  chmod +x "$src/build/ciopfs" "$src/build/toolchain/win/rc/linux64/rc" "$bin/mountpoint" "$bin/fusermount" "$bin/stat"
  export XRIO_TEST_MOUNTS=$mounts XRIO_TEST_TOOLCHAIN=$toolchain XRIO_TEST_TOOLCHAIN_CALL=$folder/call.txt
}
