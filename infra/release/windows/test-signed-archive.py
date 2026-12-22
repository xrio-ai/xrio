# SPDX-License-Identifier: AGPL-3.0-only
"""Tests the function of browser/tools/pack.py that pack.py --signed runs
for a Windows archive, pack_signed_windows(), on files that signtool signed,
on the kind of runner the release's signing job uses.

Usage: test-signed-archive.py <unsigned> <signed> <other> <record> <other record>

UNSIGNED is a folder of stand-ins for the files signed-files.txt lists, as
make-stand-ins.ps1 makes them; SIGNED the same files as sign-files.ps1
signed them with the certificate of RECORD, and OTHER the same files signed
with the certificate of OTHER RECORD, both made by new-test-certificate.ps1
for this run alone. It packs the stand-ins as pack.py packs a Windows build,
gives pack.py each folder of files as the release's job windows gives its
own, with Windows' tar from inside the folder, and checks that each
certificate's record packs the files that certificate signed; that the
release's own record, infra/release/windows/certificate.txt, as the
release's list job runs it, refuses the files of each, naming its
certificate as their signer; that each record refuses the files the other
signed, naming the other; and that every record refuses the unsigned
files. Exits 1 on any failure.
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
    if len(arguments) != 5:
        sys.exit("usage: test-signed-archive.py <unsigned> <signed> <other> <record> <other record>")
    unsigned, signed, other, record, other_record = (Path(argument) for argument in arguments)
    release_record = REPOSITORY / "infra/release/windows/certificate.txt"
    records = {"signed": record, "other": other_record}
    thumbprints = {name: pack.read_certificate_record(path).sha1 for name, path in records.items()}
    if thumbprints["signed"] == thumbprints["other"]:
        sys.exit("the two records name one certificate")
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

        folders = {"signed": signed, "other": other}
        for name in records:
            what = f"the record of the certificate that signed the {name} files packs them"
            written = scratch / f"{name}.tar.xz"
            try:
                pack.pack_signed_windows(archive, tars[name], written, records[name])
                with tarfile.open(written, "r:xz") as tar:
                    differ = [path.name for path in folders[name].iterdir()
                              if tar.extractfile(path.name).read() != path.read_bytes()]
                report(what, f"it packed other bytes of {differ}" if differ else None)
            except pack.PackError as error:
                report(what, f"it was refused with: {error}")

        cases = [
            (f"the release's own record refuses the {name} files", tars[name], release_record,
             f"it is signed by the certificate {thumbprints[name]}, not {pack.read_certificate_record(release_record).sha1}")
            for name in records
        ] + [
            ("the first record refuses the files the other signed", tars["other"], record,
             f"it is signed by the certificate {thumbprints['other']}, not {thumbprints['signed']}"),
            ("the other record refuses the files the first signed", tars["signed"], other_record,
             f"it is signed by the certificate {thumbprints['signed']}, not {thumbprints['other']}"),
        ] + [
            (f"the {name} record refuses the unsigned files", tars["unsigned"], path, "chrome.exe is not signed")
            for name, path in (("first", record), ("other", other_record), ("release's", release_record))
        ]
        for what, tar, given, refusal in cases:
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
