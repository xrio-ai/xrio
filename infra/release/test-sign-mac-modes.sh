#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks, on Linux, as CI runs it, how sign-mac-app.py signs in each mode
# and what its check refuses, against stand-ins: for codesign, which keeps each
# signature's options, entitlements and timestamp, and shows them back as
# `codesign --display` does; and for Chromium's signing package, of the
# interfaces sign-mac-app.py uses, signing a small list of parts in the
# order Chromium's does, with a config for the distribution that asks for
# notarization, as Chromium's makes it. Its scripts are recorded in a record
# of the test's own beside a copy of sign-mac-app.py. test-sign-mac-app.sh
# runs Chromium's real package and codesign, on a Mac.
#
# It holds that a rehearsal's ad-hoc signature leaves `library` and
# `restrict` out, adds mac-rehearsal-entitlements.plist's entitlement to
# each part with the hardened runtime and takes no timestamp; that a
# signature with an identity keeps every option, adds nothing and takes a
# timestamp, and signs with the rehearsal's file unreadable, which an
# ad-hoc signature then cannot; and that check developer-id refuses, by
# name, a part that carries disable-library-validation or get-task-allow,
# or lacks an option of Chromium's list, or whose signature grants an
# entitlement as the integer 1; that it takes the Team ID, which ad-hoc
# refuses, and refuses a part that is not signed or names another team, and
# a Mach-O file outside Chromium's list that is not signed, names another
# team or carries either entitlement above, naming each problem of a part
# once, and an app whose Info.plist names its executable by no plain name:
# none, an empty one, `.`, `..`, or one holding a separator, or whose
# executable is not there or is a link; and that sign
# with a certificate, with no Team ID, refuses such a Mach-O file unsigned or
# carrying either entitlement. Then, with stand-ins for uname, xcrun and
# spctl as well, that check-mac-archive.sh reads the ticket and Gatekeeper's
# assessment after the signatures in developer-id alone, and refuses an app
# either refuses, or whose executable its Info.plist names by no plain name,
# by the same rule, or Contents/MacOS does not hold or holds as a link,
# printing no executable.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
# Readable again, so that the folder can be removed.
trap 'chmod -R u+rw "$work" 2>/dev/null; rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}

identity=0123456789ABCDEF0123456789ABCDEF01234567
# The Team ID the stand-in's signatures with an identity name.
team=ABCDE12345
dlv=com.apple.security.cs.disable-library-validation
mkdir -p "$work/script" "$work/bin" "$work/stand-ins/signing"
cp "$here/sign-mac-app.py" "$here/check-mac-archive.sh" "$here/mac-entitlements.txt" "$here/mac-rehearsal-entitlements.plist" \
  "$work/script/"

# codesign: --sign keeps the signature by the part's path from the app on;
# --display shows it.
cat >"$work/bin/codesign" <<'EOF'
#!/usr/bin/env python3
import json, os, plistlib, sys
arguments = sys.argv[1:]
store = os.environ["FAKE_SIGNATURES"]
signatures = json.load(open(store)) if os.path.exists(store) else {}
part = arguments[-1][arguments[-1].index("Chromium.app"):]
if not os.path.exists(arguments[-1]):
    sys.exit(arguments[-1] + ": No such file or directory")
if "--sign" in arguments:
    options = arguments[arguments.index("--options") + 1].split(",") if "--options" in arguments else []
    flags = sorted({"library": "library-validation"}.get(option, option) for option in options)
    if arguments[arguments.index("--sign") + 1] == "-":
        flags.append("adhoc")
    entitlements = {}
    if "--entitlements" in arguments:
        with open(arguments[arguments.index("--entitlements") + 1], "rb") as file:
            entitlements = plistlib.load(file)
    team = "not set" if "adhoc" in flags else os.environ.get("FAKE_TEAM", "ABCDE12345")
    signatures[part] = {"flags": flags, "entitlements": entitlements, "timestamp": "--timestamp" in arguments, "team": team}
    json.dump(signatures, open(store, "w"))
