# SPDX-License-Identifier: AGPL-3.0-only
"""Puts stand-ins for the two scripts that fetch the optimization profiles
into a fixture checkout, with the files that name Chromium's profiles, and
writes a copy of browser/ a list that names what they fetch:

    python3 profiles.py SRC BROWSER

or, as a stand-in gn's gen, writes what the generated build of OUT reads of
the profiles, as Chromium's build files would from OUT/args.gn: Chromium's
profile for the target system unless pgo_data_path names another, and V8's
x64.profile unless its builtins optimization is off, each on a line of
OUT/obj/profiles.ninja, with any line XRIO_TEST_NINJA gives after them; and
has OUT/build.ninja reach that file by subninja:

    python3 profiles.py ninja SRC OUT

or writes BIN/gn, a stand-in gn whose gen does that for the output folder it
is given last, and whose args reports the license fixture's one notice folder.
For --list --short, its args lists enable_widevine, target_os and target_cpu
as the output folder's args.gn last sets them. Where args.gn sets none,
enable_widevine is the default XRIO_TEST_WIDEVINE_DEFAULT gives, or false, and
target_os and target_cpu are "", as for a build on the host. host_os is the
system uname names, and host_cpu is XRIO_TEST_HOST_CPU, or the processor
uname names:

    python3 profiles.py gn BIN

Chromium's tools/update_pgo_profiles.py, given --target and update, writes the
profile chrome/build/<target>.pgo.txt names into chrome/build/pgo_profiles/,
unless that file exists, as the real script does. V8's
tools/builtins-pgo/download_profiles.py, given download, decides as the real
script does, by v8/tools/builtins-pgo/profiles/meta.json: unless it exists and
names the stand-in's version, it removes the folder's files, but for those
whose names start with a dot, and writes x64.profile and meta.json there. Each
prints a line on its standard output, as a real one may, appends its target,
or v8, to the file XRIO_TEST_PROFILE_FETCHES names, when it names one, and
writes nothing when XRIO_TEST_FETCH_NOTHING is set. A profile's content is
"profile for <target>", and Chromium's name gives its SHA-1 as Chromium's
names do. SRC's .gitignore leaves out the folders they fetch into, as
Chromium's does. The tests of build.sh, of fetch-profiles.sh, of dependency
patches and of staging use them."""

import hashlib
import os
import pathlib
import shlex
import subprocess
import sys

TARGETS = ("linux", "mac-arm", "win64")

UPDATE_PGO_PROFILES = '''\
import os
import pathlib
import sys

src = pathlib.Path(__file__).resolve().parents[1]
target = next(a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--target="))
assert "update" in sys.argv[1:]
name = (src / "chrome" / "build" / f"{target}.pgo.txt").read_text().strip()
profile = src / "chrome" / "build" / "pgo_profiles" / name
if os.environ.get("XRIO_TEST_PROFILE_FETCHES"):
    with open(os.environ["XRIO_TEST_PROFILE_FETCHES"], "a") as fetches:
        fetches.write(target + "\\n")
if not profile.exists() and not os.environ.get("XRIO_TEST_FETCH_NOTHING"):
    profile.parent.mkdir(parents=True, exist_ok=True)
    profile.write_text(f"profile for {target}\\n")
print(f"stand-in update_pgo_profiles.py: {name}")
'''

DOWNLOAD_PROFILES = '''\
import json
import os
import pathlib
import sys

assert sys.argv[1] == "download" and "--check-v8-revision" in sys.argv
profiles = pathlib.Path(__file__).resolve().parent / "profiles"
meta = profiles / "meta.json"
if os.environ.get("XRIO_TEST_PROFILE_FETCHES"):
    with open(os.environ["XRIO_TEST_PROFILE_FETCHES"], "a") as fetches:
        fetches.write("v8\\n")
try:
    current = json.loads(meta.read_text())["version"] == "stand-in"
except (OSError, ValueError, KeyError, TypeError):
    current = False
if not current and not os.environ.get("XRIO_TEST_FETCH_NOTHING"):
    profiles.mkdir(parents=True, exist_ok=True)
    for file in profiles.iterdir():
        if not file.name.startswith("."):
            file.unlink()
    (profiles / "x64.profile").write_text("profile for v8\\n")
    meta.write_text(json.dumps({"version": "stand-in"}))
print("stand-in download_profiles.py: x64.profile")
'''

