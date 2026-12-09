// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
 * How many times the removal of a stand-in's folder is tried again, 100 ms
 * longer apart each time, about 5.5 s of waiting in all: Windows refuses to
 * delete a program's file for a while after its process has ended, while it
 * releases the image, or while a scanner reads a new program.
 */
const programRemovalRetries = 10

/** `text` as one word of a POSIX shell's command line, in single quotes. */
const shellQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * Writes a program that runs `source`, a Node script that finds the
 * browser's arguments in `process.argv`, from a file beside it: on Linux and
 * macOS a shell script that runs that file with `node`, by its path quoted for
 * the shell; on Windows, which starts no script by its `#!` line, a Node
 * single executable application made with `node --build-sea`. The source is
 * CommonJS, its file named so, so that a folder inside an ES module package
 * runs it the same. Its folder, made in `within`, the temporary directory by
 * default, has a name that holds an apostrophe, so that every case that runs
 * a stand-in runs that quoting. The folder is removed with the scope, trying
 * again while the program's file is still held, as on Windows. A build
 * interrupted is ended, and waited for, before that. `buildArguments`, where given,
 * names the arguments Node builds with in the folder, given the build's
 * configuration, in place of `--build-sea` and it.
 */
export const nodeProgram = Effect.fn("StandInBrowser.nodeProgram")(
  function*(
    source: string,
    within: string = tmpdir(),
    buildArguments: (config: string) => ReadonlyArray<string> = (config) => ["--build-sea", config]
  ) {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(within, "xrio-stand-in's-"))),
      (made) => Effect.promise(() => rm(made, { recursive: true, maxRetries: programRemovalRetries, retryDelay: 100 }))
    )
    const main = join(folder, "main.cjs")
    yield* fileSystem.writeFileString(main, source)
    if (process.platform !== "win32") {
      const script = join(folder, "browser")
      yield* fileSystem.writeFileString(script, `#!/bin/sh\nexec node ${shellQuoted(main)} "$@"\n`)
      yield* fileSystem.chmod(script, 0o755)
      return script
    }
    const program = join(folder, "browser.exe")
    const config = join(folder, "sea.json")
    yield* fileSystem.writeFileString(
      config,
      JSON.stringify({ main, output: program, disableExperimentalSEAWarning: true })
    )
    // Ended, and waited for, should the setup be interrupted, so that the folder's removal never meets it writing there.
    yield* Effect.callback<void>((resume) => {
      const builder = execFile(
        process.execPath,
        buildArguments(config),
        { cwd: folder },
        (error) => resume(error === null ? Effect.void : Effect.die(error))
      )
      return Effect.callback<void>((ended) => {
        if (builder.exitCode !== null || builder.signalCode !== null) return ended(Effect.void)
        builder.once("exit", () => ended(Effect.void))
        builder.kill()
      })
    })
    return program
  }
)

/**
 * A browser that answers on the DevTools pipes what a launch and a launcher
 * ask of it, prints a line as it starts, closes the pipes when asked to
 * close and, `shutsDownIn` milliseconds later, prints another line and exits,
 * as a process asserting while the browser shuts down does, first creating
 * the file `STAND_IN_EXITED` names in its environment, if it names one. On
 * Windows, it keeps its user data directory's `lockfile` open while it runs,
 * as Chromium does there.
 * With `childOutlives`, it starts a child process in its process group,
 * which it lists in `SystemInfo.getProcessInfo`, which runs in the user
 * data directory, which Windows then lets no one remove, as it does a file
 * Chromium keeps open there, and which ends that many
 * milliseconds after it, creating the file `STAND_IN_CHILD_EXITED` names
 * first, unless it is killed before. With `listsLate`, it answers `SystemInfo.getProcessInfo` `by`
 * milliseconds late, from its start or once a target has been made, before
 * which the launch's own reads are answered at once, and says
 * `Holding the process list` on its stderr as it holds each. With `ignoresClose`, it
 * answers `Browser.close` and goes on running, as a browser that hangs while
 * it shuts down does. Once its pipes close without being asked to close, as
 * when the process that launched it has ended, it exits after `lingers`
 * milliseconds, or never, or once a file is at the path `until` names, or, if it
 * `writes late`, once its user data directory is no longer a directory,
 * after writing a file into it as a writer that finishes late does, making
 * the directories of its file first. It refuses each command `refusals`
 * names, with the message given, as DevTools refuses invalid parameters.
 */
