# SPDX-License-Identifier: AGPL-3.0-only
"""Sign the macOS app of Xrio Browser with Chromium's own signing scripts,
and check every part's signature. sign-mac.sh runs it.

    sign-mac-app.py sign IDENTITY INPUT OUTPUT
    sign-mac-app.py check ad-hoc INPUT SIGNED
    sign-mac-app.py check developer-id --team TEAM INPUT SIGNED
    sign-mac-app.py staple INPUT SIGNED
    sign-mac-app.py executable APP

INPUT is the folder the build's archive unpacks to: the app, and beside it
the packaging folder the build writes for it, `<product> Packaging`, which
holds Chromium's signing scripts, chrome/installer/mac/signing/ as the build
configured them, and the entitlements files they sign with. The parts, their
options and their order are those scripts', so those of the Chromium version
the app was built from.

The archive is data to this script, never code: sign-mac.sh runs it while the
signing keychain is unlocked, and code the archive carried could otherwise
sign anything with it. So each script is held to the SHA-256 that
mac-signing-scripts.txt records for it at the Chromium version Xrio Browser
is built from, and copied, from the bytes that were checked, into a folder
of this run's that alone is put on Python's path; any other file in the
scripts' folder refuses the run. The one script the build writes,
build_props_config.py, which gives the product's name, version and bundle
identifier and three of the build's settings, is not read at all: the
module it would be is defined here, from the app's own Info.plist and from
the settings Xrio Browser's builds have. A Chromium update that changes a
script refuses the release until the record is read again, as one that
changes an entitlement does.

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
  gives. An ad-hoc signature, a rehearsal's, signs so that the app still
  launches and the browser's checks can run on it: it leaves `library` and
  `restrict` out of each part's options, and adds to each part signed with
  the hardened runtime the one entitlement of
  mac-rehearsal-entitlements.plist, disable-library-validation, which only
  an ad-hoc signature reads. Library validation lets a process load only
  code signed with its own Team ID, and an ad-hoc signature has none; the
  hardened runtime applies it whatever the options say; and with
  `restrict` but no library validation, the loader refuses the path the
  app loads its framework by. So a rehearsal does not show library
  validation or `restrict`, which a signature with the Developer ID first
  meets. And Gatekeeper's assessment is left to sign-mac.sh, after the
  ticket is stapled: before then it refuses every signature;
- it checks each part's signature, as check does, and with a certificate
  each Mach-O file's, but for the Team ID, which check-mac-archive.sh
  developer-id gives check once the release is drafted.

check reads each part's signature in SIGNED back, as sign signed it in the
mode given, and refuses one whose options are not the ones Chromium's list
gives it, less `library` and `restrict` in an ad-hoc signature; whose
entitlements are not exactly those mac-entitlements.txt gives its file, or
none for a part with none, with disable-library-validation added in an
ad-hoc signature to each part with the hardened runtime; an ad-hoc one with
a secure timestamp; and, with the Developer ID, one not made by a Developer
ID Application certificate or without a secure timestamp. With the
Developer ID it says by name a part that carries disable-library-validation
or get-task-allow, which lets another process attach to it, and a part that
lacks an option Chromium's list gives it. With the Developer ID it also
takes TEAM, the Team ID of the certificate the release signs with, and
refuses a part that names another team, or none. And since a list of
parts can miss a file, with the Developer ID it reads every Mach-O file in
the app, by the first four bytes of each, and refuses one that is not
signed, carries disable-library-validation or get-task-allow, or names
another team. A part that is not signed at all is refused by name.

staple staples the notarization ticket to the app in SIGNED, as signed
above, and to each app inside it, innermost first, as Chromium's pipeline
does after notarizing.

executable prints the path of APP's executable, the file in Contents/MacOS
its Info.plist names, and refuses a name that is missing, empty, holds a
separator, or is `.` or `..`, and a file that is not there or is a link.
check, with the Developer ID, reads each app part's executable by the same
rule, and check-mac-archive.sh takes the path it prints.
"""

import argparse
import asyncio
import copy
import hashlib
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import types
from pathlib import Path
from types import SimpleNamespace

