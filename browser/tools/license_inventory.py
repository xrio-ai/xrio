# SPDX-License-Identifier: AGPL-3.0-only
"""Check the license evidence of a browser release against reviewed findings."""

from dataclasses import dataclass
import hashlib
import json
from pathlib import PurePosixPath
import posixpath
import re
import subprocess

from source_inputs import ANGLE_METAL_CACHE, MANIFEST, SOURCE_FILES, digest_file


class InventoryError(Exception):
    """An inventory could not be read, or requires review."""


METADATA_NAMES = ("README.chromium", "README.angle", "README.crashpad", "README.pdfium", "README.v8")
NOT_CONTENT = {
    ".bat", ".cmake", ".gn", ".gni", ".gyp", ".gypi", ".md", ".mk", ".ninja", ".pl", ".profdata",
    ".py", ".pyl", ".sh", ".toml", ".yml", ".yaml",
}
TEXT_CONTENT = {
    ".asm", ".c", ".cc", ".cpp", ".css", ".cxx", ".defs", ".h", ".hh", ".hpp", ".html", ".idl",
    ".hxx", ".inc", ".js", ".m", ".mm", ".rs", ".s", ".svg", ".ts", ".xml",
}
COPYRIGHT_TEXT = (
    (r"Apple Public Source License(?: Version)?[, ]+2\.0", "APSL-2.0"),
    (r"Mozilla Public License(?: Version)?[, ]+1\.1", "MPL-1.1"),
    (r"Mozilla Public License(?: Version)?[, ]+(?:v\. )?2\.0", "MPL-2.0"),
    (r"Microsoft Public License", "MS-PL"),
    (r"Common Development and Distribution License", "CDDL"),
    (r"Common Public License", "CPL"),
    (r"Eclipse Public License", "EPL"),
)
# Legacy names here are the terms Chromium lists for shipped code. See the
# FSF license list and the component license texts for the compatibility reading.
COMPATIBLE = frozenset("""
    0bsd agpl-3.0-only agpl-3.0-or-later apache-2.0 apache-with-llvm-exception
    bsd-2-clause bsd-3-clause bsd-3-clause-clear bsd-source-code bsl-1.0 cc0-1.0
    fft2d ftl getopt hpnd hpnd-sell-variant icu ijg isc jsoncpp libc++ libtiff
    lgpl-2.0 lgpl-2.0-only lgpl-2.0-or-later lgpl-2.1 lgpl-2.1-only lgpl-2.1-or-later
    lgpl-3.0-only lgpl-3.0-or-later lzma-sdk-9.22 mit mit-0 mit-modern-variant
    mpl-2.0 naist-2003 ncsa pffft
    public-domain-md5 public-domain-ftglue sgi-b-2.0 spl-sqrt-floor sunpro
    unicode-3.0 unicode-dfs-2015 unicode-dfs-2016 unicode-tou unicode_org unlicense x11 zlib
    alliance-for-open-media-patent bsd-3-clause-clear-with-alliance-for-open-media-patent
    opus-patent-bsd-3-clause webm-project-patent bcrypt-solar-designer spencer-86
    blessing dtoa licenseref-public-domain-spandsp licenseref-takuya-ooura
    gpl-2.0-or-later gpl-2.0+ gpl-3.0 gpl-3.0-only gpl-3.0-or-later
    gpl-2.0-with-autoconf-exception
""".lower().split()) | {"bsd", "public domain", "apache 2.0", "http://www.unicode.org/copyright.html"}
SPDX_HEADER = re.compile(
    r"(?m)^\s*(?://+|/\*+|\*|#|;|<!--)\s*SPDX-License-Identifier:\s*(.+?)(?:\s*(?:\*/|-->)|$)"
)
MD_DIVIDER = re.compile(r"(?m)^-{20} DEPENDENCY DIVIDER -{20}$")
MOZILLA_ALTERNATIVE = re.compile(
    r"(?:alternatively, the contents of this file may be used under the terms of"
    r".{0,200}GNU (?:Lesser )?General Public License Version (?:2 or later|2\.1 or later)"
    r"|under the terms of the GNU Lesser General Public License as published by the Free Software Foundation;"
    r" either version 2\.1 of the License, or \(at your option\) any later version)", re.I,
)
MAC_BUNDLE_PREFIX = re.compile(r"^Chromium\.app/Contents/Frameworks/")
MAC_HELPER_PREFIX = re.compile(r"^Chromium Framework\.framework/Versions/[^/]+/Helpers/")
MAC_POLICY_PREFIX = "Chromium.app/Contents/Resources/org.chromium.Chromium.manifest/"
MAC_MIG_INPUT = re.compile(r"^sdk/xcode_links/[^/]+/usr/include/mach/([a-z_]+)\.defs$")
MAC_MIG_OUTPUT = "gen/third_party/crashpad/crashpad/util/mach/"
RUST_ROOT = PurePosixPath("third_party/rust")
RUST_VENDOR = RUST_ROOT / "chromium_crates_io/vendor"
WINDOWS_CRT = {"libcmt.lib", "libvcruntime.lib", "libucrt.lib"}
DXC_METADATA = PurePosixPath("third_party/dawn/third_party/directx-shader-compiler/README.chromium")
HUNSPELL = PurePosixPath("third_party/hunspell/README.chromium")
WIDEVINE_DECLARATIONS = PurePosixPath("third_party/widevine/README.chromium")
MOZILLA_ALTERNATIVE_METADATA = {
    PurePosixPath("url/third_party/mozilla/README.chromium"),
    PurePosixPath("net/third_party/mozilla_security_manager/README.chromium"),
    PurePosixPath("third_party/isimpledom/README.chromium"),
}


