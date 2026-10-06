#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Bounded actual-Chromium process controls, run only in a dedicated container."""

import argparse
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import select
import stat
import signal
import threading
import time

from StorageOwnership import command, ROOT_ID, RUN_ID
from StorageRetirement import retire

from FixtureOwner import assert_no_children, own_children, require


def write_all(descriptor, data):
    while data:
        count = os.write(descriptor, data)
        require(count > 0, "Private pipe write made no progress")
        data = data[count:]


class Frames:
    def __init__(self, descriptor, delimiter):
        self.descriptor = descriptor
        self.delimiter = delimiter
        self.buffer = b""

    def read(self, deadline):
        while self.delimiter not in self.buffer:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "Private frame deadline expired")
            ready = select.select([self.descriptor], [], [], remaining)[0]
            require(bool(ready), "Private frame deadline expired")
            block = os.read(self.descriptor, 65536)
            require(bool(block), "Private pipe closed before the required frame")
            self.buffer += block
            require(len(self.buffer) <= 16 * 1024 * 1024, "Private frame bound exceeded")
        frame, self.buffer = self.buffer.split(self.delimiter, 1)
        value = json.loads(frame)
        require(isinstance(value, dict), "Private frame must be an object")
        return value


class Protocol:
    def __init__(self, commands, events):
        self.commands = commands
        self.events = Frames(events, b"\0")
        self.identifier = 0

    def send(self, method, parameters, session=None, *, expected_error=False):
        self.identifier += 1
        request = {"id": self.identifier, "method": method, "params": parameters}
        if session is not None:
            request["sessionId"] = session
        write_all(self.commands, json.dumps(request).encode() + b"\0")
        deadline = time.monotonic() + 10
        for _ in range(10000):
            response = self.events.read(deadline)
            if response.get("id") != self.identifier:
                continue
            if expected_error:
                error = response.get("error")
                require("result" not in response and isinstance(error, dict)
                        and type(error.get("code")) is int and isinstance(error.get("message"), str),
                        "Unsafe creation exposed a usable BrowserContext: " + json.dumps(response))
                return error
            require("error" not in response, "CDP operation failed: " + json.dumps(response))
            result = response.get("result")
            require(isinstance(result, dict), "CDP result must be an object")
            return result
        raise RuntimeError("CDP event bound exceeded")


FIXTURE = b"""<!doctype html><script>
window.ready = (async () => {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('owned-lifetime', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const transaction = database.transaction('values', 'readwrite');
    transaction.objectStore('values').put(new Blob([new Uint8Array(1048576).fill(165)]), 'blob');
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
  await (await caches.open('owned-lifetime')).put('/entry', new Response('x'.repeat(1048576)));
  const root = await navigator.storage.getDirectory();
  const writer = await (await root.getFileHandle('owned', { create: true })).createWritable();
  await writer.write(new Uint8Array(1048576).fill(93));
  await writer.close();
  const worker = new Worker('/worker.js');
  await new Promise((resolve, reject) => {
    worker.onmessage = event => event.data === 'ready' ? resolve() : reject(new Error(event.data));
    worker.onerror = event => reject(new Error(event.message));
  });
  return { blob: 1048576, cache: 1048576, file: 1048576, worker: true };
})();
</script>"""
WORKER = b"""(async () => {
  const root = await navigator.storage.getDirectory();
  const handle = await (await root.getFileHandle('worker', { create: true })).createSyncAccessHandle();
  handle.write(new Uint8Array(4096).fill(71));
  handle.flush();
  postMessage('ready');
  // The deliberately live worker retains its native handle until process exit.
  setInterval(() => { handle.write(new Uint8Array(4096).fill(71)); handle.flush(); }, 20);
})().catch(error => postMessage(error.name + ': ' + error.message));"""


class FixtureHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = WORKER if self.path == "/worker.js" else FIXTURE if self.path == "/" else None
        if body is None:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript" if self.path == "/worker.js" else "text/html")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *arguments):
        pass


def signal_descriptor(descriptor):
    if not select.select([descriptor], [], [], 0)[0]:
        signal.pidfd_send_signal(descriptor, signal.SIGKILL)


