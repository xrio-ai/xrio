# SPDX-License-Identifier: AGPL-3.0-only
"""Tests browser/tools/pack.py --signed for a Windows archive on files that
signtool signed, on the kind of runner the release's signing job uses.

Usage: test-signed-archive.py <unsigned> <signed> <other> <record>

UNSIGNED is a folder of stand-ins for the files signed-files.txt lists, as
make-stand-ins.ps1 makes them; SIGNED the same files as sign-files.ps1
signed them with the certificate of RECORD, made by new-test-certificate.ps1
for this run alone; and OTHER the same files signed with another such
certificate. It packs the stand-ins as pack.py packs a Windows build, gives
pack.py each folder of files as the release's job windows gives its own,
with Windows' tar from inside the folder, and checks that the archive is
packed with the files signed by RECORD's certificate, and refused with the
release's own record, infra/release/windows/certificate.txt, as the
release's list job runs it; with the files signed by the other
certificate; and with the unsigned files. Exits 1 on any failure.
"""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

# The workflow runs this script in isolated mode. Read the packer from the
# same checkout.
REPOSITORY = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPOSITORY / "browser/tools"))
import pack

INPUTS = "0123456789abcdef"
OTHER_FILES = {"locales/en-US.pak": b"locale", "resources.pak": b"resources"}


def unsigned_archive(stand_ins, scratch):
    """The archive pack() would write of a build whose PE files are the
    stand-ins in the folder STAND_INS, with a few files of another kind."""
    tree = scratch / "tree"
    modes = {}
    for path in sorted(stand_ins.iterdir()):
        target = tree / path.name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(path.read_bytes())
        modes[path.name] = pack.EXECUTABLE
    for name, data in OTHER_FILES.items():
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_bytes(data)
        modes[name] = pack.REGULAR
    build = pack.payload_identifier(INPUTS, tree, modes, {})
    said = {"version": "1.2.3.4", "build": build, "variant": "release", "inputs": INPUTS, "personaSchema": 1}
    (tree / pack.BUILD_FILE).write_text(json.dumps(said, indent=2) + "\n")
    modes[pack.BUILD_FILE] = pack.REGULAR
    archive = scratch / "unsigned.tar.xz"
    pack.write(archive, tree, modes, {})
    return archive


def windows_tar(folder, path):
    """A tar file of FOLDER as the release's job windows writes the one it
    gives, with Windows' own tar, from inside the folder."""
    tar = Path(os.environ["SystemRoot"]) / "System32/tar.exe"
    subprocess.run([str(tar), "-cf", str(path), "-C", str(folder), "."], check=True)
    return path


def main(arguments):
    if len(arguments) != 4:
        sys.exit("usage: test-signed-archive.py <unsigned> <signed> <other> <record>")
    unsigned, signed, other, record = (Path(argument) for argument in arguments)
    release_record = REPOSITORY / "infra/release/windows/certificate.txt"
    thumbprint = pack.read_certificate_record(record).sha1
    failures = 0

    def report(what, problem):
        nonlocal failures
        if problem is None:
            print(f"ok   {what}")
        else:
            failures += 1
            print(f"FAIL {what}: {problem}")

    with tempfile.TemporaryDirectory() as folder:
        scratch = Path(folder)
        archive = unsigned_archive(unsigned, scratch)
        tars = {name: windows_tar(files, scratch / f"{name}.tar") for name, files in
                (("signed", signed), ("other", other), ("unsigned", unsigned))}

        written = scratch / "signed.tar.xz"
        try:
            pack.pack_signed_windows(archive, tars["signed"], written, record)
            with tarfile.open(written, "r:xz") as tar:
                differ = [path.name for path in signed.iterdir() if tar.extractfile(path.name).read() != path.read_bytes()]
            report("packs the files signed by the record's certificate", f"it packed other bytes of {differ}" if differ else None)
        except pack.PackError as error:
            report("packs the files signed by the record's certificate", f"it was refused with: {error}")

        for what, tar, given, refusal in (
            ("refuses them with the release's own record", tars["signed"], release_record,
             f"it is signed by the certificate {thumbprint}, not "),
            ("refuses the files signed by another certificate", tars["other"], record, "it is signed by the certificate "),
            ("refuses the unsigned files", tars["unsigned"], record, "chrome.exe is not signed"),
        ):
            target = scratch / f"refused-{hashlib.sha256(what.encode()).hexdigest()[:8]}.tar.xz"
            try:
                pack.pack_signed_windows(archive, tar, target, given)
                report(what, "it was packed")
            except pack.PackError as error:
                report(what, None if refusal in str(error) and not target.exists() else f"it was refused with: {error}")
    if failures:
        print(f"{failures} failed")
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