@dataclass(frozen=True)
class Finding:
    """License and provenance requiring review, with a representative input."""

    component: str
    license: str
    evidence: str
    path: str


class CapturedCheckout:
    """Read licenses from the immutable trees that supplied the build inputs."""

    def __init__(self, root, captured_files, trees):
        self.root = root
        self.captured_files = captured_files
        self.trees = {PurePosixPath(name): tree for name, tree in trees.items()}
        self.metadata = set()
        for directory, tree in self.trees.items():
            listed = subprocess.check_output(
                ["git", "ls-tree", "-r", "-z", "--name-only", tree], cwd=root / directory,
            )
            for name in listed.decode("utf-8", errors="surrogateescape").split("\0"):
                path = PurePosixPath(name)
                if path.name in METADATA_NAMES:
                    self.metadata.add(directory / path)

    def contents(self, path, *, optional=False):
        """Read one file as committed, choosing the repository closest to it."""
        directory = next(parent for parent in path.parents if parent in self.trees)
        tree = self.trees[directory]
        relative = path.relative_to(directory).as_posix()
        result = subprocess.run(["git", "show", f"{tree}:{relative}"], cwd=self.root / directory,
                                capture_output=True)
        if result.returncode and not optional:
            raise InventoryError(f"no captured source for {path}")
        return result.stdout if result.returncode == 0 else None

    def source_prefix(self, name, expected):
        """Hash a build input before reading its license, with a Git fallback."""
        for path in (self.captured_files / name, self.root / name):
            if not path.is_file():
                continue
            digest = hashlib.sha256()
            with path.open("rb") as file:
                prefix = file.read(8192)
                digest.update(prefix)
                for block in iter(lambda: file.read(1 << 20), b""):
                    digest.update(block)
            if digest.hexdigest() == expected:
                return prefix
        recorded = self.contents(PurePosixPath(name), optional=True)
        if recorded is None or hashlib.sha256(recorded).hexdigest() != expected:
            raise InventoryError(f"license input differs from the build capture: {name}")
        return recorded[:8192]


@dataclass(frozen=True)
class Metadata:
    """One component in Chromium's license metadata."""

    name: str
    license: str
    evidence: str
    shipped: bool