elif "--display" in arguments:
    signature = signatures.get(part)
    if signature is None:
        sys.exit(part + ": code object is not signed at all")
    if "--entitlements" in arguments:
        if signature["entitlements"]:
            sys.stdout.buffer.write(plistlib.dumps(signature["entitlements"]))
    else:
        sys.stderr.write("CodeDirectory v=20500 size=1 flags=0x0(%s) hashes=1\n" % (",".join(signature["flags"]) or "none"))
        if "adhoc" not in signature["flags"]:
            sys.stderr.write("Authority=Developer ID Application: Stand In (%s)\n" % signature["team"])
        sys.stderr.write("TeamIdentifier=%s\n" % signature["team"])
        if signature["timestamp"]:
            sys.stderr.write("Timestamp=Dec 5, 2026 at 12:00:00\n")
EOF
chmod +x "$work/bin/codesign"

# Chromium's signing package, of what sign-mac-app.py uses.
cat >"$work/stand-ins/signing/__init__.py" <<'EOF'
EOF
cat >"$work/stand-ins/signing/model.py" <<'EOF'
import enum, os


class CodeSignOptions(enum.Flag):
    RESTRICT = enum.auto()
    LIBRARY_VALIDATION = enum.auto()
    HARDENED_RUNTIME = enum.auto()
    KILL = enum.auto()
    FULL_HARDENED_RUNTIME_OPTIONS = RESTRICT | LIBRARY_VALIDATION | HARDENED_RUNTIME | KILL

    def to_comma_delimited_string(self):
        names = {
            CodeSignOptions.RESTRICT: "restrict",
            CodeSignOptions.LIBRARY_VALIDATION: "library",
            CodeSignOptions.HARDENED_RUNTIME: "runtime",
            CodeSignOptions.KILL: "kill",
        }
        return ",".join(sorted(name for flag, name in names.items() if flag & self))


class VerifyOptions(enum.Flag):
    DEEP = enum.auto()
    STRICT = enum.auto()


class NotarizeAndStapleLevel(enum.Enum):
    NONE = 0
    WAIT_NOSTAPLE = 1
    STAPLE = 2

    def should_notarize(self):
        return self != NotarizeAndStapleLevel.NONE


class CodeSignedProduct:
    def __init__(self, path, identifier, options=None, entitlements=None, verify_options=None):
        self.path, self.identifier, self.options = path, identifier, options
        self.entitlements, self.verify_options = entitlements, verify_options


class Paths:
    def __init__(self, input, output, work):
        self.input, self.output, self.work = input, output, work
EOF
cat >"$work/stand-ins/signing/config.py" <<'EOF'
class CodeSignConfig:
    def __init__(self, invoker=None, identity=None, notarize=None):
        self._identity, self._notarize = identity, notarize
        self._invoker = invoker(self) if callable(invoker) else invoker

    identity = property(lambda self: self._identity)
    notarize = property(lambda self: self._notarize)
    invoker = property(lambda self: self._invoker)
    app_dir = property(lambda self: self.app_product + ".app")
    framework_dir = property(lambda self: self.app_dir + "/Contents/Frameworks/" + self.product + " Framework.framework")
EOF
cat >"$work/stand-ins/signing/chromium_config.py" <<'EOF'
from signing.build_props_config import BuildPropsCodeSignConfig


class ChromiumCodeSignConfig(BuildPropsCodeSignConfig):
    pass
EOF
cat >"$work/stand-ins/signing/config_factory.py" <<'EOF'
def get_class():
    from signing.chromium_config import ChromiumCodeSignConfig
    return ChromiumCodeSignConfig
EOF
cat >"$work/stand-ins/signing/invoker.py" <<'EOF'
class Base:
    pass


class Interface(Base):
    @property
    def signer(self):
        raise NotImplementedError("signer")
EOF
cat >"$work/stand-ins/signing/signing.py" <<'EOF'
import os, subprocess
from signing import invoker


class Invoker(invoker.Base):
    def codesign(self, config, product, path):
        command = ["codesign", "--sign", config.identity]
        if config.notarize.should_notarize():
            command.append("--timestamp")
        if product.options:
            command += ["--options", product.options.to_comma_delimited_string()]
        if product.entitlements:
            command += ["--entitlements", os.path.join(path, product.entitlements)]
        command.append(os.path.join(path, product.path))
        subprocess.check_call(command)
