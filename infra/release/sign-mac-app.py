# SPDX-License-Identifier: AGPL-3.0-only
"""Sign the macOS app of Xrio Browser with Chromium's own signing scripts,
and check every part's signature. sign-mac.sh runs it.

    sign-mac-app.py sign IDENTITY INPUT OUTPUT
    sign-mac-app.py staple INPUT SIGNED

INPUT is the folder the build's archive unpacks to: the app, and beside it
the packaging folder the build writes for it, `<product> Packaging`, which
holds Chromium's signing scripts, chrome/installer/mac/signing/ as the build
configured them, and the entitlements files they sign with. They are
imported from there, so that the parts, their options and their order are
those of the Chromium version the app was built from.

sign signs the app with IDENTITY, the SHA-1 of a certificate in a keychain
codesign searches, or `-` for an ad-hoc signature, and moves it into
OUTPUT, a folder that must not exist. It refuses first when the
entitlements files the scripts name differ from mac-entitlements.txt, and
when the build is Google Chrome's or holds Chromium's updater, whose parts
and entitlements the record does not cover. Then:
- it signs libffmpeg.dylib, Xrio's separate media library, which Chromium's
  list of parts does not name, as that list signs its other libraries: no
  options and no entitlements. It signs it in INPUT, before Chromium's
  pipeline copies the app, so that the framework's seal covers it;
- it runs Chromium's pipeline as sign_chrome.py does with
  --disable-packaging and --notarize none, with three changes. Whether a
  signature asks Apple's timestamp server for a secure timestamp is set
  here: every signature made with a certificate asks for one, which
  Apple's notary service requires, and no ad-hoc one does, so that a
  rehearsal sends nothing anywhere. Chromium's codesign call asks for one
  whenever the config it is given notarizes, which the config its
  pipeline makes for each distribution always says, whatever --notarize
  gives. An ad-hoc signature leaves library validation out of each
  part's options, since it lets a process load only code signed with its
  own Team ID, which an ad-hoc signature has none of, so that the app
  would not load its own framework. And Gatekeeper's assessment is left to
  sign-mac.sh, after the ticket is stapled: before then it refuses every
  signature;
- it reads each part's signature back, and refuses one whose options are
  not the ones Chromium's list gives it, less library validation in an
  ad-hoc signature; whose entitlements are not exactly those the record
  gives its file, or any for a part with none; an ad-hoc one with a secure
  timestamp; and, with a certificate, one not made by a Developer ID
  Application certificate or without a secure timestamp.

staple staples the notarization ticket to the app in SIGNED, as signed
above, and to each app inside it, innermost first, as Chromium's pipeline
does after notarizing.
"""

import argparse
import asyncio
import copy
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

RECORD = Path(__file__).with_name("mac-entitlements.txt")
# codesign's name for each of Chromium's option names, as `codesign
# --display` lists a signature's flags.
FLAG_NAMES = {"kill": "kill", "library": "library-validation", "restrict": "restrict", "runtime": "runtime"}


class Refused(Exception):
    pass


def chromium_of(input_folder):
    """Chromium's signing modules, imported from INPUT's packaging folder."""
    found = [entry for entry in input_folder.iterdir() if entry.is_dir() and entry.name.endswith(" Packaging")]
    if len(found) != 1:
        raise Refused(f"{input_folder} holds {len(found)} folders named '<product> Packaging', not one")
    sys.path.insert(0, str(found[0]))
    from signing import config_factory, invoker, model, notarize, parts, pipeline, signing

    return SimpleNamespace(
        config_factory=config_factory, invoker=invoker, model=model, notarize=notarize, parts=parts,
        pipeline=pipeline, signing=signing, packaging=found[0],
    )


def ad_hoc_options(chromium, options):
    """OPTIONS less library validation, which an ad-hoc signature cannot meet."""
    if not options:
        return options
    return options & ~chromium.model.CodeSignOptions.LIBRARY_VALIDATION


def config_of(chromium, identity):
    """The config of Chromium's build, as its pipeline signs with it here."""
    model = chromium.model
    base = chromium.config_factory.get_class()
    ad_hoc = identity == "-"

    class Timestamping:
        """A view of a config that says whether Chromium's codesign call asks
        for a secure timestamp, which it does when the config notarizes."""

        notarize = model.NotarizeAndStapleLevel.NONE if ad_hoc else model.NotarizeAndStapleLevel.WAIT_NOSTAPLE

        def __init__(self, config):
            self._config = config

        def __getattr__(self, name):
            return getattr(self._config, name)

    class Signer(chromium.signing.Invoker):
        def __init__(self):
            pass

        def codesign(self, config, product, path):
            if ad_hoc:
                product = copy.copy(product)
                product.options = ad_hoc_options(chromium, product.options)
            super().codesign(Timestamping(config), product, path)

    class Invoker(chromium.invoker.Interface):
        def __init__(self, config):
            self._signer = Signer()

        @property
        def signer(self):
            return self._signer

    class Config(base):
        @property
        def run_spctl_assess(self):
            return False

    if base.is_chrome_branded():
        raise Refused("the build is Google Chrome's, whose parts and entitlements mac-entitlements.txt does not cover")
    config = Config(invoker=Invoker, identity=identity, notarize=model.NotarizeAndStapleLevel.NONE)
    if config.enable_updater:
        raise Refused("the build holds Chromium's updater, whose helper mac-entitlements.txt does not cover")
    return config


def media_library(chromium, config):
    return chromium.model.CodeSignedProduct(
        f"{config.framework_dir}/Libraries/libffmpeg.dylib",
        "libffmpeg",
        verify_options=chromium.model.VerifyOptions.DEEP | chromium.model.VerifyOptions.STRICT,
    )


