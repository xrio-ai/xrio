// SPDX-License-Identifier: AGPL-3.0-only
import { workerScript } from "@xrio-dev/content/Files"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

const entered = process.argv[2]
if (entered === undefined) process.exit(2)

const worker = spawn(process.execPath, [
  "--import",
  new URL("./HoldFormatsRender.ts", import.meta.url).href,
  fileURLToPath(workerScript)
], {
  env: { XRIO_TEST_FORMATS_ENTERED: entered },
  serialization: "advanced",
  // The test can use stdout closing to observe both this process and the worker exit.
  stdio: ["ignore", "inherit", "inherit", "ipc"]
})
await once(worker, "message")
worker.send([0, {
  _tag: "Request",
  id: "1",
  tag: "Render",
  headers: [],
  payload: {
    source: { url: "http://127.0.0.1/long", html: "<article><p>Content for the worker.</p></article>" },
    options: { formats: ["markdown"], fullPage: false, mode: "http" }
  }
}])
setInterval(() => {
  if (existsSync(entered)) process.exit(0)
  if (worker.exitCode !== null || worker.signalCode !== null) process.exit(1)
}, 10)