export const standInBrowser = (
  lingers: number | "forever" | { readonly until: string } | "writes late" = 0,
  shutsDownIn: number | "ignoresClose" = 300,
  childOutlives?: number,
  listsLate?: { readonly by: number; readonly from: "start" | "target" },
  refusals: Readonly<Record<string, string>> = {}
) =>
  nodeProgram([
    // Sockets, which never block a thread on the pipes, so that the process can exit.
    "const net = require(\"node:net\")",
    "const fs = require(\"node:fs\")",
    "const commands = new net.Socket({ fd: 3, readable: true, writable: false })",
    "const replies = new net.Socket({ fd: 4, readable: false, writable: true })",
    "replies.on(\"error\", () => {})",
    "const userDataDir = process.argv.find((argument) => argument.startsWith(\"--user-data-dir=\")).slice(\"--user-data-dir=\".length)",
    "if (process.platform === \"win32\") fs.openSync(`${userDataDir}/lockfile`, \"w\")",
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
      // A child in the browser's process group, which runs in the user data
      // directory and ends `childOutlives` milliseconds after the browser,
      // creating the file `STAND_IN_CHILD_EXITED` names first, unless it is
      // killed before. Detached on Windows, where Node puts a child it does not
      // detach in a job that Windows ends with its parent, which the browser's
      // own child processes outlive.
      "const childCode = `const parent = Number(process.argv[1])",
      "const alive = () => { try { process.kill(parent, 0); return true } catch { return false } }",
      "const timer = setInterval(() => {",
      "  if (alive()) return",
      "  clearInterval(timer)",
      "  setTimeout(() => {",
      "    if (process.env.STAND_IN_CHILD_EXITED) require(\"node:fs\").writeFileSync(process.env.STAND_IN_CHILD_EXITED, \"\")",
      "  }, " + String(childOutlives) + ")",
      "}, 10)`",
      // Node itself, since a Windows program's own `process.execPath` is that program.
      `const child = require("node:child_process").spawn(${
        JSON.stringify(process.execPath)
      }, ["-e", childCode, String(process.pid)], { stdio: "ignore", cwd: userDataDir, detached: process.platform === "win32" })`,
      "child.unref()",
      "results[\"SystemInfo.getProcessInfo\"].processInfo.push({ type: \"utility\", id: child.pid, cpuTime: 0 })"
    ]),
    "let closing = false",
    `let listsLate = ${listsLate?.from === "start"}`,
    // Its exit after a close, noted where the environment names a file, so a test can tell it from a kill.
    "const exit = () => {",
    "  if (process.env.STAND_IN_EXITED) fs.writeFileSync(process.env.STAND_IN_EXITED, \"\")",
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
    shutsDownIn === "ignoresClose"
      ? "      setInterval(() => {}, 60000)"
      : `      replies.end(() => setTimeout(() => process.stderr.write("Asserted while shutting down\\n", exit), ${shutsDownIn}))`,
    "    }",
    "  }",
    "})",
    lingers === "forever"
      ? "setInterval(() => {}, 60000)"
      : lingers === "writes late"
      ? [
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
      : typeof lingers === "object"
      ? `commands.on("end", () => closing || setInterval(() => fs.existsSync(${
        JSON.stringify(lingers.until)
      }) && process.exit(0), 50))`
      : `commands.on("end", () => closing || setTimeout(() => process.exit(0), ${lingers}))`
  ].join("\n"))