EOF
cat >"$work/stand-ins/signing/parts.py" <<'EOF'
from signing.model import CodeSignOptions, CodeSignedProduct

hardened = CodeSignOptions.RESTRICT | CodeSignOptions.KILL | CodeSignOptions.HARDENED_RUNTIME


def get_parts(config):
    helpers = config.framework_dir + "/Helpers/" + config.product
    return {
        "app": CodeSignedProduct(config.app_dir, "app", CodeSignOptions.FULL_HARDENED_RUNTIME_OPTIONS, "app-entitlements.plist"),
        "framework": CodeSignedProduct(config.framework_dir, "framework"),
        "helper-app": CodeSignedProduct(helpers + " Helper.app", "helper", CodeSignOptions.FULL_HARDENED_RUNTIME_OPTIONS),
        "helper-renderer-app": CodeSignedProduct(helpers + " Helper (Renderer).app", "renderer", hardened, "helper-renderer-entitlements.plist"),
        "helper-gpu-app": CodeSignedProduct(helpers + " Helper (GPU).app", "gpu", hardened, "helper-gpu-entitlements.plist"),
        "libvulkan.dylib": CodeSignedProduct(config.framework_dir + "/Libraries/libvulkan.dylib", "libvulkan"),
        # As Chromium's list names ANGLE's libraries, for a build that does
        # not link ANGLE in.
        **({} if config.use_static_angle else {
            name: CodeSignedProduct(config.framework_dir + "/Libraries/" + name, name)
            for name in ("libEGL.dylib", "libGLESv2.dylib")
        }),
    }
EOF
cat >"$work/stand-ins/signing/pipeline.py" <<'EOF'
import os, shutil
from signing import model, parts


async def sign_all(paths, config, disable_packaging=False):
    dest = os.path.join(paths.output, "stable")
    os.makedirs(dest)
    shutil.copytree(os.path.join(paths.input, config.app_dir), os.path.join(dest, config.app_dir), symlinks=True)
    found = parts.get_parts(config)
    for part in found.values():
        if part.entitlements:
            shutil.copy(os.path.join(paths.input, config.product + " Packaging", part.entitlements), dest)
    # As Chromium's pipeline does, with a config for the distribution made
    # without notarize, which then asks for stapling.
    signing = type(config)(invoker=config.invoker, identity=config.identity, notarize=model.NotarizeAndStapleLevel.STAPLE)
    for name, part in found.items():
        if name not in ("app", "framework"):
            config.invoker.signer.codesign(signing, part, dest)
    config.invoker.signer.codesign(signing, found["framework"], dest)
    config.invoker.signer.codesign(signing, found["app"], dest)
EOF
cat >"$work/stand-ins/signing/notarize.py" <<'EOF'
def staple_bundled_parts(parts, paths):
    pass
EOF
{
  echo "# The stand-ins' SHA-256s."
  for file in "$work/stand-ins/signing"/*.py; do
    sum=$(sha256sum "$file")
    echo "${sum%% *} ${file##*/}"
  done
} >"$work/script/mac-signing-scripts.txt"

# The input, with the parts the stand-in list names, the entitlements files
# as mac-entitlements.txt records them, and the stand-in package.
input=$work/input
framework="$input/Chromium.app/Contents/Frameworks/Chromium Framework.framework"
mkdir -p "$framework/Helpers" "$framework/Libraries" "$input/Chromium Packaging" "$input/Chromium.app/Contents/MacOS"
# The app's executable, by the name its Info.plist gives below.
echo executable >"$input/Chromium.app/Contents/MacOS/Chromium"
for part in "Helpers/Chromium Helper.app" "Helpers/Chromium Helper (Renderer).app" "Helpers/Chromium Helper (GPU).app" \
  Libraries/libvulkan.dylib Libraries/libffmpeg.dylib; do
  echo part >"$framework/$part"
done
# One part a Mach-O file, which the check of every Mach-O file also reaches,
# so that a problem of that part is shown named once.
printf '\xcf\xfa\xed\xfe' >"$framework/Libraries/libvulkan.dylib"
cp -R "$work/stand-ins/signing" "$input/Chromium Packaging/"
python3 -I -c '
import plistlib, sys
folder, record = sys.argv[1:]
plistlib.dump({"CFBundleShortVersionString": "156.0.8078.80", "CFBundleIdentifier": "org.chromium.Chromium",
               "CFBundleExecutable": "Chromium"}, open(folder + "/Chromium.app/Contents/Info.plist", "wb"))