RECORD = Path(__file__).with_name("mac-entitlements.txt")
SCRIPTS = Path(__file__).with_name("mac-signing-scripts.txt")
REHEARSAL = Path(__file__).with_name("mac-rehearsal-entitlements.plist")
DISABLE_LIBRARY_VALIDATION = "com.apple.security.cs.disable-library-validation"
# What a signature with the Developer ID never carries.
NEVER = [DISABLE_LIBRARY_VALIDATION, "com.apple.security.get-task-allow"]
# codesign's name for each of Chromium's option names, as `codesign
# --display` lists a signature's flags.
FLAG_NAMES = {"kill": "kill", "library": "library-validation", "restrict": "restrict", "runtime": "runtime"}
# The first four bytes of a Mach-O file, thin of either word size in either
# byte order, or universal with 32-bit or 64-bit offsets.
MACH_O = {
    bytes.fromhex(magic)
    for magic in ("feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca")
}


class Refused(Exception):
    pass


def one_of(folder, suffix, what):
    """The one entry of FOLDER whose name ends with SUFFIX, a folder."""
    found = [entry for entry in folder.iterdir() if entry.name.endswith(suffix)]
    if len(found) != 1 or not found[0].is_dir() or found[0].is_symlink():
        raise Refused(f"{folder} holds {len(found)} entries named {what}, not one folder")
    return found[0]


