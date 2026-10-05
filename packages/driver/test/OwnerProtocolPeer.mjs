// SPDX-License-Identifier: AGPL-3.0-only
// A separate OS peer supplies protocol faults; it is not an ancestry owner.
import { createReadStream, writeFileSync, writeSync } from "node:fs"

const [mode, marker] = process.argv.slice(2)
writeFileSync(
  marker,
  JSON.stringify({ language: process.env.LANG, privateValue: process.env.XRIO_TEST_SECRET ?? null })
)
if (mode === "stderr") writeSync(2, "x".repeat(131_072) + "stderr-drained")
if (mode !== "no-ready") writeSync(6, JSON.stringify({ event: "ready", browserPid: process.pid }) + "\n")
writeSync(4, "R")

const control = createReadStream("/dev/null", { fd: 5, autoClose: true })
control.once("error", () => process.exit(2))
control.once("end", () => {
  if (mode === "malformed") writeSync(6, "{invalid}\n")
  else if (mode === "nonzero") {
    writeSync(6, JSON.stringify({ event: "retiring" }) + "\n")
    writeSync(6, JSON.stringify({ event: "writersStopped", browserStatus: 0, faulted: false }) + "\n")
  }
  process.exit(mode === "nonzero" ? 7 : 0)
})
control.resume()
