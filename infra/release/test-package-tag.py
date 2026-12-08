# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the stable package tag grammar over generated versions."""

import itertools
import unittest

from package_tag import parse_package_tag


class PackageTagTest(unittest.TestCase):
    def test_canonical_versions_and_leading_zeros(self):
        for components in itertools.product(map(str, (0, 1, 9, 10, 123456789)), repeat=3):
            version = ".".join(components)
            with self.subTest(version=version):
                self.assertEqual(parse_package_tag(f"v{version}"), version)
                for index in range(len(components)):
                    padded = list(components)
                    padded[index] = "0" + padded[index]
                    self.assertIsNone(parse_package_tag("v" + ".".join(padded)))
                for suffix in ("\n", " ", "-rc.1", "+build"):
                    self.assertIsNone(parse_package_tag(f"v{version}{suffix}"))


if __name__ == "__main__":
    unittest.main()