def compatible(expression):
    """Resolve explicit alternatives and treat comma-separated terms as cumulative."""
    tokens = [part.strip() for part in re.split(r"(\bAND\b|\bOR\b|,|[()])", expression) if part.strip()]
    values, operators = [], []
    precedence = {"(": 0, "OR": 1, "AND": 2, ",": 2}

    def reduce_operator():
        right, left = values.pop(), values.pop()
        values.append((left or right) if operators.pop() == "OR" else (left and right))

    expects_license = True
    for token in tokens:
        if token == "(" and expects_license:
            operators.append(token)
        elif token == ")" and not expects_license:
            while operators and operators[-1] != "(":
                reduce_operator()
            if not operators:
                return False
            operators.pop()
        elif token in ("AND", "OR", ",") and not expects_license:
            while operators and precedence[operators[-1]] >= precedence[token]:
                reduce_operator()
            operators.append(token)
            expects_license = True
        elif token not in (*precedence, ")") and expects_license:
            values.append(token.lower() in COMPATIBLE or token == "Apache-2.0 WITH LLVM-exception")
            expects_license = False
        else:
            return False
    if expects_license or "(" in operators:
        return False
    while operators:
        reduce_operator()
    return values == [True]


def read_capture(out, platform, record):
    """Bind the source paths and platform to the same build pack.py read."""
    capture = json.loads((out / MANIFEST).read_text(encoding="utf-8"))
    if not (
        isinstance(capture, dict)
        and capture.get("target") == platform
        and capture.get("chromeBuild") == hashlib.sha256(record).hexdigest()
        and capture.get("args") == (out / "args.gn").read_text(encoding="utf-8")
        and isinstance(capture.get("files"), dict) and capture["files"]
        and isinstance(capture.get("fetched", {}), dict) and isinstance(capture.get("tools"), dict)
        and isinstance(capture.get("repositories"), dict)
        and f"source {capture['repositories'].get('.')}".encode() in record.splitlines()
        and isinstance(capture.get("trees"), dict) and capture["trees"].keys() == capture["repositories"].keys()
    ):
        raise InventoryError("missing or mismatched source capture")
    for name, tree in capture["trees"].items():
        path = PurePosixPath(name)
        if (path.is_absolute() or ".." in path.parts or path.as_posix() != name
                or not isinstance(tree, str) or not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", tree)):
            raise InventoryError(f"invalid repository in source capture: {name}")
    for name, digest in capture["files"].items():
        path = PurePosixPath(name)
        if (path.is_absolute() or ".." in path.parts or path.as_posix() != name or name == "."
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)):
            raise InventoryError(f"invalid source capture entry: {name}")
    return capture


def nearest_metadata(checkout, directory, cache):
    """Find the most specific upstream metadata without repeatedly walking parents."""
    if directory not in cache:
        cache[directory] = next(
            (directory / name for name in METADATA_NAMES if directory / name in checkout.metadata), None
        )
        if cache[directory] is None and directory != PurePosixPath("."):
            cache[directory] = nearest_metadata(checkout, directory.parent, cache)
    return cache[directory]


def metadata_terms(checkout, path):
    """Read the terms and named license files for each distinct metadata entry."""
    text = checkout.contents(path).decode("utf-8", errors="replace")
    terms = []
    for entry in MD_DIVIDER.split(text):
        fields = dict(re.findall(r"(?mi)^\s*(Name|License|License File|Shipped(?: in Chromium)?): +([^\r\n]+)", entry))
        values = {key.lower(): value.strip() for key, value in fields.items()}
        if not values:
            continue
        shipped = values.get("shipped in chromium", values.get("shipped", "yes")).lower() != "no"
        license = values.get("license", "Unknown license")
        if path == HUNSPELL and license == "MPL-1.1":
            # Chromium's shorthand omits the alternatives that upstream grants
            # to its whole library, including headers with no individual terms.
            readme = checkout.contents(path.parent / "README.md")
            grant = checkout.contents(path.parent / "license.hunspell")
            if (b"licensed under LGPL/GPL/MPL tri-license" in readme
                    and "LGPL-2.1-or-later" in header_terms(leading_comment(grant))):
                license = "MPL-1.1 OR LGPL-2.1-or-later"
        texts = []
        license_paths = values.get("license file", "") if not compatible(license) or path == DXC_METADATA else ""
        for name in license_paths.split(","):
            name = name.strip()
            if not name or name == "NOT_SHIPPED":
                continue
            location = PurePosixPath(posixpath.normpath(name[2:] if name.startswith("//") else str(path.parent / name)))
            if not location.is_absolute() and ".." not in location.parts:
                contents = checkout.contents(location, optional=True)
                if contents is not None:
                    texts.append(contents)
        # Versions and copyright updates in README.chromium are independent of its terms.
        evidence = hashlib.sha256(b"\0".join([license.encode(), *texts])).hexdigest()
        terms.append(Metadata(values.get("name", path.parent.name), license, evidence, shipped))
    return terms