granted = {}
for line in open(record):
    if line.strip() and not line.startswith("#"):
        name, entitlement = line.split()
        granted.setdefault(name, {})[entitlement] = True
for name, entitlements in granted.items():
    plistlib.dump(entitlements, open(folder + "/Chromium Packaging/" + name, "wb"))
' "$input" "$here/mac-entitlements.txt"

run() { # <sign-mac-app.py's arguments>
  PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json python3 -I "$work/script/sign-mac-app.py" "$@" \
    >"$work/stdout" 2>"$work/stderr"
}
passes() { # <the case> <sign-mac-app.py's arguments>
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}
refused() { # <what the refusal says> <the case> <sign-mac-app.py's arguments>
  if run "${@:3}"; then fail "Not refused: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}
# Fails unless the last refusal names <problem> exactly once.
named_once() { # <problem> <the case>
  local count
  count=$(grep -oF -- "$1" "$work/stderr" | wc -l)
  ((count == 1)) || {
    cat "$work/stderr" >&2
    fail "The refusal names \"$1\" $count times, not once: $2"
  }
}
# Whether the part <part>, by its path from the app on, is signed with the
# flags <flags>, the entitlements <entitlements> and a timestamp or none.
signed_as() { # <the case> <part> <flags> <entitlements> <true|false>
  python3 -I -c '
import json, sys
store, part, flags, entitlements, timestamp = sys.argv[1:]
signature = json.load(open(store))[part]
shown = (",".join(signature["flags"]), " ".join(sorted(signature["entitlements"])), str(signature["timestamp"]).lower())
sys.exit(0 if shown == (flags, entitlements, timestamp) else "signed as " + repr(shown))
' "$work/signatures.json" "$2" "$3" "$4" "$5" || fail "$1: $2"
}
# Gives the Info.plist at <plist> the executable <name>, or none for --none.
name_executable() { # <plist> <name or --none>
  python3 -I -c '
import plistlib, sys
path, name = sys.argv[1:]
plist = plistlib.load(open(path, "rb"))
if name == "--none":
    del plist["CFBundleExecutable"]
else:
    plist["CFBundleExecutable"] = name
plistlib.dump(plist, open(path, "wb"))
' "$1" "$2"
}
helper="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Helpers/Chromium Helper.app"
gpu="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Helpers/Chromium Helper (GPU).app"
vulkan="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Libraries/libvulkan.dylib"
ffmpeg="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Libraries/libffmpeg.dylib"
app_entitlements="com.apple.security.device.audio-input com.apple.security.device.bluetooth com.apple.security.device.camera com.apple.security.device.print com.apple.security.device.usb com.apple.security.personal-information.location com.apple.security.personal-information.photos-library"
jit=com.apple.security.cs.allow-jit

# A rehearsal: ad hoc, `library` and `restrict` left out, the rehearsal's
# entitlement on each part with the hardened runtime, and no timestamp.
passes "ad hoc" sign - "$input" "$work/ad-hoc"
signed_as "ad hoc" Chromium.app kill,runtime,adhoc "$dlv $app_entitlements" false
signed_as "ad hoc" "$helper" kill,runtime,adhoc "$dlv" false
signed_as "ad hoc" "$gpu" kill,runtime,adhoc "$jit $dlv" false
signed_as "ad hoc" "$vulkan" adhoc "" false
signed_as "ad hoc" "$ffmpeg" adhoc "" false
passes "check ad-hoc of a rehearsal's app" check ad-hoc "$input" "$work/ad-hoc"

# The rehearsal's file unreadable: an ad-hoc signature cannot sign without
# it, and one with an identity signs, and is checked, as before.
chmod 000 "$work/script/mac-rehearsal-entitlements.plist"
refused "mac-rehearsal-entitlements.plist" "ad hoc, with the rehearsal's file unreadable" sign - "$input" "$work/unread"
rm -f "$work/signatures.json"
passes "with an identity, the rehearsal's file unreadable" sign "$identity" "$input" "$work/identity"
signed_as "with an identity" Chromium.app kill,library-validation,restrict,runtime "$app_entitlements" true
signed_as "with an identity" "$helper" kill,library-validation,restrict,runtime "" true
signed_as "with an identity" "$gpu" kill,restrict,runtime "$jit" true
signed_as "with an identity" "$vulkan" "" "" true
signed_as "with an identity" "$ffmpeg" "" "" true
passes "check developer-id of an app signed with an identity" check developer-id --team "$team" "$input" "$work/identity"
chmod 644 "$work/script/mac-rehearsal-entitlements.plist"

# What check developer-id refuses, by name.
cp "$work/signatures.json" "$work/identity.json"
passes "ad hoc, again" sign - "$input" "$work/ad-hoc-2"
refused "helper-app carries $dlv, which a signature with the Developer ID never does" \
  "a rehearsal's app, checked as one signed with the Developer ID" check developer-id --team "$team" "$input" "$work/ad-hoc-2"
refused "helper-app lacks the options ['library-validation', 'restrict'] Chromium's list gives it" \
  "a rehearsal's app's options" check developer-id --team "$team" "$input" "$work/ad-hoc-2"
python3 -I -c '
import plistlib, sys
plistlib.dump({"com.apple.security.get-task-allow": True}, open(sys.argv[1], "wb"))
' "$work/get-task-allow.plist"
cp "$work/identity.json" "$work/signatures.json"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" --timestamp \
  --options kill,library,restrict,runtime --entitlements "$work/get-task-allow.plist" "$work/identity/$helper"
refused "helper-app carries com.apple.security.get-task-allow, which a signature with the Developer ID never does" \
  "a part re-signed with get-task-allow" check developer-id --team "$team" "$input" "$work/identity"
cp "$work/identity.json" "$work/signatures.json"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" --timestamp \
  --options kill,runtime --entitlements "$input/Chromium Packaging/helper-gpu-entitlements.plist" "$work/identity/$gpu"
refused "helper-gpu-app lacks the options ['restrict'] Chromium's list gives it" "a part re-signed without restrict" \
  check developer-id --team "$team" "$input" "$work/identity"
# An entitlement read back as the integer 1, which Python takes as equal to
# true, on a signature otherwise as signed.
python3 -I -c '
import plistlib, sys
plistlib.dump({"com.apple.security.cs.allow-jit": 1}, open(sys.argv[1], "wb"))
' "$work/jit-as-one.plist"
cp "$work/identity.json" "$work/signatures.json"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" --timestamp \
  --options kill,restrict,runtime --entitlements "$work/jit-as-one.plist" "$work/identity/$gpu"
refused "helper-gpu-app grants an entitlement as something other than true" \
  "a part read back with allow-jit as the integer 1" check developer-id --team "$team" "$input" "$work/identity"

# The Team ID: needed with the Developer ID, refused ad hoc, and every part
# and every Mach-O file in the app must name it.
cp "$work/identity.json" "$work/signatures.json"
refused "check developer-id needs --team" "check developer-id without a team" check developer-id "$input" "$work/identity"
refused "check developer-id needs --team" "a team that is not ten capitals and digits" \
  check developer-id --team abcde12345 "$input" "$work/identity"
refused "check ad-hoc takes no --team" "a team given to check ad-hoc" check ad-hoc --team "$team" "$input" "$work/ad-hoc-2"
refused "helper-app names the team ABCDE12345, not ZZZZZ99999" "an app checked against another team" \
  check developer-id --team ZZZZZ99999 "$input" "$work/identity"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json FAKE_TEAM=ZZZZZ99999 codesign --sign "$identity" --timestamp \
  "$work/identity/$vulkan"
refused "libvulkan.dylib names the team ZZZZZ99999, not $team" "a part re-signed by another team" \
  check developer-id --team "$team" "$input" "$work/identity"
named_once "names the team ZZZZZ99999" "a part re-signed by another team"
# A Mach-O file that no part of Chromium's list names: refused unsigned, or
# signed by another team, and passed once signed by the team.
cp "$work/identity.json" "$work/signatures.json"
extra="Chromium.app/Contents/Frameworks/Chromium Framework.framework/Helpers/extra_tool"
printf '\xcf\xfa\xed\xfe' >"$work/identity/$extra"
refused "$extra is not signed" "a Mach-O file outside the list, unsigned" check developer-id --team "$team" "$input" "$work/identity"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json FAKE_TEAM=ZZZZZ99999 codesign --sign "$identity" "$work/identity/$extra"
refused "$extra names the team ZZZZZ99999, not $team" "a Mach-O file outside the list, signed by another team" \
  check developer-id --team "$team" "$input" "$work/identity"
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" "$work/identity/$extra"
passes "a Mach-O file outside the list, signed by the team" check developer-id --team "$team" "$input" "$work/identity"
echo text >"$work/identity/Chromium.app/Contents/Frameworks/Chromium Framework.framework/Helpers/not-code"
passes "a file that is not Mach-O, unsigned" check developer-id --team "$team" "$input" "$work/identity"
# The same file, signed by the team, carrying either entitlement a signature
# with the Developer ID never carries.
for never in "$dlv" com.apple.security.get-task-allow; do
  python3 -I -c '
import plistlib, sys
plistlib.dump({sys.argv[2]: True}, open(sys.argv[1], "wb"))
' "$work/never.plist" "$never"
  PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" --entitlements "$work/never.plist" \
    "$work/identity/$extra"
  refused "$extra carries $never, which a signature with the Developer ID never does" \
    "a Mach-O file outside the list, signed by the team with $never" check developer-id --team "$team" "$input" "$work/identity"
done
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" "$work/identity/$extra"
# A part of Chromium's list that is not signed at all is refused by name.
python3 -I -c '
import json, sys
store, part = sys.argv[1:]
signatures = json.load(open(store))
del signatures[part]
json.dump(signatures, open(store, "w"))
' "$work/signatures.json" "$vulkan"
refused "libvulkan.dylib is not signed" "a part of the list that is not signed" check developer-id --team "$team" "$input" "$work/identity"
named_once "is not signed" "a part of the list that is not signed"
cp "$work/identity.json" "$work/signatures.json"
rm "$work/identity/$extra"
# The app's executable, as its Info.plist names it, read by the one rule
# check-mac-archive.sh also takes: a name that is missing, empty, `.` or
# `..` is refused, and so is one holding a separator, which could otherwise
# name a Mach-O file outside the list, here unsigned, as the app's own and
# keep it from the check of every Mach-O file.
plist=$work/identity/Chromium.app/Contents/Info.plist
cp "$plist" "$work/Info.plist"
for executable in "" . ..; do
  name_executable "$plist" "$executable"
  refused "Info.plist names the executable '$executable', not a file's name in Contents/MacOS" \
    "an app whose Info.plist names the executable '$executable'" check developer-id --team "$team" "$input" "$work/identity"
  named_once "names the executable" "an app whose Info.plist names the executable '$executable'"
done
name_executable "$plist" --none
refused "Info.plist names no executable" "an app whose Info.plist names no executable" \
  check developer-id --team "$team" "$input" "$work/identity"
named_once "names no executable" "an app whose Info.plist names no executable"
printf '\xcf\xfa\xed\xfe' >"$work/identity/$extra"
name_executable "$plist" "../Frameworks/Chromium Framework.framework/Helpers/extra_tool"
refused "Info.plist names the executable '../Frameworks/Chromium Framework.framework/Helpers/extra_tool', not a file's name in Contents/MacOS" \
  "an app whose Info.plist names a Mach-O file outside the list" check developer-id --team "$team" "$input" "$work/identity"
refused "$extra is not signed" "an app whose Info.plist names a Mach-O file outside the list" \
  check developer-id --team "$team" "$input" "$work/identity"
cp "$work/Info.plist" "$plist"
# By a plain name, a link at the executable's place could lead to the same
# file, and is refused too; and so is an executable that is not there.
mv "$work/identity/Chromium.app/Contents/MacOS/Chromium" "$work/Chromium"
ln -s "../Frameworks/Chromium Framework.framework/Helpers/extra_tool" "$work/identity/Chromium.app/Contents/MacOS/Chromium"
refused "Chromium.app's executable Chromium is a link, not a file" "an app whose executable is a link to a Mach-O file outside the list" \
  check developer-id --team "$team" "$input" "$work/identity"
refused "$extra is not signed" "an app whose executable is a link to a Mach-O file outside the list" \
  check developer-id --team "$team" "$input" "$work/identity"
rm "$work/identity/Chromium.app/Contents/MacOS/Chromium" "$work/identity/$extra"
refused "Chromium.app holds no executable Chromium" "an app whose executable is not there" \
  check developer-id --team "$team" "$input" "$work/identity"
mv "$work/Chromium" "$work/identity/Chromium.app/Contents/MacOS/Chromium"
passes "the app as signed" check developer-id --team "$team" "$input" "$work/identity"

# sign with a certificate reads every Mach-O file of the app it signed, as
# check does, with no team: a Mach-O file outside Chromium's list, which its
# pipeline copies as it is, is refused unsigned, and signed beforehand by
# the team with either entitlement a signature with the Developer ID never
# carries.
cp -R "$input" "$work/input-extra"
printf '\xcf\xfa\xed\xfe' >"$work/input-extra/$extra"
refused "$extra is not signed" "sign with a certificate, a Mach-O file outside the list unsigned" \
  sign "$identity" "$work/input-extra" "$work/signed-extra-unsigned"
named_once "is not signed" "sign with a certificate, a Mach-O file outside the list unsigned"
for never in "$dlv" com.apple.security.get-task-allow; do
  python3 -I -c '
import plistlib, sys
plistlib.dump({sys.argv[2]: True}, open(sys.argv[1], "wb"))
' "$work/never.plist" "$never"
  PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" --entitlements "$work/never.plist" \
    "$work/input-extra/$extra"
  refused "$extra carries $never, which a signature with the Developer ID never does" \
    "sign with a certificate, a Mach-O file outside the list carrying $never" sign "$identity" "$work/input-extra" \
    "$work/signed-extra-${never##*.}"
done
PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json codesign --sign "$identity" "$work/input-extra/$extra"
passes "sign with a certificate, a Mach-O file outside the list signed" sign "$identity" "$work/input-extra" \
  "$work/signed-extra"
cp "$work/identity.json" "$work/signatures.json"

# check-mac-archive.sh past codesign, on Linux, with stand-ins for macOS's
# own tools alone: uname says Darwin; xcrun's stapler and spctl answer
# FAKE_STAPLER and FAKE_SPCTL, each 0 or 1; codesign is the stand-in above.
# sign-mac-app.py is the real one, with the stand-in signing package.
cat >"$work/bin/uname" <<'EOF'
#!/usr/bin/env bash
echo Darwin
EOF
cat >"$work/bin/xcrun" <<'EOF'
#!/usr/bin/env bash
[[ $1 == stapler && $2 == validate ]] || exit 2
echo "xcrun $*" >>"$FAKE_CALLS"
exit "$FAKE_STAPLER"
EOF
cat >"$work/bin/spctl" <<'EOF'
#!/usr/bin/env bash
echo "spctl $*" >>"$FAKE_CALLS"
exit "$FAKE_SPCTL"
EOF
chmod +x "$work/bin/uname" "$work/bin/xcrun" "$work/bin/spctl"
mkdir -p "$work/release"
name=xrio-browser-156.0.8078.80-darwin-arm64.tar.xz
tar -cJf "$work/unsigned.tar.xz" -C "$input" .
tar -cJf "$work/release/$name" -C "$work/identity" Chromium.app
(cd "$work/release" && sha256sum --binary -- "$name" >"$work/SHA256SUMS")
archive_run() { # <stapler status> <spctl status> <check-mac-archive.sh's mode and team>
  rm -rf "$work/archive"
  : >"$work/calls"
  PATH=$work/bin:$PATH FAKE_SIGNATURES=$work/signatures.json FAKE_CALLS=$work/calls FAKE_STAPLER=$1 FAKE_SPCTL=$2 \
    bash "$work/script/check-mac-archive.sh" "${@:3}" "$work/unsigned.tar.xz" "$work/release/$name" "$work/SHA256SUMS" \
    "$work/archive" >"$work/stdout" 2>"$work/stderr"
}
archive_passes() { # <the case> <stapler status> <spctl status> <mode and team>
  archive_run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "check-mac-archive.sh refused: $1"
  }
  [[ $(<"$work/stdout") == "$work/archive/Chromium.app/Contents/MacOS/Chromium" ]] ||
    fail "check-mac-archive.sh printed '$(<"$work/stdout")', not the executable: $1"
}
archive_refused() { # <what the refusal says> <the case> <stapler status> <spctl status> <mode and team>
  if archive_run "${@:3}"; then fail "check-mac-archive.sh passed: $2"; fi
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "check-mac-archive.sh refused without saying \"$1\": $2"
  }
  [[ ! -s $work/stdout ]] || fail "check-mac-archive.sh printed an executable though refused: $2"
}
archive_passes "an app signed by the team, its ticket and Gatekeeper's assessment passing" 0 0 developer-id "$team"
grep -qx "xcrun stapler validate $work/archive/Chromium.app" "$work/calls" || fail "stapler validate did not read the app"
grep -qx "spctl --assess --type execute --verbose=2 $work/archive/Chromium.app" "$work/calls" ||
  fail "Gatekeeper's assessment did not read the app"
