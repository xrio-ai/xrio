# SPDX-License-Identifier: AGPL-3.0-only
"""Resolve installed Ubuntu sources against source index records."""

import io
import random
import unittest

from ubuntu_source import SourceError, checksums, installed_packages, resolve_sources


def source_index(package, version, directory):
    return io.StringIO(
        f"Package: {package}\nVersion: {version}\nDirectory: {directory}\n"
        "Checksums-Sha256:\n "
        + "f" * 64
        + f" 123 {package}_1.dsc\n\n"
    )


class UbuntuSources(unittest.TestCase):
    def test_selects_the_exact_older_source_and_records_its_snapshot(self):
        required = {("example", "1")}
        indexes = [
            (("20261203T000000Z", "noble", "main"), source_index("example", "2", "pool/main/e/example")),
            (("20261123T000000Z", "noble", "main"), source_index("example", "1", "pool/main/e/example")),
        ]
        selected = resolve_sources(required, indexes)
        self.assertEqual(selected[("example", "1")]["snapshot"], "20261123T000000Z")
        self.assertEqual(selected[("example", "1")]["directory"], "pool/main/e/example")

    def test_refuses_when_no_snapshot_serves_the_exact_version(self):
        indexes = [
            (("20261203T000000Z", "noble", "main"), source_index("example", "2", "pool/main/e/example")),
            (("20261123T000000Z", "noble", "main"), source_index("example", "0.9", "pool/main/e/example")),
        ]
        with self.assertRaisesRegex(SourceError, "example=1"):
            resolve_sources({("example", "1")}, indexes)

    def test_uses_the_source_package_and_source_version_of_installed_binaries(self):
        for architecture in ["all", "amd64", "i386"]:
            for source in ["Source: an-upstream (1:4.2-1)\n", ""]:
                with self.subTest(architecture=architecture, source=source):
                    status = (
                        f"Package: a-binary\nStatus: install ok installed\nArchitecture: {architecture}\n"
                        f"Version: 1:4.2-1+b1\n{source}\n"
                        "Package: removed\nStatus: deinstall ok config-files\nVersion: 1\n\n"
                    )
                    expected = ["an-upstream", "1:4.2-1"] if source else ["a-binary", "1:4.2-1+b1"]
                    self.assertEqual(
                        installed_packages(io.StringIO(status)),
                        [["a-binary", architecture, "1:4.2-1+b1", *expected]],
                    )

    def test_control_fields_are_order_independent_and_duplicates_are_refused(self):
        generator = random.Random(1926)
        for _ in range(64):
            name = f"binary-{generator.randrange(100_000)}"
            architecture = generator.choice(["amd64", "i386", "all"])
            version = f"1:{generator.randrange(100)}.{generator.randrange(100)}+bin"
            source = f"source-{generator.randrange(100_000)}"
            source_version = f"{generator.randrange(1, 100)}.0~rc1"
            fields = [
                f"Package: {name}", f"Architecture: {architecture}", f"Version: {version}",
                f"Source: {source} ({source_version})", "Status: install ok installed",
                "Description: one line\n continuation",
            ]
            generator.shuffle(fields)
            status = "\n".join(fields)
            self.assertEqual(
                installed_packages(io.StringIO(status + "\n\n")),
                [[name, architecture, version, source, source_version]],
            )
            with self.assertRaisesRegex(SourceError, "invalid control field"):
                installed_packages(io.StringIO(status + f"\nPackage: {name}\n"))

    def test_checksum_records_round_trip_and_reject_invalid_tokens(self):
        generator = random.Random(1927)
        for _ in range(64):
            checksum = f"{generator.getrandbits(256):064x}"
            length = generator.randrange(1, 1_000_000)
            name = f"package_{generator.randrange(100_000)}.tar.xz"
            self.assertEqual(checksums(f"  {checksum}\t{length} {name}\n"), {name: [checksum, length]})
            bad = generator.choice([
                f"{checksum[1:]} {length} {name}", f"{checksum} -{length} {name}",
                f"{checksum} {length} ../{name}", f"{checksum} {length} {name} extra",
            ])
            with self.assertRaisesRegex(SourceError, "invalid SHA-256 record"):
                checksums(bad)


if __name__ == "__main__":
    unittest.main()
