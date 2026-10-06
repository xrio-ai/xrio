#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise separate CLI callers without replacing any ownership module."""

import argparse
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import tempfile
import threading
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def control(arguments, *, kill):
    directory = Path(tempfile.mkdtemp(prefix="process-", dir=arguments.root))
    entered = threading.Event()
    release = threading.Event()
    paragraph = "The river passes farms, towns and stone bridges before reaching the sea. " * 12

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/trace":
                status, body = 200, b"ip=93.184.216.34\nloc=de\n"
            elif self.path in ("/held", "/article"):
                if self.path == "/held":
                    entered.set()
                    require(release.wait(10), "The held fixture was not released")
                status, body = 200, ("<!DOCTYPE html><h1>Process CLI</h1><p>" + paragraph + "</p>").encode()
            else:
                status, body = 404, b""
            try:
                self.send_response(status)
                self.send_header("Content-Type", "text/plain" if self.path == "/trace" else "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # Exact caller death can close its outstanding local response.

        def log_message(self, format, *values):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    origin = "http://127.0.0.1:" + str(server.server_port)
    settings = ["--json", "--browser", arguments.browser, "--browser-owner", arguments.owner,
                "--state-directory", str(directory), "--location-database", arguments.database,
                "--allow", "127.0.0.1", "--echo-endpoint", origin + "/trace"]
    environment = {**os.environ, "XRIO_PROXY": ""}
    command = ["node", "apps/xrio/src/main.ts", "fetch"]
    first = subprocess.Popen([*command, origin + "/held", *settings], env=environment,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    descriptor = None
    try:
        descriptor = os.pidfd_open(first.pid)
        require(entered.wait(10), "The actual CLI never requested its held page")
        roots = [path for path in directory.iterdir() if re.fullmatch(r"browser-storage-[0-9a-f]{32}", path.name)]
        require(len(roots) == 1, "The CLI did not establish exactly one Root")
        root = roots[0]
        runs = [path for path in root.iterdir() if re.fullmatch(r"[0-9a-f]{32}", path.name)]
        require(len(runs) == 1, "The active CLI did not own exactly one Run")
        run = runs[0]
        if kill:
            payload = run / "profile" / "keep"
            payload.write_bytes(b"preserved after exact CLI caller death")
            signal.pidfd_send_signal(descriptor, signal.SIGKILL)
            output, _ = first.communicate(timeout=10)
            require(first.returncode == -signal.SIGKILL and output == b"", "Caller death published success")
            require(payload.read_bytes() == b"preserved after exact CLI caller death", "Caller loss erased payload")
            with closing(sqlite3.connect("file:" + str(directory / "storage-state.sqlite") + "?mode=ro", uri=True)) as state:
                require(state.execute("SELECT runId, phase FROM runs").fetchall() == [(run.name, "LaunchRequested")],
                        "Caller loss did not preserve launch intent")
            release.set()
            deadline = time.monotonic() + 5
            attempts = 0
            while True:
                attempts += 1
                recovered = subprocess.run([*command, origin + "/article", *settings], env=environment,
                                           capture_output=True, timeout=15, check=False)
                if recovered.returncode == 0:
                    require(json.loads(recovered.stdout)["meta"]["verdict"] == "ok", "Recovery Fetch failed")
                    break
                error = json.loads(recovered.stdout)["error"]
                require(recovered.returncode == 3 and error["type"] == "internal", "Unexpected startup failure")
                require(time.monotonic() < deadline, "Native startup recovery remained retained")
                time.sleep(0.025)
            require(not run.exists() and not (root / ("retired-" + run.name)).exists(), "Prior Run/proof survived recovery")
            print("CLI caller SIGKILL and native startup recovery passed; attempts", attempts, flush=True)
        else:
            before = sorted(path.name for path in root.iterdir())
            competing = subprocess.run([*command, origin + "/held", *settings], env=environment,
                                      capture_output=True, timeout=10, check=False)
            error = json.loads(competing.stdout)["error"]
            require(competing.returncode == 3 and error["type"] == "internal", "Competing caller was admitted")
            require("browser ownership" in error["message"], "Contention did not identify State admission")
            require(sorted(path.name for path in root.iterdir()) == before, "Contention changed native ownership")
            release.set()
            output, errors = first.communicate(timeout=10)
            require(first.returncode == 0, "The first actual caller failed: " + errors.decode())
            require(json.loads(output)["meta"]["verdict"] == "ok", "The first caller did not publish its Fetch")
            print("Separate CLI process contention passed", flush=True)
        with closing(sqlite3.connect("file:" + str(directory / "storage-state.sqlite") + "?mode=ro", uri=True)) as state:
            require(state.execute("SELECT runId, phase FROM runs").fetchall() == [], "Completed CLI retained State")
        require(not any(re.fullmatch(r"[0-9a-f]{32}", path.name) or path.name.startswith("retired-")
                        for path in root.iterdir()), "Completed CLI retained Run/proof")
    finally:
        release.set()
        if descriptor is not None:
            if first.poll() is None:
                try:
                    signal.pidfd_send_signal(descriptor, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            first.communicate(timeout=10)
            os.close(descriptor)
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        require(not thread.is_alive(), "The fixture server did not join")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--browser", required=True)
    parser.add_argument("--database", required=True)
    parser.add_argument("--root", required=True)
    arguments = parser.parse_args()
    control(arguments, kill=False)
    control(arguments, kill=True)