archive_refused "the signed app's stapled ticket does not validate" "a ticket that does not validate" 1 0 developer-id "$team"
[[ $(<"$work/calls") != *spctl* ]] || fail "Gatekeeper's assessment ran after the ticket was refused"
archive_refused "Gatekeeper refuses the signed app" "an app Gatekeeper refuses" 0 1 developer-id "$team"
archive_refused "names the team $team, not ZZZZZ99999" "an app signed by another team" 0 0 developer-id ZZZZZ99999
[[ ! -s $work/calls ]] || fail "the ticket or Gatekeeper was read though the signatures were refused"
# In ad-hoc, neither is read, and it says so.
rm -f "$work/signatures.json"
passes "ad hoc, for the archive" sign - "$input" "$work/ad-hoc-3"
tar -cJf "$work/release/$name" -C "$work/ad-hoc-3" Chromium.app
(cd "$work/release" && sha256sum --binary -- "$name" >"$work/SHA256SUMS")
archive_passes "a rehearsal's app in ad-hoc" 1 1 ad-hoc
grep -qF "ad-hoc: the ticket and Gatekeeper's assessment are not checked" "$work/stderr" ||
  fail "check-mac-archive.sh ad-hoc does not say it skipped the ticket and Gatekeeper"
[[ ! -s $work/calls ]] || fail "check-mac-archive.sh ad-hoc read the ticket or Gatekeeper"
# The app's executable: named by its Info.plist by the one rule
# sign-mac-app.py's check reads, and there, not a link.
plist=$work/ad-hoc-3/Chromium.app/Contents/Info.plist
repack() {
  tar -cJf "$work/release/$name" -C "$work/ad-hoc-3" Chromium.app
  (cd "$work/release" && sha256sum --binary -- "$name" >"$work/SHA256SUMS")
}
name_executable "$plist" --none
repack
archive_refused "Info.plist names no executable" "an Info.plist with no executable" 0 0 ad-hoc
for executable in "" bin/Chromium . ..; do
  name_executable "$plist" "$executable"
  repack
  archive_refused "Info.plist names the executable '$executable', not a file's name in Contents/MacOS" \
    "an Info.plist naming the executable '$executable'" 0 0 ad-hoc
done
name_executable "$plist" Other
repack
archive_refused "holds no executable Other" "an executable missing from Contents/MacOS" 0 0 ad-hoc
ln -s Chromium "$work/ad-hoc-3/Chromium.app/Contents/MacOS/Other"
repack
archive_refused "Chromium.app's executable Other is a link, not a file" "an executable that is a link" 0 0 ad-hoc

echo "sign-mac-app.py: a rehearsal signs ad hoc without library and restrict and with its one entitlement on the hardened parts, a signature with an identity never reads it, and check developer-id refuses disable-library-validation, get-task-allow, a missing option, an unsigned part and another team by name, once each, in every Mach-O file too, which sign with a certificate reads as well, and an executable named by no plain name; and check-mac-archive.sh reads the ticket and Gatekeeper's assessment after the signatures in developer-id alone, and takes the executable by the same rule"