GN = """\
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
if [[ $1 == args && ${{3:-}} == --list=extra_third_party_notice_dirs ]]; then
  echo 'extra_third_party_notice_dirs = ["xrio/notices/xrio-browser"]'
  exit 0
fi
if [[ $1 == args && ${{3:-}} == --list && ${{4:-}} == --short && -z ${{5:-}} ]]; then
  for name in enable_widevine target_os target_cpu; do
    setting=$(grep "^$name = " "$2/args.gn" | tail -n 1) || true
    if [[ -n $setting ]]; then echo "$setting"
    elif [[ $name == enable_widevine ]]; then echo "enable_widevine = ${{XRIO_TEST_WIDEVINE_DEFAULT:-false}}"
    else echo "$name = \\"\\""; fi
  done
  host_os=$(uname -s)
  case $host_os in Darwin) host_os=mac ;; *) host_os=linux ;; esac
  host_cpu=${{XRIO_TEST_HOST_CPU:-$(uname -m)}}
  case $host_cpu in x86_64) host_cpu=x64 ;; aarch64) host_cpu=arm64 ;; esac
  echo 'host_os = "'"$host_os"'"'
  echo 'host_cpu = "'"$host_cpu"'"'
  exit 0
fi
[[ $1 == gen ]] || exit 0
exec python3 {profiles} ninja . "${{!#}}"
"""


def content(target):
    """What the stand-in writes as TARGET's profile."""
    return f"profile for {target}\n".encode()


def name(target):
    """Chromium's name for TARGET's profile: its SHA-1, then one more hash."""
    sha1 = hashlib.sha1(content(target)).hexdigest()
    return f"chrome-{target}-1-{sha1}-{'0' * 40}.profdata"


def line(target, file):
    """The list's line for TARGET's profile, named FILE."""
    data = content(target)
    return f"{target} {file} {len(data)} {hashlib.sha256(data).hexdigest()}\n"


def main(src, browser):
    src, browser = pathlib.Path(src), pathlib.Path(browser)
    tools = src / "tools"
    tools.mkdir(parents=True, exist_ok=True)
    (tools / "update_pgo_profiles.py").write_text(UPDATE_PGO_PROFILES)
    v8_tools = src / "v8" / "tools" / "builtins-pgo"
    v8_tools.mkdir(parents=True, exist_ok=True)
    (v8_tools / "download_profiles.py").write_text(DOWNLOAD_PROFILES)
    build = src / "chrome" / "build"
    build.mkdir(parents=True, exist_ok=True)
    for target in TARGETS:
        (build / f"{target}.pgo.txt").write_text(name(target) + "\n")
    with open(src / ".gitignore", "a") as ignored:
        ignored.write("/chrome/build/pgo_profiles/\n/v8/tools/builtins-pgo/profiles/*\n")
    version = (browser / "chromium_version.txt").read_text().strip()
    lines = [f"version {version}\n"] + [line(target, name(target)) for target in TARGETS] + [line("v8", "x64.profile")]
    (browser / "optimization_profiles.txt").write_text("".join(lines))


def ninja(src, out):
    src, out = pathlib.Path(src), pathlib.Path(out)
    settings = (out / "args.gn").read_text().splitlines()
    lines = []
    if "chrome_pgo_phase = 2" in settings:
        if 'target_os = "win"' in settings:
            target = "win64"
        elif subprocess.run(["uname", "-s"], capture_output=True, text=True, check=True).stdout.strip() == "Darwin":
            target = "mac-arm"
        else:
            target = "linux"
        if not any(line.startswith("pgo_data_path = ") for line in settings):
            profile = (src / "chrome" / "build" / f"{target}.pgo.txt").read_text().strip()
            lines.append(f"cflags = -O2 -fprofile-use=../../chrome/build/pgo_profiles/{profile} -Wno-backend-plugin")
        if "v8_enable_builtins_optimization = false" not in settings:
            lines.append("args = --turbo-profiling-input ../../v8/tools/builtins-pgo/profiles/x64.profile --embedded_src gen/embedded.S")
    if os.environ.get("XRIO_TEST_NINJA"):
        lines.append(os.environ["XRIO_TEST_NINJA"])
    (out / "obj").mkdir(parents=True, exist_ok=True)
    (out / "obj" / "profiles.ninja").write_text("".join(line + "\n" for line in lines))
    build = out / "build.ninja"
    text = build.read_text() if build.exists() else ""
    if "subninja obj/profiles.ninja\n" not in text:
        build.write_text(text + "subninja obj/profiles.ninja\n")


def gn(bin):
    path = pathlib.Path(bin) / "gn"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(GN.format(profiles=shlex.quote(str(pathlib.Path(__file__).resolve()))))
    path.chmod(0o755)


if __name__ == "__main__":
    if sys.argv[1] == "ninja":
        ninja(*sys.argv[2:])
    elif sys.argv[1] == "gn":
        gn(*sys.argv[2:])
    else:
        main(*sys.argv[1:])