def header_terms(header):
    """Read declared SPDX and older license headers on their own source files."""
    if expressions := SPDX_HEADER.findall(header):
        return sorted({expression.strip().rstrip(".") for expression in expressions})
    joined = re.sub(r"\n\s*(?:\*|//)\s*", " ", header)
    if re.search(r"Incompatible With Secondary Licenses", joined, re.I):
        return ["MPL-2.0 without secondary-license permission"]
    terms = [term for pattern, term in COPYRIGHT_TEXT if re.search(pattern, joined, re.I)]
    if MOZILLA_ALTERNATIVE.search(joined):
        terms = [term for term in terms if term != "MPL-1.1"] + ["LGPL-2.1-or-later"]
    if not terms and "Use of this source code is governed by a BSD-style license" in header:
        terms = ["BSD-3-Clause"]
    return terms


def source_findings(checkout, inputs, copied_digests):
    """Use captured graph inputs to select metadata and file-level terms."""
    directories, metadata = {}, {}
    findings = {}
    for name, digest in sorted(inputs.items()):
        path = PurePosixPath(name)
        if (path.suffix.lower() in NOT_CONTENT or path.name in (*METADATA_NAMES, "BUILD")
                or re.match(r"^(LICENSE|NOTICE|COPYING)(\.|$)", path.name, re.I)):
            continue
        origin = nearest_metadata(checkout, path.parent, directories)
        if path.is_relative_to(RUST_VENDOR):
            # gnrt writes the metadata beside the crate's GN target, outside its sources.
            crate, _, epoch = path.relative_to(RUST_VENDOR).parts[0].rpartition("-")
            origin = RUST_ROOT / crate.replace("-", "_") / epoch / "README.chromium"
        if origin not in metadata:
            metadata[origin] = metadata_terms(checkout, origin) if origin else []
        declared = metadata[origin]
        copied = digest in copied_digests
        if declared and not copied and not any(row.shipped for row in declared):
            # A host generator's executable stays on the build machine. Bytes
            # copied into the payload are checked even when its metadata says no.
            continue
        prefix = checkout.source_prefix(name, digest)
        header = leading_comment(prefix) if path.suffix.lower() in TEXT_CONTENT else ""
        terms = header_terms(header)
        evidence = hashlib.sha256(header.encode()).hexdigest()
        candidates = [(name, term, evidence) for term in terms if not compatible(term)]
        # These declarations describe a mixture with known per-file grants.
        # Only a file that actually carries one supersedes the broad metadata.
        own_grant = (terms and all(map(compatible, terms)) and (
            origin in MOZILLA_ALTERNATIVE_METADATA or (
                origin == WIDEVINE_DECLARATIONS and path.name == "widevine_cdm_common.h"
            )
        ))
        if not own_grant:
            candidates.extend(
                (f"{origin.parent}: {row.name}", row.license, row.evidence) for row in declared
                if (row.shipped or copied) and not compatible(row.license)
            )
        for key in candidates:
            findings.setdefault(key, Finding(*key, name))
    return list(findings.values())


def leading_comment(contents):
    """Read opening comments, including those after an XML declaration."""
    text = contents.decode("utf-8-sig", errors="replace").lstrip()
    text = re.sub(r"^<\?xml[^?]*\?>", "", text)
    return re.match(r"(?:\s+|//[^\n]*|[;#][^\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->)*", text)[0]