def read_record():
    """mac-entitlements.txt, as each file's set of entitlements."""
    granted = {}
    for number, line in enumerate(RECORD.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        fields = line.split()
        if len(fields) != 2:
            raise Refused(f"{RECORD.name}:{number} is not a file's name and one entitlement")
        granted.setdefault(fields[0], set()).add(fields[1])
    return granted


def check_entitlements_files(chromium, config, packaging):
    """Refuses when the entitlements files the parts name differ from the record."""
    record = read_record()
    named = {part.entitlements for part in chromium.parts.get_parts(config).values() if part.entitlements}
    if named != set(record):
        raise Refused(
            f"Chromium's parts name the entitlements files {sorted(named)}, and {RECORD.name} {sorted(record)}"
        )
    for name in sorted(named):
        with open(packaging / name, "rb") as file:
            granted = plistlib.load(file)
        expected = dict.fromkeys(record[name], True)
        if granted != expected:
            raise Refused(f"{name} grants {granted}, not {expected} as {RECORD.name} records")


def signature_of(path):
    """What `codesign --display` says of PATH's signature, and its entitlements."""
    details = subprocess.run(
        ["codesign", "--display", "--verbose=2", str(path)], capture_output=True, text=True, check=True
    ).stderr
    shown = subprocess.run(
        ["codesign", "--display", "--entitlements", "-", "--xml", str(path)], capture_output=True, check=True
    ).stdout
    return details, plistlib.loads(shown) if shown.strip() else {}


def check_signatures(chromium, config, root, ad_hoc):
    """Each part's signature in ROOT, the folder that holds the signed app,
    refused where it is not what sign signs it with."""
    record = read_record()
    products = {**chromium.parts.get_parts(config), "libffmpeg.dylib": media_library(chromium, config)}
    problems = []
    for name, part in products.items():
        details, entitlements = signature_of(root / part.path)
        flags = re.search(r"^CodeDirectory .*\bflags=0x[0-9a-f]+\(([^)]*)\)", details, re.MULTILINE)
        shown = set(flags.group(1).split(",")) - {"none"} if flags else None
        options = ad_hoc_options(chromium, part.options) if ad_hoc else part.options
        expected = {FLAG_NAMES[option] for option in options.to_comma_delimited_string().split(",")} if options else set()
        if ad_hoc:
            expected.add("adhoc")
        if shown != expected:
            problems.append(f"{name} is signed with the options {shown}, not {expected}")
        granted = dict.fromkeys(record[part.entitlements], True) if part.entitlements else {}
        if entitlements != granted:
            problems.append(f"{name} holds the entitlements {entitlements}, not {granted}")
        if not ad_hoc and not re.search(r"^Authority=Developer ID Application: ", details, re.MULTILINE):
            problems.append(f"{name} is not signed by a Developer ID Application certificate")
        timestamped = re.search(r"^Timestamp=", details, re.MULTILINE) is not None
        if timestamped == ad_hoc:
            problems.append(f"{name}'s signature has {'a' if ad_hoc else 'no'} secure timestamp")
    if problems:
        raise Refused("; ".join(problems))
    print(f"sign-mac-app.py: {len(products)} parts signed {'ad hoc' if ad_hoc else 'with the Developer ID'}, as recorded")


def sign(identity, input_folder, output):
    if output.exists() or output.is_symlink():
        raise Refused(f"{output} exists already: name a new folder")
    chromium = chromium_of(input_folder)
    config = config_of(chromium, identity)
    check_entitlements_files(chromium, config, chromium.packaging)
    library = media_library(chromium, config)
    if not (input_folder / library.path).is_file():
        raise Refused(f"{input_folder} holds no {library.path}")
    config.invoker.signer.codesign(config, library, str(input_folder))
    staging = Path(tempfile.mkdtemp(prefix="sign-mac-app-"))
    try:
        asyncio.run(
            chromium.pipeline.sign_all(chromium.model.Paths(str(input_folder), str(staging), None), config,
                                       disable_packaging=True)
        )
        signed = list(staging.glob(f"*/{config.app_dir}"))
        if len(signed) != 1:
            raise Refused(f"Chromium's pipeline left {len(signed)} signed apps, not one")
        output.mkdir()
        shutil.move(str(signed[0]), str(output / config.app_dir))
    finally:
        shutil.rmtree(staging)
    check_signatures(chromium, config, output, identity == "-")


def staple(input_folder, signed):
    chromium = chromium_of(input_folder)
    # The identity is not used: the config gives the parts' paths alone here.
    config = config_of(chromium, "-")
    paths = chromium.model.Paths(str(input_folder), str(signed), str(signed))
    chromium.notarize.staple_bundled_parts(chromium.parts.get_parts(config).values(), paths)


def main():
    parser = argparse.ArgumentParser(description="Sign the macOS app with Chromium's signing scripts.")
    commands = parser.add_subparsers(dest="command", required=True)
    signing = commands.add_parser("sign")
    signing.add_argument("identity")
    signing.add_argument("input", type=Path)
    signing.add_argument("output", type=Path)
    stapling = commands.add_parser("staple")
    stapling.add_argument("input", type=Path)
    stapling.add_argument("signed", type=Path)
    arguments = parser.parse_args()
    try:
        if arguments.command == "sign":
            if not re.fullmatch(r"-|[0-9A-F]{40}", arguments.identity):
                raise Refused(f"{arguments.identity} is neither - nor a certificate's SHA-1 in capitals")
            sign(arguments.identity, arguments.input.resolve(), arguments.output.absolute())
        else:
            staple(arguments.input.resolve(), arguments.signed.resolve())
    except Refused as refusal:
        print(f"sign-mac-app.py: {refusal}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
