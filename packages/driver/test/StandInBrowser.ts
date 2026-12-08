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
 * as a process asserting while the browser shuts down does, first creating
 * the file `STAND_IN_EXITED` names in its environment, if it names one.
 * With `childOutlives`, it starts a child process in its own process group,
 * which it lists in `SystemInfo.getProcessInfo` and which ends that many
 * milliseconds after it, creating the file `STAND_IN_CHILD_EXITED` names
 * first, unless it is killed before. With `listsLate`, it answers `SystemInfo.getProcessInfo` `by`
 * milliseconds late, from its start or once a target has been made, before
 * which the launch's own reads are answered at once, and says
 * `Holding the process list` on its stderr as it holds each. Once its pipes
 * close without being asked to close, as when the process that launched it
 * has ended, it exits after `lingers` milliseconds, or never, or, if it
 * `writes late`, once its user data directory is no longer a directory,
 * after writing a file into it as a writer that finishes late does, making
 * the directories of its file first. It refuses each command `refusals`
 * names, with the message given, as DevTools refuses invalid parameters.
 */
export const standInBrowser = (
  lingers: number | "forever" | "writes late" = 0,
  shutsDownIn = 300,
  childOutlives?: number,
  listsLate?: { readonly by: number; readonly from: "start" | "target" },
  refusals: Readonly<Record<string, string>> = {}
) =>
  browserScript([
    "exec node -e '",
    // Sockets, which never block a thread on the pipes, so that the process can exit.
    "const net = require(\"node:net\")",
    "const commands = new net.Socket({ fd: 3, readable: true, writable: false })",
    "const replies = new net.Socket({ fd: 4, readable: false, writable: true })",
    "replies.on(\"error\", () => {})",
    "const results = {",
    "  \"Browser.getVersion\": { protocolVersion: \"1.3\", product: \"Chrome/156.0.0.0\", revision: \"\", userAgent: \"\", jsVersion: \"\" },",
    "  \"Target.createBrowserContext\": { browserContextId: \"context\" },",
    "  \"Target.createTarget\": { targetId: \"target\" },",
    "  \"Target.getTargetInfo\": { targetInfo: { targetId: \"target\", type: \"page\", title: \"Stored\", url: \"\", attached: false, canAccessOpener: false } },",
    "  \"SystemInfo.getProcessInfo\": { processInfo: [{ type: \"browser\", id: process.pid, cpuTime: 0 }] }",
    "}",
    // As JSON, with each apostrophe written as \u0027, since one would end the shell's quoting.
    `const refusals = ${JSON.stringify(refusals).replaceAll("'", "\\u0027")}`,
    ...(childOutlives === undefined ? [] : [
      // A child in the browser's process group, which ends `childOutlives`
      // milliseconds after the browser, creating the file
      // `STAND_IN_CHILD_EXITED` names first, unless it is killed before.
      "const childCode = `const parent = Number(process.argv[1])",
      "const alive = () => { try { process.kill(parent, 0); return true } catch { return false } }",
      "const timer = setInterval(() => {",
      "  if (alive()) return",
      "  clearInterval(timer)",
      "  setTimeout(() => {",
      "    if (process.env.STAND_IN_CHILD_EXITED) require(\"node:fs\").writeFileSync(process.env.STAND_IN_CHILD_EXITED, \"\")",
      "  }, " + String(childOutlives) + ")",
      "}, 10)`",
      "const child = require(\"node:child_process\").spawn(process.execPath, [\"-e\", childCode, String(process.pid)], { stdio: \"ignore\" })",
      "child.unref()",
      "results[\"SystemInfo.getProcessInfo\"].processInfo.push({ type: \"utility\", id: child.pid, cpuTime: 0 })"
    ]),
    "let closing = false",
    `let listsLate = ${listsLate?.from === "start"}`,
    // Its exit after a close, noted where the environment names a file, so a test can tell it from a kill.
    "const exit = () => {",
    "  if (process.env.STAND_IN_EXITED) require(\"node:fs\").writeFileSync(process.env.STAND_IN_EXITED, \"\")",
    "  process.exit(0)",
    "}",
    "let pending = \"\"",
    "process.stderr.write(\"Starting\\n\")",
    "commands.on(\"data\", (chunk) => {",
    "  pending += chunk",
    "  for (let end = pending.indexOf(\"\\0\"); end >= 0; end = pending.indexOf(\"\\0\")) {",
    "    const { id, method } = JSON.parse(pending.slice(0, end))",
    "    pending = pending.slice(end + 1)",
    "    const answer = refusals[method] === undefined",
    "      ? { id, result: results[method] ?? {} }",
    "      : { id, error: { code: -32602, message: refusals[method] } }",
    "    const reply = () => replies.write(JSON.stringify(answer) + \"\\0\")",
    `    if (method === "Target.createTarget") listsLate = ${listsLate !== undefined}`,
    `    if (method === "SystemInfo.getProcessInfo" && listsLate) {`,
    `      process.stderr.write("Holding the process list\\n")`,
    `      setTimeout(reply, ${listsLate?.by ?? 0})`,
    "    }",
    "    else reply()",
    "    if (method === \"Browser.close\") {",
    "      closing = true",
    `      replies.end(() => setTimeout(() => process.stderr.write("Asserted while shutting down\\n", exit), ${shutsDownIn}))`,
    "    }",
    "  }",
    "})",
    lingers === "forever"
      ? "setInterval(() => {}, 60000)"
      : lingers === "writes late"
      ? [
        "const fs = require(\"node:fs\")",
        "const userDataDir = process.argv.find((argument) => argument.startsWith(\"--user-data-dir=\")).slice(\"--user-data-dir=\".length)",
        "const isDirectory = (path) => { try { return fs.statSync(path).isDirectory() } catch { return false } }",
        "commands.on(\"end\", () => closing || setInterval(() => {",
        "  if (isDirectory(userDataDir)) return",
        "  try {",
        "    fs.mkdirSync(`${userDataDir}/Xrio Sessions/late`, { recursive: true })",
        "    fs.writeFileSync(`${userDataDir}/Xrio Sessions/late/data`, \"stored late\")",
        "  } catch {}",
        "  process.exit(0)",
        "}, 5))"
      ].join("\n")
      : `commands.on("end", () => closing || setTimeout(() => process.exit(0), ${lingers}))`,
    // The browser's arguments, as `process.argv`.
    "' -- \"$@\""
  ].join("\n"))