def file_terms(path):
    """Read the license in the opening comment of a copyrightable input."""
    with path.open("rb") as file:
        return header_terms(leading_comment(file.read(8192)))


def built_targets(src, out):
    """Read actual Ninja target names to check provenance of archive members."""
    siso = src / "third_party/siso/cipd/siso"
    result = subprocess.run(
        [str(siso), "query", "targets", "-all", "-C", str(out.relative_to(src))],
        cwd=src, capture_output=True, text=True, check=True,
    )
    targets = dict(line.rsplit(": ", 1) for line in result.stdout.splitlines() if ": " in line)
    if not targets:
        raise InventoryError("Siso lists no build targets")
    return targets


def asset_findings(out, capture, paths, targets, packed_digests):
    """Check packed paths that need separate asset or toolchain provenance."""
    findings = []
    empty = hashlib.sha256(b"").hexdigest()
    tool_inputs = {
        digest: path for details in capture["tools"].values() for path, digest in details["files"].items()
        if digest != empty
    }
    for name, source in sorted(paths.items()):
        digest = packed_digests[name]
        if origin := tool_inputs.get(digest):
            # A Ninja output can be a byte-for-byte copy of closed SDK code.
            findings.append(Finding(name, "Copied toolchain asset, terms unclear", digest, origin))
            continue
        # The font set is independently pinned and verified by the packer.
        if source in targets or name.startswith("xrio_fonts/"):
            continue
        if capture["target"] == "mac":
            copied = MAC_BUNDLE_PREFIX.sub("", source)
            helper = MAC_HELPER_PREFIX.sub("", copied)
            policy = source.removeprefix("Chromium.app/Contents/Resources/") if source.startswith(MAC_POLICY_PREFIX) else source
            # The outer app copies the completed framework and policy bundles.
            # Ninja names the leaf outputs by their paths before that copy.
            if any(candidate in targets and (out / candidate).is_file()
                   and digest_file(out / source) == digest_file(out / candidate)
                   for candidate in {copied, helper, policy} - {source}):
                continue
        license = "No build target for packed asset"
        findings.append(Finding(name, license, digest, name))
    for name, asset in capture.get("fetched", {}).items():
        if not (
            isinstance(asset, dict) and isinstance(asset.get("sha256"), str)
            and re.fullmatch("[0-9a-f]{64}", asset["sha256"])
        ):
            raise InventoryError(f"invalid fetched asset record: {name}")
        if name == ANGLE_METAL_CACHE:
            packed_cache = {
                digest for member, digest in packed_digests.items()
                if PurePosixPath(member).name == PurePosixPath(name).name
            }
            if not packed_cache:
                continue
            if packed_cache != {asset["sha256"]}:
                raise InventoryError(f"packed asset differs from the captured input: {name}")
        license = "Precompiled shader cache, terms unclear" if name == ANGLE_METAL_CACHE else "Fetched asset, terms unclear"
        findings.append(Finding(name, license, asset["sha256"], name))
    if capture["target"] == "win" and "chrome.dll" in paths and not re.search(
        r"(?m)^\s*is_component_build\s*=\s*true\s*$", capture["args"]
    ):
        libraries = capture["tools"].get("Windows toolchain", {}).get("files", {})
        crt = {name: digest for name, digest in libraries.items()
               if PurePosixPath(name).name.lower() in WINDOWS_CRT and "/enclave/" not in name.lower()}
        if {PurePosixPath(name).name.lower() for name in crt} != WINDOWS_CRT:
            raise InventoryError("no evidence of the statically linked Windows C runtime")
        evidence = hashlib.sha256(json.dumps(crt, sort_keys=True).encode()).hexdigest()
        findings.append(Finding("Microsoft C runtime", "Microsoft redistribution terms", evidence, "chrome.dll"))
    if capture["target"] == "mac":
        for name in sorted(targets):
            match = MAC_MIG_INPUT.fullmatch(name)
            if not match or not (out / f"{MAC_MIG_OUTPUT}{match[1]}Server.c").is_file():
                continue
            for license in file_terms(out / name):
                if not compatible(license):
                    findings.append(Finding(f"Crashpad SDK input {match[1]}.defs", license, digest_file(out / name), name))
    return findings


