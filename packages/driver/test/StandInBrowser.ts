// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { afterAll, beforeAll } from "@effect/vitest"
import { Cause, type Context, Deferred, Effect, Exit, Fiber, FileSystem, Path, type PlatformError } from "effect"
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
 * A new folder in `within`, removed with the scope, trying again while a
 * program's file there is still held, as on Windows. Its name holds an
 * apostrophe, so that every case that runs a stand-in runs that quoting.
 */
const standInFolder = Effect.fn("StandInBrowser.standInFolder")(function*(within: string) {
  return yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(within, "xrio-stand-in's-"))),
    (made) => Effect.promise(() => rm(made, { recursive: true, maxRetries: programRemovalRetries, retryDelay: 100 }))
  )
})

/**
 * The script a Windows program runs: the file `main.cjs` beside the path the
 * program was started by, which is each case's own link to the one program.
 * Through a `require` of its own, since a single executable application's
 * `require` loads only Node's built-in modules.
 */
const loader = [
  "const { createRequire } = require(\"node:module\")",
  "const { dirname, join } = require(\"node:path\")",
  "const main = join(dirname(process.execPath), \"main.cjs\")",
  "createRequire(main)(main)"
].join("\n")

/** Node built as a single executable application that runs `loader`, in a folder made in `within`. */
const builtProgram = Effect.fn("StandInBrowser.builtProgram")(
  function*(within: string, buildArguments: (config: string) => ReadonlyArray<string>) {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* standInFolder(within)
    const script = join(folder, "loader.cjs")
    const program = join(folder, "browser.exe")
    const config = join(folder, "sea.json")
    yield* fileSystem.writeFileString(script, loader)
    yield* fileSystem.writeFileString(
      config,
      JSON.stringify({ main: script, output: program, disableExperimentalSEAWarning: true })
    )
    // Ended, and waited for, should the build be interrupted, so that the folder's removal never meets it writing there.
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

/** Ends `ending`, waits for each, and dies with the cause of any that failed but by its interruption. */
const ended = Effect.fn("StandInBrowser.endKeepers")(function*(ending: ReadonlyArray<Fiber.Fiber<never>>) {
  const exits = yield* Effect.forEach(
    ending,
    (keeper) => Fiber.interrupt(keeper).pipe(Effect.andThen(Fiber.await(keeper)))
  )
  const failed = exits.find((exit) => Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
  return yield* failed === undefined || Exit.isSuccess(failed)
    ? Effect.void
    : Effect.failCause(failed.cause).pipe(Effect.orDie)
})

/** The Windows programs `windowsPrograms` builds. */
export interface WindowsPrograms {
  /**
   * The program built in `within`, which runs the file `main.cjs` beside the
   * path it is started by. The first ask builds it, and every later ask
   * waits for that build and gets the same file. A case interrupted while it
   * waits leaves the build running, for the next case. An ask still waiting
   * when the programs are removed ends, interrupted, and an ask made once
   * their removal has started fails, as a defect, since no removal would
   * then end its build or remove its folder.
   */
  readonly program: (within: string) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>
  /** Whether the program in `within` has been built. */
  readonly built: (within: string) => boolean
  /**
   * Ends each build still running, waits for it, and removes each program's
   * folder, failing, as a defect, when a folder could not be removed. The
   * removal goes on to its end when the caller is interrupted, and a later
   * call waits for it and ends as it did.
   */
  readonly remove: () => Effect.Effect<void>
}

/**
 * Windows programs built once each, with `buildArguments`, given the build's
 * configuration, the arguments Node builds with, until they are removed.
 */
export const windowsPrograms = (
  buildArguments: (config: string) => ReadonlyArray<string> = (config) => ["--build-sea", config]
): WindowsPrograms => {
  const builds = new Map<string, Deferred.Deferred<string, PlatformError.PlatformError>>()
  const done = new Set<string>()
  // Each keeps its program, with its folder, until the programs are removed.
  const keepers: Array<Fiber.Fiber<never>> = []
  let removal: Fiber.Fiber<void> | undefined

  /**
   * Records the build of `within` and starts its keeper, in one synchronous
   * step, so that no interruption can fall between them and leave a later ask
   * waiting on a build never started.
   */
  const startBuild = (within: string, context: Context.Context<FileSystem.FileSystem>) => {
    const made = Deferred.makeUnsafe<string, PlatformError.PlatformError>()
    builds.set(within, made)
    keepers.push(
      Effect.runForkWith(context)(
        builtProgram(within, buildArguments).pipe(
          Effect.tap(() => Effect.sync(() => done.add(within))),
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(made, exit)),
          Effect.andThen(Effect.never),
          // A build ended before it finished ends the asks that wait on it.
          Effect.onInterrupt(() => Deferred.interrupt(made)),
          Effect.scoped
        )
      )
    )
    return made
  }

  return {
    program: Effect.fn("StandInBrowser.windowsProgram")(function*(within: string) {
      const context = yield* Effect.context<FileSystem.FileSystem>()
      // Checked in the step that starts a build, so that none starts once the removal has taken its keepers.
      if (removal !== undefined) {
        return yield* Effect.die(new Error(`A program in ${within} was asked for after the programs were removed`))
      }
      return yield* Deferred.await(builds.get(within) ?? startBuild(within, context))
    }),
    built: (within) => done.has(within),
    remove: Effect.fn("StandInBrowser.remove")(function*() {
      // A fiber of its own, which the caller's interruption leaves running.
      removal ??= Effect.runFork(ended(keepers.splice(0)))
      // Ends as the removal did.
      return yield* yield* Fiber.await(removal)
    })
  }
}

/**
 * The temporary directory as this test file started with it, where its
 * stand-ins are made by default, so that a case that points the process's
 * temporary folder elsewhere still finds the program built before it.
 */
const temporaryDirectory = tmpdir()

/**
 * The programs the stand-ins of the test file running run on Windows, from
 * its first hook to its last, which `buildStandInsFirst` makes for it: one,
 * written once, where a program each would write a new copy of Node, about
 * 100 MB, for every case, a step that has stalled past a case's whole limit
 * on a CI runner. Removed once the file's cases have run, when none of its
 * stand-ins runs: each case ends its own before its folder is removed, and
 * the file's cases run one at a time. Windows refuses to remove only the
 * link a running process was started from, so no case's removal meets
 * another's stand-in.
 */
let programs: WindowsPrograms | undefined

/**
 * How long the build before a file's cases may take: far past its usual
 * 1.4 s, since on a CI runner it has taken past a case's whole limit.
 */
const buildLimit = 120_000

/**
 * Builds the programs this test file's stand-ins run on Windows before its
 * cases, one in each of `folders`, the temporary directory by default, so
 * that no case's limit holds a build, and removes them once the cases have
 * run. Every test file that makes a stand-in calls it once, at its top:
 * `nodeProgram` refuses a file that has not, on every system, so that a file
 * without it fails where it is written, not only on Windows. A file whose
 * stand-ins run only on other systems names no folder. A stand-in made in a
 * folder not named builds that folder's program when it is first asked for,
 * since a hard link stays on one volume.
 */
export const buildStandInsFirst = (folders: ReadonlyArray<string> = [temporaryDirectory]) => {
  // The file's own, taken up as its cases start, not as it is collected: run
  // without isolation, Vitest shares this module between files and collects
  // each file it runs before the first one's cases.
  const filePrograms = windowsPrograms()
  beforeAll(() => {
    programs = filePrograms
    return process.platform === "win32"
      ? Effect.runPromise(Effect.forEach(folders, filePrograms.program).pipe(Effect.provide(NodeServices.layer)))
      : undefined
  }, buildLimit)
  afterAll(() => {
    programs = undefined
    return Effect.runPromise(filePrograms.remove())
  })
}

/** Whether this test file's program in `within`, the temporary directory by default, has been built. */
export const standInProgramBuilt = (within: string = temporaryDirectory) => programs?.built(within) ?? false

/**
 * Writes a program that runs `source`, a Node script that finds the
 * browser's arguments in `process.argv`, from a file beside it: on Linux and
 * macOS a shell script that runs that file with `node`, by its path quoted for
 * the shell; on Windows, which starts no script by its `#!` line, a hard link
 * to the one program built in `within` for this test file: before its
 * cases, by `buildStandInsFirst`, in each folder that names, and in any other
 * folder when it is first asked for. The source is CommonJS, its
 * file named so, so that a folder inside an ES module package runs it the
 * same. Its folder, made in `within`, by default the temporary directory as
 * the test file started with it, is `standInFolder`'s.
 */
export const nodeProgram = Effect.fn("StandInBrowser.nodeProgram")(
  function*(source: string, within: string = temporaryDirectory) {
    // The file's own, as the stand-in is asked for.
    const filePrograms = programs
    if (filePrograms === undefined) {
      return yield* Effect.die(new Error("A test file that makes a stand-in calls buildStandInsFirst() first"))
    }
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* standInFolder(within)
    const main = join(folder, "main.cjs")
    yield* fileSystem.writeFileString(main, source)
    if (process.platform !== "win32") {
      const script = join(folder, "browser")
      yield* fileSystem.writeFileString(script, `#!/bin/sh\nexec node ${shellQuoted(main)} "$@"\n`)
      yield* fileSystem.chmod(script, 0o755)
      return script
    }
    const built = yield* filePrograms.program(within)
    const program = join(folder, "browser.exe")
    yield* fileSystem.link(built, program)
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
