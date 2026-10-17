// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"

/** Writes an executable shell script that stands in for a browser. */
export const browserScript = Effect.fn("StandInBrowser.browserScript")(function*(script: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
  yield* fileSystem.writeFileString(file, `#!/bin/sh\n${script}\n`)
  yield* fileSystem.chmod(file, 0o755)
  return file
})

/**
 * A browser that answers on the DevTools pipes what a launch and a launcher
 * ask of it, prints a line as it starts, closes the pipes when asked to
 * close and, `shutsDownIn` milliseconds later, prints another line and exits,
 * as a process asserting while the browser shuts down does. Once its pipes
 * close without being asked to close, as when the process that launched it
 * has ended, it exits after `lingers` milliseconds, or never.
 */
export const standInBrowser = (lingers: number | "forever" = 0, shutsDownIn = 300) =>
  browserScript([
    "exec node -e '",
    // Sockets, which never block a thread on the pipes, so that the process can exit.
    "const net = require(\"node:net\")",
    "const commands = new net.Socket({ fd: 3, readable: true, writable: false })",
    "const replies = new net.Socket({ fd: 4, readable: false, writable: true })",
    "replies.on(\"error\", () => {})",
    "const results = {",
    "  \"Browser.getVersion\": { protocolVersion: \"1.3\", product: \"Chrome/154.0.0.0\", revision: \"\", userAgent: \"\", jsVersion: \"\" },",
    "  \"Target.createBrowserContext\": { browserContextId: \"context\" },",
    "  \"Target.createTarget\": { targetId: \"target\" },",
    "  \"SystemInfo.getProcessInfo\": { processInfo: [{ type: \"browser\", id: process.pid, cpuTime: 0 }] }",
    "}",
    "let closing = false",
    "let pending = \"\"",
    "process.stderr.write(\"Starting\\n\")",
    "commands.on(\"data\", (chunk) => {",
    "  pending += chunk",
    "  for (let end = pending.indexOf(\"\\0\"); end >= 0; end = pending.indexOf(\"\\0\")) {",
    "    const { id, method } = JSON.parse(pending.slice(0, end))",
    "    pending = pending.slice(end + 1)",
    "    replies.write(JSON.stringify({ id, result: results[method] ?? {} }) + \"\\0\")",
    "    if (method === \"Browser.close\") {",
    "      closing = true",
    `      replies.end(() => setTimeout(() => process.stderr.write("Asserted while shutting down\\n", () => process.exit(0)), ${shutsDownIn}))`,
    "    }",
    "  }",
    "})",
    lingers === "forever"
      ? "setInterval(() => {}, 60000)"
      : `commands.on("end", () => closing || setTimeout(() => process.exit(0), ${lingers}))`,
    "'"
  ].join("\n"))