def shipped_compiler(checkout, paths, inputs, targets):
    """Record which terms govern the Windows archive's source-built DXC."""
    if "dxcompiler.dll" not in paths:
        return []
    directory = f"{DXC_METADATA.parent}/src/"
    if targets.get(paths["dxcompiler.dll"]) != "solink" or not any(
        name.startswith(directory) and PurePosixPath(name).suffix == ".cpp" for name in inputs
    ):
        raise InventoryError("dxcompiler.dll has no captured DirectX Shader Compiler source")
    entries = metadata_terms(checkout, DXC_METADATA)
    if len(entries) != 1 or not compatible(entries[0].license):
        raise InventoryError("dxcompiler.dll has no single compatible license declaration")
    return [Finding(entries[0].name, entries[0].license, entries[0].evidence, "dxcompiler.dll")]


def inventory(src, out, platform, record, paths):
    """List the findings and required declarations for the selected payload."""
    try:
        capture = read_capture(out, platform, record)
        targets = built_targets(src, out)
        checkout = CapturedCheckout(src, out / SOURCE_FILES, capture["trees"])
        inputs = capture["files"]
        packed = {name: digest_file(out / path) for name, path in paths.items()}
        findings = source_findings(checkout, inputs, set(packed.values()))
        findings.extend(asset_findings(out, capture, paths, targets, packed))
        declarations = shipped_compiler(checkout, paths, inputs, targets)
        return sorted(findings, key=lambda item: (item.component, item.license, item.path)), declarations
    except (KeyError, TypeError, OSError, ValueError, subprocess.CalledProcessError) as error:
        raise InventoryError(f"cannot read license evidence: {error}") from None


def check_inventory(repo, platform, findings, declarations):
    """Refuse an unreviewed component or a change to its evidenced terms."""
    try:
        path = repo / f"browser/license-inventory/{platform}.json"
        reviewed = json.loads(path.read_text(encoding="utf-8"))
        if not (isinstance(reviewed, dict) and reviewed.get("platform") == platform
                and isinstance(reviewed.get("findings"), list) and isinstance(reviewed.get("declarations", []), list)):
            raise InventoryError(f"{platform}: wrong reviewed inventory")
        accepted = set()
        for row in reviewed["findings"]:
            component, license, evidence = (row[key] for key in ("component", "license", "evidence"))
            if (not all(isinstance(value, str) and value for value in (component, license, evidence))
                    or not re.fullmatch("[0-9a-f]{64}", evidence)
                    or row["proposal"] not in ("remove", "permission")):
                raise InventoryError(f"{platform}: invalid reviewed finding")
            if row["proposal"] == "permission" and not (
                row.get("status") in ("pending-counsel", "approved")
                and isinstance(row.get("counselEntry"), str) and re.fullmatch(r"[a-z][a-z0-9-]+", row["counselEntry"])
            ):
                raise InventoryError(f"{platform}: missing counsel status or entry for {component}")
            entry = (component, license, evidence)
            if entry in accepted:
                raise InventoryError(f"{platform}: repeated reviewed finding for {component}")
            accepted.add(entry)
        recorded = [Finding(**row) for row in reviewed.get("declarations", [])]
        if any(item not in recorded for item in declarations):
            raise InventoryError(f"{platform}: packed component license declarations changed: {declarations}")
    except (KeyError, TypeError, OSError, ValueError) as error:
        raise InventoryError(f"{platform}: cannot read reviewed inventory: {error}") from None
    new = [f"{item.license}: {item.path} ({item.evidence})" for item in findings
           if (item.component, item.license, item.evidence) not in accepted]
    if new:
        raise InventoryError(f"{platform}: unreviewed license findings:\n" + "\n".join(new))