def execute(case, browser, owner, expected_version, home, completion_receipt=False, checked_removal=False, owned_run=False):
    require(not owned_run or (checked_removal and completion_receipt), "Owned Run controls require allocated completion/removal")
    receipt_root = home / "run"
    receipt_identity = RUN_ID
    if checked_removal:
        require(completion_receipt, "Checked removal requires a real completion receipt")
        root = home / "storage"
        command(str(owner), root, "initialize", "initialized")
        command(str(owner), root, "create-run", "created", run_id=RUN_ID)
        receipt_root = root / RUN_ID
        (receipt_root / "tmp").mkdir(mode=0o700)
    receipt_descriptors = ()
    if completion_receipt and not owned_run:
        if not checked_removal:
            receipt_root.mkdir(mode=0o700)
        lease = os.open(receipt_root / "owner", os.O_RDWR | (0 if checked_removal else os.O_CREAT | os.O_EXCL), 0o600)
        directory = os.open(receipt_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        receipt_descriptors = (lease, directory)
    profile = (receipt_root if completion_receipt else home) / "profile"
    if not checked_removal:
        profile.mkdir(mode=0o700)
    commands_r, commands_w = os.pipe()
    events_r, events_w = os.pipe()
    control_r, control_w = os.pipe()
    reports_r, reports_w = os.pipe()
    identity_r, identity_w = os.pipe()
    engine_commands_r, engine_commands_w = os.pipe()
    engine = os.fork()
    if engine == 0:
        helper = os.fork()
        if helper == 0:
            sources = [fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 20)
                       for descriptor in (commands_r, events_w, control_r, reports_w, *receipt_descriptors)]
            for destination, source in zip((3, 4, 5, 6, 7, 8), sources):
                os.dup2(source, destination, inheritable=True)
            os.closerange(9 if receipt_descriptors else 7, 65536)
            owner_arguments = [str(owner), "--owned-run", ROOT_ID, str(root), receipt_identity] if owned_run else [str(owner), "--completion-receipt", receipt_identity] if completion_receipt else [str(owner)]
            arguments = [*owner_arguments, str(browser), "--remote-debugging-pipe",
                         f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
                         "--disable-background-networking", "--disable-component-update",
                         "--password-store=basic", "--use-mock-keychain", "--headless", "about:blank"]
            environment = {"HOME": str(home), "XDG_CONFIG_HOME": str(home / "config"),
                           "XDG_CACHE_HOME": str(home / "cache"), "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"}
            if checked_removal:
                environment.update({"HOME": str(receipt_root), "XDG_CONFIG_HOME": str(receipt_root / "config"),
                                    "XDG_CACHE_HOME": str(receipt_root / "cache"), "TMPDIR": str(receipt_root / "tmp")})
            os.execve(str(owner), arguments, environment)
        write_all(identity_w, (str(helper) + "\n").encode())
        for descriptor in (commands_r, commands_w, events_r, events_w, control_r,
                           reports_r, reports_w, identity_r, identity_w, engine_commands_w, *receipt_descriptors):
            os.close(descriptor)
        os.read(engine_commands_r, 1)
        os.close(control_w)
        _, status = os.waitpid(helper, 0)
        os._exit(0 if os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0 else 2)
    for descriptor in (commands_r, events_w, control_r, control_w, reports_w, identity_w, engine_commands_r, *receipt_descriptors):
        os.close(descriptor)
    engine_descriptor = os.pidfd_open(engine)
    helper_descriptor = None
    browser_descriptor = None
    server = None
    reports = []
    try:
        ready = select.select([identity_r], [], [], 5)[0]
        require(bool(ready), "Owned helper identity deadline expired")
        helper = int(os.read(identity_r, 64))
        helper_descriptor = os.pidfd_open(helper)
        frames = Frames(reports_r, b"\n")
        while True:
            event = frames.read(time.monotonic() + 10)
            reports.append(event)
            require(event.get("event") != "error", "Owner setup failed: " + json.dumps(event))
            if event.get("event") == "ready":
                browser_descriptor = os.pidfd_open(event["browserPid"])
                break
        protocol = Protocol(commands_w, events_r)
        version = protocol.send("Browser.getVersion", {})
        require(version.get("product") == "Chrome/" + expected_version, "Wrong browser input")
        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        context = protocol.send("Target.createBrowserContext", {})["browserContextId"]
        target = protocol.send("Target.createTarget", {"url": "about:blank", "browserContextId": context})["targetId"]
        session = protocol.send("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        protocol.send("Page.navigate", {"url": f"http://127.0.0.1:{server.server_port}/"}, session)
        deadline = time.monotonic() + 10
        reading = None
        while time.monotonic() < deadline:
            evaluation = protocol.send("Runtime.evaluate", {
                "expression": "window.ready ?? null", "awaitPromise": True, "returnByValue": True}, session)
            require("exceptionDetails" not in evaluation, "Owned storage operation failed: " + json.dumps(evaluation))
            reading = evaluation["result"].get("value")
            if reading is not None:
                break
            time.sleep(0.01)
        require(reading == {"blob": 1048576, "cache": 1048576, "file": 1048576, "worker": True},
                "Owned storage fixture did not finish its required operations")
        if case == "orderly":
            protocol.send("Browser.close", {})
        elif case == "browser-kill":
            signal_descriptor(browser_descriptor)
            write_all(engine_commands_w, b"S")
        elif case == "engine-kill":
            signal_descriptor(engine_descriptor)
        elif case == "pipe-loss":
            os.close(commands_w)
            os.close(events_r)
            os.close(reports_r)
            commands_w = None
            events_r = None
            reports_r = None
            signal_descriptor(engine_descriptor)
        elif case == "owner-kill":
            signal_descriptor(helper_descriptor)
            require(select.select([helper_descriptor], [], [], 5)[0], "Owner did not exit")
            require(not select.select([browser_descriptor], [], [], 0)[0], "Browser did not outlive the owner")
            write_all(engine_commands_w, b"S")
        else:
            raise RuntimeError("Unknown fixed control")
        if case == "pipe-loss":
            require(select.select([helper_descriptor], [], [], 10)[0], "Owner did not finish after all Engine pipes were lost")
            require(select.select([browser_descriptor], [], [], 0)[0], "Browser survived lost-controller completion")
        elif case != "owner-kill":
            deadline = time.monotonic() + 10
            while True:
                event = frames.read(deadline)
                reports.append(event)
                require(event.get("event") != "error", "Owner failed: " + json.dumps(event))
                if event.get("event") == "writersStopped":
                    require(event.get("faulted") is False, "Missing successful child barrier")
                    break
            require(select.select([browser_descriptor], [], [], 0)[0], "Browser remains after completion")
            require(select.select([helper_descriptor], [], [], 5)[0], "Helper did not exit after completion")
            if case == "orderly":
                root_status = reports[-1]["browserStatus"]
                require(root_status == 0, "Orderly browser exit was not successful")
                write_all(engine_commands_w, b"S")
        if case in ("engine-kill", "pipe-loss"):
            terminal, status = os.waitpid(helper, 0)
            require(terminal == helper and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0,
                    "Adopted owner did not exit successfully")
            terminal, status = os.waitpid(engine, 0)
            require(terminal == engine and os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL,
                    "The simulated Engine did not reach its expected terminal state")
        elif case in ("orderly", "browser-kill"):
            terminal, status = os.waitpid(engine, 0)
            require(terminal == engine and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0,
                    "The controller did not observe a successful terminal owner")
        if case != "owner-kill":
            # Assert the result before containment can hide a surviving writer.
            # ECHILD, not a process listing or a delay, is this outer barrier.
            assert_no_children()
        if completion_receipt:
            require((receipt_root / "owner").read_text() == "XRIO_BROWSER_OWNER 1 " + receipt_identity + "\n",
                    "Wrong durable Chromium ownership identity")
            receipt = receipt_root / "writers-stopped"
            if case == "owner-kill":
                require(not receipt.exists(), "Killed Chromium owner published a barrier receipt")
            else:
                match = re.fullmatch("XRIO_WRITERS_STOPPED 1 " + receipt_identity + r" (0|[1-9][0-9]*)\n", receipt.read_text())
                require(match is not None, "Malformed Chromium completion receipt")
                receipt_status = int(match.group(1))
                require(0 <= receipt_status <= 65535 and (os.WIFEXITED(receipt_status) or os.WIFSIGNALED(receipt_status)),
                        "Invalid Chromium root wait status")
                completed = [frame for frame in reports if frame.get("event") == "writersStopped"]
                if completed:
                    require(receipt_status == completed[-1]["browserStatus"], "Receipt disagrees with the live barrier")
                require(stat.S_IMODE(receipt.stat().st_mode) == 0o600 and receipt.stat().st_nlink == 1,
                        "Chromium completion receipt has unsafe permissions or links")
                require(not (receipt_root / "writers-stopped.pending").exists(), "Chromium receipt is incomplete")
        storage_removed = False
        if checked_removal:
            require(any(path.is_file() for path in profile.rglob("*")), "Actual Chromium produced no profile files")
            root_before = (root / "root").read_bytes()
            retire(str(owner), root, "retained" if case == "owner-kill" else "removed",
                   0 if case == "owner-kill" else receipt_status)
            storage_removed = case != "owner-kill"
            require(receipt_root.exists() != storage_removed and (root / "root").read_bytes() == root_before,
                    "Checked Chromium removal lost its correct storage obligation")
        # The owner removes no storage. The outer fixture removes its private
        # home only after its separate all-child barrier in failure cleanup.
        result = {"case": case, "version": version, "fixture": reading, "reports": reports,
                  "positive_barrier": case != "owner-kill", "storage_removed": storage_removed, "report_reader_lost": case == "pipe-loss",
                  "owner_loss_browser_survived": case == "owner-kill", "completion_receipt": completion_receipt and case != "owner-kill"}
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        for descriptor in (engine_descriptor, helper_descriptor, browser_descriptor,
                           commands_w, events_r, reports_r, identity_r, engine_commands_w):
            if descriptor is not None:
                os.close(descriptor)
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", required=True, choices=["orderly", "browser-kill", "engine-kill", "owner-kill", "pipe-loss"])
    parser.add_argument("--browser", required=True, type=Path)
    parser.add_argument("--owner", required=True, type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--completion-receipt", action="store_true")
    parser.add_argument("--checked-removal", action="store_true")
    parser.add_argument("--owned-run", action="store_true")
    arguments = parser.parse_args()
    with own_children(prefix="xr-" if arguments.checked_removal else "xrio-native-fixture-") as home:
        execute(arguments.case, arguments.browser.resolve(strict=True), arguments.owner.resolve(strict=True), arguments.version, home, arguments.completion_receipt, arguments.checked_removal, arguments.owned_run)
