#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Qualify native Session admission, blank allocation and retained data."""

import argparse
import fcntl
import os
from pathlib import Path
import select
import signal
import stat

from BrowserOwnerChromium import Protocol
from FixtureOwner import own_children, require


def launch_browser(browser, profile, home):
    """Start a pipe child that can never unwind the parent fixture owner."""
    commands_read, commands_write = os.pipe()
    events_read, events_write = os.pipe()
    diagnostic = os.open(home / "browser-stderr.log", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    stops = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}
    previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, stops)
    try:
        child = os.fork()
        if child == 0:
            try:
                # Fork inherits the parent's cleanup context and raising stop
                # handlers. No child path may unwind into that context.
                for number in stops:
                    signal.signal(number, signal.SIG_DFL)
                sources = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 20)
                           for descriptor in (commands_read, events_write, diagnostic)]
                for destination, source in zip((3, 4, 2), sources):
                    os.dup2(source, destination, inheritable=True)
                os.closerange(5, 65536)
                environment = {"HOME": str(home), "XDG_CONFIG_HOME": str(home / "config"),
                               "XDG_CACHE_HOME": str(home / "cache"), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
                signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
                os.execve(browser, [browser, "--remote-debugging-pipe", f"--user-data-dir={profile}",
                                   "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
                                   "--disable-component-update", "--password-store=basic", "--use-mock-keychain",
                                   "--headless", "about:blank"], environment)
            except BaseException:
                os._exit(127)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
        for descriptor in (commands_read, events_write, diagnostic):
            os.close(descriptor)
    return child, commands_write, events_read


def collection_snapshot(collection):
    """Include the collection itself so empty writes cannot escape refusal checks."""
    if not collection.exists():
        return None
    metadata = collection.lstat()
    return (metadata.st_dev, metadata.st_ino, metadata.st_uid, stat.S_IMODE(metadata.st_mode),
            sorted(str(path.relative_to(collection)) for path in collection.rglob("*")))


def failed_exec(home):
    """Observe a real exec failure without granting the child file-removal authority."""
    profile = home / "profile"
    profile.mkdir(mode=0o700)
    marker = home / "parent-owned"
    marker.write_text("Retain until the parent observes its all-child barrier.\n")
    child, commands, events = launch_browser(str(home / "missing-browser"), profile, home)
    os.close(commands)
    os.close(events)
    waited, status = os.waitpid(child, 0)
    require(waited == child and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 127,
            "Failed exec did not terminate through the child-only exit path")
    require(marker.read_text() == "Retain until the parent observes its all-child barrier.\n",
            "Failed exec removed the live parent fixture root")


def allocation_retention(protocol, collection, baseline):
    """Observe blank allocation and retained data through real native contexts."""
    require(collection_snapshot(collection) is None,
            "Factory fixture already contains Session allocation")
    first = protocol.send("Target.createBrowserContext", {}).get("browserContextId")
    require(isinstance(first, str) and first and first not in baseline["browserContextIds"],
            "Native allocation did not expose a fresh context")
    require(collection.is_dir(), "Native factory returned a context without Session allocation")
    children = list(collection.iterdir())
    require(len(children) == 1, "Native creation did not allocate exactly one Session directory")
    directory = children[0]
    for path in (collection, directory):
        metadata = path.lstat()
        require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.geteuid()
                and stat.S_IMODE(metadata.st_mode) == 0o700,
                "Native creation exposed nonprivate Session storage")
    require(list(directory.iterdir()) == [], "Native Session allocation was not blank")
    marker = directory / "retained-data"
    marker.write_bytes(b"Retain until the lifetime owner observes its writer barrier.\n")
    retained = collection_snapshot(collection)
    protocol.send("Target.disposeBrowserContext", {"browserContextId": first})
    require(protocol.send("Target.getBrowserContexts", {}) == baseline,
            "Disposed native context remained usable")
    require(collection_snapshot(collection) == retained and marker.read_bytes()
            == b"Retain until the lifetime owner observes its writer barrier.\n",
            "Context disposal removed or changed retained Session data")
    second = protocol.send("Target.createBrowserContext", {}).get("browserContextId")
    require(isinstance(second, str) and second and second != first
            and second not in baseline["browserContextIds"],
            "Later native allocation reused a context identity")
    fresh = set(collection.iterdir()) - {directory}
    require(len(fresh) == 1, "Later native creation did not allocate a fresh Session directory")
    new_directory = fresh.pop()
    metadata = new_directory.lstat()
    require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.geteuid()
            and stat.S_IMODE(metadata.st_mode) == 0o700 and list(new_directory.iterdir()) == [],
            "Later native Session allocation was not blank and private")
    require(marker.read_bytes() == b"Retain until the lifetime owner observes its writer barrier.\n",
            "Later allocation changed earlier Session data")
    retained = collection_snapshot(collection)
    protocol.send("Target.disposeBrowserContext", {"browserContextId": second})
    require(protocol.send("Target.getBrowserContexts", {}) == baseline
            and collection_snapshot(collection) == retained and marker.read_bytes()
            == b"Retain until the lifetime owner observes its writer barrier.\n",
            "Later disposal changed contexts or retained Session data")


def execute(browser, version, home, control):
    profile = home / "profile"
    profile.mkdir(mode=0o700)
    child, commands_write, events_read = launch_browser(browser, profile, home)
    identity = os.pidfd_open(child)
    protocol = Protocol(commands_write, events_read)
    try:
        observed = protocol.send("Browser.getVersion", {})
        require(observed.get("product") == "Chrome/" + version, "Wrong native Browser input")
        baseline = protocol.send("Target.getBrowserContexts", {})
        require(isinstance(baseline.get("browserContextIds"), list),
                "The native fixture did not report its initial contexts")
        collection = profile / "XrioSessions"
        existing = collection_snapshot(collection)
        print("Native factory startup passed; initial contexts: " + str(len(baseline["browserContextIds"])),
              flush=True)
        if control == "unsafe-profile":
            # The outer private home still protects the fixture. Only native
            # profile admission is made unsafe after successful Browser startup.
            profile.chmod(0o755)
            try:
                failure = protocol.send("Target.createBrowserContext", {}, expected_error=True)
                require(failure == {"code": -32000, "message": "Failed to create browser context."},
                        "Wrong native creation refusal: " + str(failure))
                require(protocol.send("Target.getBrowserContexts", {}) == baseline,
                        "Failed Session creation left a usable context")
                require(collection_snapshot(collection) == existing,
                        "Unsafe profile allocation wrote Session data")
            finally:
                profile.chmod(0o700)
        allocation_retention(protocol, collection, baseline)
    finally:
        # Pipe EOF requests Browser shutdown; outer ancestry containment also
        # handles faults without granting deletion authority before ECHILD.
        os.close(commands_write)
        os.close(events_read)
        if select.select([identity], [], [], 5)[0]:
            os.waitpid(child, 0)
        os.close(identity)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=("unsafe-profile", "allocation-retention", "failed-exec"),
                        default="unsafe-profile")
    parser.add_argument("--browser", required=True)
    parser.add_argument("--version", required=True)
    arguments = parser.parse_args()
    browser = str(Path(arguments.browser).resolve(strict=True))
    with own_children(prefix="xsf-") as home:
        if arguments.case == "failed-exec":
            failed_exec(home)
        else:
            execute(browser, arguments.version, home, arguments.case)
    print("Session factory case passed: " + arguments.case, flush=True)