def recorded_scripts():
    """mac-signing-scripts.txt, as each script's SHA-256 by its name."""
    recorded = {}
    for number, line in enumerate(SCRIPTS.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        fields = line.split()
        if len(fields) != 2 or not re.fullmatch(r"[0-9a-f]{64}", fields[0]) or not re.fullmatch(r"[a-z_]+\.py", fields[1]):
            raise Refused(f"{SCRIPTS.name}:{number} is not a SHA-256 and a script's name")
        recorded[fields[1]] = fields[0]
    return recorded


def checked_copy(packaging, into):
    """Copies Chromium's signing scripts from PACKAGING's signing/ into INTO's,
    each from the bytes held to its recorded SHA-256."""
    scripts = packaging / "signing"
    recorded = recorded_scripts()
    found = {entry.name for entry in scripts.iterdir()} - {"build_props_config.py"}
    if found != set(recorded):
        raise Refused(
            f"{scripts} holds {sorted(found - set(recorded))} beyond the scripts {SCRIPTS.name} records, "
            f"and lacks {sorted(set(recorded) - found)}"
        )
    (into / "signing").mkdir()
    for name, sha256 in sorted(recorded.items()):
        if (scripts / name).is_symlink() or not (scripts / name).is_file():
            raise Refused(f"{scripts / name} is not a file")
        text = (scripts / name).read_bytes()
        if hashlib.sha256(text).hexdigest() != sha256:
            raise Refused(f"{scripts / name} is not the script {SCRIPTS.name} records: its SHA-256 differs")
        (into / "signing" / name).write_bytes(text)


def chromium_of(input_folder, into):
    """Chromium's signing modules, imported from the checked copy of INPUT's
    scripts made in INTO, with the build's config defined from INPUT's app."""
    packaging = one_of(input_folder, " Packaging", "'<product> Packaging'")
    app = one_of(input_folder, ".app", "'<product>.app'")
    with open(app / "Contents" / "Info.plist", "rb") as file:
        info = plistlib.load(file)
    app_version, app_bundle = info.get("CFBundleShortVersionString"), info.get("CFBundleIdentifier")
    if not isinstance(app_version, str) or not isinstance(app_bundle, str):
        raise Refused(f"{app.name}'s Info.plist gives no version and bundle identifier")
    checked_copy(packaging, into)
    sys.path.insert(0, str(into))
    from signing import config

    class BuildPropsCodeSignConfig(config.CodeSignConfig):
        """What build_props_config.py gives, for a build of Xrio Browser: not
        Google Chrome's, with no updater, and with ANGLE linked in, so with
        no libEGL.dylib or libGLESv2.dylib to sign, as the GN arguments in
        browser/args leave them: they do not set use_static_angle, whose
        default is true (ui/gl/features.gni)."""

        @staticmethod
        def is_chrome_branded():
            return False

        enable_updater = False
        use_static_angle = True
        app_product = product = app.name.removesuffix(".app")
        version = app_version
        base_bundle_id = app_bundle

    built = types.ModuleType("signing.build_props_config")
    built.BuildPropsCodeSignConfig = BuildPropsCodeSignConfig
    sys.modules["signing.build_props_config"] = built
    from signing import config_factory, invoker, model, notarize, parts, pipeline, signing

    return SimpleNamespace(
        config_factory=config_factory, invoker=invoker, model=model, notarize=notarize, parts=parts,
        pipeline=pipeline, signing=signing, packaging=packaging,
    )


def rehearsal_options(chromium, options):
    """OPTIONS less `library` and `restrict`, which an ad-hoc signature's app
    cannot launch with."""
    if not options:
        return options
    left_out = chromium.model.CodeSignOptions.LIBRARY_VALIDATION | chromium.model.CodeSignOptions.RESTRICT
    return options & ~left_out


def rehearsal_entitlements():
    """mac-rehearsal-entitlements.plist's one entitlement, read only by an
    ad-hoc signature."""
    with open(REHEARSAL, "rb") as file:
        granted = granted_of(plistlib.load(file), REHEARSAL.name)
    if granted != {DISABLE_LIBRARY_VALIDATION}:
        raise Refused(f"{REHEARSAL.name} grants {sorted(granted)}, not {DISABLE_LIBRARY_VALIDATION} alone")
    return granted


def hardened(chromium, options):
    return bool(options) and bool(options & chromium.model.CodeSignOptions.HARDENED_RUNTIME)


def config_of(chromium, identity, scratch):
    """The config of Chromium's build, as its pipeline signs with it here, an
    ad-hoc signature writing the entitlements it signs with into SCRATCH."""
    model = chromium.model
    base = chromium.config_factory.get_class()
    ad_hoc = identity == "-"
    added = rehearsal_entitlements() if ad_hoc else set()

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
                product.options = rehearsal_options(chromium, product.options)
                if hardened(chromium, product.options):
                    granted = set()
                    if product.entitlements:
                        with open(Path(path) / product.entitlements, "rb") as file:
                            granted = granted_of(plistlib.load(file), product.entitlements)
                    written = Path(tempfile.mkstemp(suffix=".plist", dir=scratch)[1])
                    written.write_bytes(plistlib.dumps(dict.fromkeys(sorted(granted | added), True)))
                    product.entitlements = str(written)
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


def granted_of(entitlements, where):
    """The entitlements ENTITLEMENTS grants, refused where one is granted as
    anything but true: a plist's integer 1 equals True in Python."""
    if not all(value is True for value in entitlements.values()):
        raise Refused(f"{where} grants an entitlement as something other than true: {entitlements}")
    return set(entitlements)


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
            granted = granted_of(plistlib.load(file), name)
        if granted != record[name]:
            raise Refused(f"{name} grants {sorted(granted)}, not {sorted(record[name])} as {RECORD.name} records")


def signature_of(path):
    """What `codesign --display` says of PATH's signature, and its entitlements."""
    details = subprocess.run(
        ["codesign", "--display", "--verbose=2", str(path)], capture_output=True, text=True, check=True
    ).stderr
    shown = subprocess.run(
        ["codesign", "--display", "--entitlements", "-", "--xml", str(path)], capture_output=True, check=True
    ).stdout
    return details, plistlib.loads(shown) if shown.strip() else {}


def team_of(details):
    """The Team ID `codesign --display` names in DETAILS, `not set` for an
    ad-hoc signature, or None when it names none."""
    found = re.search(r"^TeamIdentifier=(.*)$", details, re.MULTILINE)
    return found.group(1) if found else None


def mach_o_files(app):
    """Every Mach-O file in APP, links not followed, in a stable order."""
    for path in sorted(app.rglob("*")):
        if path.is_file() and not path.is_symlink():
            with open(path, "rb") as file:
                if file.read(4) in MACH_O:
                    yield path


def executable_name(app):
    """The name APP's Info.plist gives its executable, a file in
    Contents/MacOS: refused where it gives none, or one that is empty,
    holds a separator, or is `.` or `..`, which would name a folder or a
    file outside Contents/MacOS. The one reader of that name, for this
    script and for check-mac-archive.sh, so that both hold it to one rule."""
    info = app / "Contents" / "Info.plist"
    with open(info, "rb") as file:
        name = plistlib.load(file).get("CFBundleExecutable")
    if not isinstance(name, str):
        raise Refused(f"{info} names no executable")
    if name in ("", ".", "..") or "/" in name:
        raise Refused(f"{info} names the executable {name!r}, not a file's name in Contents/MacOS")
    return name


def executable(app):
    """APP's executable, as executable_name() names it, refused where
    Contents/MacOS holds no file of that name, or a link by it, which could
    lead to a file elsewhere in the app and so keep that file from the
    check of every Mach-O file as the app's own."""
    found = app / "Contents" / "MacOS" / executable_name(app)
    if found.is_symlink():
        raise Refused(f"{app}'s executable {found.name} is a link, not a file")
    if not found.is_file():
        raise Refused(f"{app} holds no executable {found.name}")
    return found


def main_executable(path):
    """The file whose signature is the signature of the part at PATH: the
    file itself; an app's executable, as executable() gives it, refused
    where executable() refuses it; or a framework's binary, None where it
    has none."""
    if path.is_file():
        return path.resolve()
    if (path / "Contents" / "Info.plist").is_file():
        return executable(path).resolve()
    found = path / path.stem if path.suffix == ".framework" else None
    return found.resolve() if found is not None and found.is_file() else None


def check_every_mach_o(root, app_dir, team, read):
    """Problems of every Mach-O file in ROOT's app, signed with a
    certificate, but those in READ, the parts' own files, whose problems
    the check of each part has named already, so that a refusal names each
    problem once: unsigned, carrying an entitlement a signature with the
    Developer ID never carries, or, with TEAM, naming another team. A list
    of parts can miss a file; this reads every other one."""
    problems = []
    for path in mach_o_files(root / app_dir):
        if path.resolve() in read:
            continue
        name = path.relative_to(root)
        try:
            details, entitlements = signature_of(path)
        except subprocess.CalledProcessError:
            problems.append(f"{name} is not signed")
            continue
        for never in NEVER:
            if never in entitlements:
                problems.append(f"{name} carries {never}, which a signature with the Developer ID never does")
        if team is not None and (named := team_of(details)) != team:
            problems.append(f"{name} names the team {named}, not {team}")
    return problems


def check_signatures(chromium, config, root, ad_hoc, team=None):
    """Each part's signature in ROOT, the folder that holds the signed app,
    refused where it is not what sign signs it with; with a certificate,
    also each Mach-O file in the app, as check_every_mach_o() says; with
    TEAM, also each part that does not name that team."""
    record = read_record()
    added = rehearsal_entitlements() if ad_hoc else set()
    products = {**chromium.parts.get_parts(config), "libffmpeg.dylib": media_library(chromium, config)}
    problems = []
    for name, part in products.items():
        try:
            details, entitlements = signature_of(root / part.path)
        except subprocess.CalledProcessError:
            problems.append(f"{name} is not signed")
            continue
        flags = re.search(r"^CodeDirectory .*\bflags=0x[0-9a-f]+\(([^)]*)\)", details, re.MULTILINE)
        shown = set(flags.group(1).split(",")) - {"none"} if flags else None
        options = rehearsal_options(chromium, part.options) if ad_hoc else part.options
        flagged = {FLAG_NAMES[option] for option in options.to_comma_delimited_string().split(",")} if options else set()
        if ad_hoc:
            flagged.add("adhoc")
        if shown is None:
            problems.append(f"{name}'s signature lists no options")
        elif shown != flagged:
            lacking = sorted(flagged - shown)
            if lacking and not ad_hoc:
                problems.append(f"{name} lacks the options {lacking} Chromium's list gives it")
            problems.append(f"{name} is signed with the options {sorted(shown)}, not {sorted(flagged)}")
        expected = record[part.entitlements] if part.entitlements else set()
        if hardened(chromium, options):
            expected = expected | added
        try:
            granted = granted_of(entitlements, name)
        except Refused as refusal:
            problems.append(str(refusal))
        else:
            for never in NEVER:
                if never in granted and not ad_hoc:
                    problems.append(f"{name} carries {never}, which a signature with the Developer ID never does")
            if granted != expected:
                problems.append(f"{name} holds the entitlements {sorted(granted)}, not {sorted(expected)}")
        if not ad_hoc and not re.search(r"^Authority=Developer ID Application: ", details, re.MULTILINE):
            problems.append(f"{name} is not signed by a Developer ID Application certificate")
        timestamped = re.search(r"^Timestamp=", details, re.MULTILINE) is not None
        if timestamped == ad_hoc:
            problems.append(f"{name}'s signature has {'a' if ad_hoc else 'no'} secure timestamp")
        if team is not None and (named := team_of(details)) != team:
            problems.append(f"{name} names the team {named}, not {team}")
    if not ad_hoc:
        read = set()
        for part in products.values():
            try:
                read.add(main_executable(root / part.path))
            except Refused as refusal:
                problems.append(str(refusal))
        problems += check_every_mach_o(root, config.app_dir, team, read - {None})
    if problems:
        raise Refused("; ".join(problems))
    print(f"sign-mac-app.py: {len(products)} parts signed {'ad hoc' if ad_hoc else 'with the Developer ID'}, as recorded")


def sign(identity, input_folder, output, scripts):
    if output.exists() or output.is_symlink():
        raise Refused(f"{output} exists already: name a new folder")
    chromium = chromium_of(input_folder, scripts)
    config = config_of(chromium, identity, scripts)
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


# The identity of a config that signs nothing, which gives the parts' paths
# alone: not "-", so that it reads no rehearsal's entitlement.
NO_IDENTITY = "none"


def check(mode, team, input_folder, signed, scripts):
    ad_hoc = mode == "ad-hoc"
    if ad_hoc and team is not None:
        raise Refused("check ad-hoc takes no --team: an ad-hoc signature names no team")
    if not ad_hoc and not re.fullmatch(r"[A-Z0-9]{10}", team or ""):
        raise Refused("check developer-id needs --team, the certificate's Team ID of ten capitals and digits")
    chromium = chromium_of(input_folder, scripts)
    config = config_of(chromium, "-" if ad_hoc else NO_IDENTITY, scripts)
    check_signatures(chromium, config, signed, ad_hoc, team)


def staple(input_folder, signed, scripts):
    chromium = chromium_of(input_folder, scripts)
    config = config_of(chromium, NO_IDENTITY, scripts)
    paths = chromium.model.Paths(str(input_folder), str(signed), str(signed))
    chromium.notarize.staple_bundled_parts(chromium.parts.get_parts(config).values(), paths)


def main():
    parser = argparse.ArgumentParser(description="Sign the macOS app with Chromium's signing scripts.")
    commands = parser.add_subparsers(dest="command", required=True)
    signing = commands.add_parser("sign")
    signing.add_argument("identity")
    signing.add_argument("input", type=Path)
    signing.add_argument("output", type=Path)
    checking = commands.add_parser("check")
    checking.add_argument("mode", choices=["ad-hoc", "developer-id"])
    checking.add_argument("--team")
    checking.add_argument("input", type=Path)
    checking.add_argument("signed", type=Path)
    stapling = commands.add_parser("staple")
    stapling.add_argument("input", type=Path)
    stapling.add_argument("signed", type=Path)
    naming = commands.add_parser("executable")
    naming.add_argument("app", type=Path)
    arguments = parser.parse_args()
    try:
        # It reads the Info.plist and Contents/MacOS alone, so it needs
        # neither the Python that Chromium's scripts need nor a folder for
        # them.
        if arguments.command == "executable":
            print(executable(arguments.app.absolute()))
            return
        # Chromium's pipeline runs its signing in an asyncio.TaskGroup, which Python has from 3.11 on.
        if sys.version_info < (3, 11):
            raise Refused(f"Chromium's signing scripts need Python 3.11 or later, and this is {sys.version.split()[0]}")
        with tempfile.TemporaryDirectory(prefix="sign-mac-scripts-") as scripts:
            if arguments.command == "sign":
                if not re.fullmatch(r"-|[0-9A-F]{40}", arguments.identity):
                    raise Refused(f"{arguments.identity} is neither - nor a certificate's SHA-1 in capitals")
                sign(arguments.identity, arguments.input.resolve(), arguments.output.absolute(), Path(scripts))
            elif arguments.command == "check":
                check(arguments.mode, arguments.team, arguments.input.resolve(), arguments.signed.resolve(), Path(scripts))
            else:
                staple(arguments.input.resolve(), arguments.signed.resolve(), Path(scripts))
    except Refused as refusal:
        print(f"sign-mac-app.py: {refusal}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
