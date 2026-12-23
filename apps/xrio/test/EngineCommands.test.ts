// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool, Storage } from "@xrio-ai/engine"
import { Machine } from "@xrio-ai/engine/Machine"
import { executableOfBuildCarrying, forVersion, libraryInto } from "@xrio-ai/engine/test/BuildFolder"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { listen } from "@xrio-ai/engine/test/Servers"
import { Duration, Effect, FileSystem, Option, Redacted, Schema } from "effect"
import { execFile, spawn } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { vi } from "vitest"
import { EngineOutdated, type EngineSettings, toErrorBody } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { EngineOfAnotherRelease } from "../src/EngineConnection.ts"
import { anotherReleaseLine, logFileLine, runningLine, stoppedLine, storageLine } from "../src/EngineLines.ts"
import * as EngineProof from "../src/EngineProof.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineNotRunning, engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as LogFile from "../src/LogFile.ts"
import { machineWarningWait } from "../src/MachineWarning.ts"
import { printableLine } from "../src/Output.ts"
import * as ProcessState from "../src/ProcessState.ts"
import * as RunningEngine from "../src/RunningEngine.ts"
import { settingValue } from "../src/SettingsDigest.ts"
import { version } from "../src/Version.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { readFailedReason, readsFailing } from "./FileSystemChange.ts"
import {
  type Answered,
  type Asked,
  askedFor,
  description,
  engineAnswer,
  newKey,
  proofAnswer,
  standIn,
  unauthorized
} from "./HeldEngine.ts"
import { letOthers } from "./PrivateEntries.ts"
import { withVariable } from "./ProcessVariable.ts"
import { xrio } from "./Xrio.ts"

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/**
 * A state directory of the test's own, opened as an Engine opens one, so
 * that it is private, and on Windows passes its access list on to what is
 * made in it, and resolved as Storage resolves one.
 */
const stateDirectory = openedStateDirectory

/**
 * A folder name that the cleaning of URL secrets reads, with the path before
 * it, as a URL whose fragment, from a later `#`, runs to the end of the line:
 * by its colon; or on Windows, which allows none in a name, by the drive's.
 */
const readsAsScheme = process.platform === "win32" ? "archive-2026" : "archive:2026"

/** Whether this system allows a folder's name to hold a colon, a line feed or a `?`: Windows allows none. */
const namesTakeAnyCharacter = process.platform !== "win32"

/** Runs `xrio <args>` as a process of its own, with `env` over a bare environment, to its end. */
const xrioProcess = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  Effect.callback<{ readonly code: number; readonly stdout: string; readonly stderr: string }>((resume) => {
    execFile(
      process.execPath,
      [main, ...args],
      { env: { PATH: process.env["PATH"] ?? "", ...env } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1
        resume(Effect.succeed({ code, stdout, stderr }))
      }
    )
  })

describe("Finder.findOrStart with an Engine running", () => {
  it.live("finds it whatever the variables for one it would start, a variable too long or an XRIO_PORT no port", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const { holder } = yield* standIn(directory, engineAnswer)
      const tooLong = { XRIO_ALLOW: "a".repeat(Finder.maxVariableBytes) }
      assert.strictEqual((yield* Finder.findOrStart(directory, { variables: tooLong })).pid, holder.child.pid)
      const found = yield* withVariable("XRIO_PORT", "port-text-9", Finder.findOrStart(directory))
      assert.strictEqual(found.pid, holder.child.pid)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** A webhook's secret of 32 bytes of `fill`. */
const webhookSecretOf = (fill: number) => `whsec_${Buffer.alloc(32, fill).toString("base64")}`
const engines = webhookSecretOf(1)
const others = webhookSecretOf(2)

/**
 * The stand-in's answers, but that it says it runs with the settings form
 * this `xrio` reads and `webhookSecret` as the digest of `engineSecret`,
 * keyed with its key file's key, as an Engine gives it, or `null` for none.
 */
const signingWith = (engineSecret: string | undefined) => (asked: Asked): Answered =>
  asked.keyed && asked.url === "/v1/engine"
    ? {
      status: 200,
      body: JSON.stringify({
        data: {
          ...description,
          settings: {
            form: 1,
            values: { maxAge: 0, webhookSecret: settingValue(asked.key, "webhookSecret", engineSecret ?? null) }
          }
        },
        meta: { requestId: "r4" }
      })
    }
    : engineAnswer(asked)

/**
 * `xrio mcp` on `directory`, with `variables`, as a process of its own whose
 * standard input is closed, so that the relay ends at once once it has
 * connected, and its exit code and what it wrote. It reads an empty config
 * file of the test's own, with a home folder, XDG folders and Windows'
 * folders of the test's own, so that no settings file of the developer's is
 * read; and it is ended by SIGKILL when the scope closes, if it still runs.
 */
const mcp = (directory: string, variables: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const home = yield* fileSystem.makeTempDirectoryScoped()
    const config = join(home, "xrio.yaml")
    yield* fileSystem.writeFileString(config, "")
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(process.execPath, [main, "mcp"], {
          cwd: home,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: join(home, "config"),
            XDG_CACHE_HOME: join(home, "cache"),
            XDG_DATA_HOME: join(home, "data"),
            LOCALAPPDATA: join(home, "local"),
            XRIO_CONFIG: config,
            XRIO_STATE_DIRECTORY: directory,
            ...variables
          },
          stdio: ["ignore", "pipe", "pipe"]
        })
      ),
      // Waited for, so that the folders the scope removes after it are no longer held open by it.
      (started) => EngineRecordProcess.kill(started)
    )
    return yield* Effect.callback<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>(
      (resume) => {
        const written = { stdout: "", stderr: "" }
        child.stdout.on("data", (chunk: Buffer) => written.stdout += chunk.toString("utf8"))
        child.stderr.on("data", (chunk: Buffer) => written.stderr += chunk.toString("utf8"))
        child.once("close", (code) => resume(Effect.succeed({ code, ...written })))
      }
    )
  })

/**
 * The time each case below that runs `xrio mcp` against a stand-in has: 90 s.
 * Each case runs the command once, where a case ran it for each webhook
 * secret, twice, and for each answer, three times: at their slowest green
 * times measured on a hosted Windows runner, 33.8 s and 43.0 s, and past
 * 60 s on a slow runner. No run was timed alone: the larger of the two
 * cases' averages a run is 16.9 s, of which 90 s is about 5 times.
 */
const mcpCaseLimit = 90_000

/** The answer of the stand-in that gives `answer` when asked its description with its key, and as an Engine otherwise. */
const answeringSettings = (answer: Answered) => (each: Asked): Answered =>
  each.keyed && each.url === "/v1/engine" ? answer : engineAnswer(each)

/**
 * Answers this `xrio` cannot read, of an Engine that says its settings in a
 * newer form and of one that gives no description, which `xrio mcp` uses
 * neither of, whatever its settings.
 */
const unreadableAnswers: ReadonlyArray<readonly [string, (each: Asked) => Answered]> = [
  [
    "that says its settings in a newer form",
    answeringSettings({
      status: 200,
      body: JSON.stringify({
        data: { ...description, settings: { form: 2, values: { webhookSecret: null } } },
        meta: { requestId: "r5" }
      })
    })
  ],
  ["whose answer is no description", answeringSettings({ status: 500, body: "" })]
]

describe("xrio mcp with an Engine running", () => {
  for (const [whose, engineSecret] of [["another secret", engines], ["none", undefined]] as const) {
    it.live(
      `refuses an Engine that signs webhooks with ${whose} where this command has one, naming the setting and neither secret`,
      () =>
        Effect.gen(function*() {
          const directory = yield* stateDirectory
          const { received } = yield* standIn(directory, signingWith(engineSecret))
          const ran = yield* mcp(directory, { XRIO_WEBHOOK_SECRET: others })
          assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
          assert.strictEqual(ran.stdout, "")
          assert.include(ran.stderr, "The running Engine runs with other settings than this command's: webhookSecret")
          assert.include(ran.stderr, "Run xrio stop with this command's settings")
          for (const text of [engines, others]) assert.notInclude(ran.stderr, text.slice("whsec_".length))
          assert.include(askedFor(received), "GET /v1/engine")
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      mcpCaseLimit
    )
  }

  it.live(
    "refuses an Engine that says no settings, naming webhookSecret and why, and neither secret",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* standIn(directory, engineAnswer)
        const ran = yield* mcp(directory, { XRIO_WEBHOOK_SECRET: others })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        assert.include(
          ran.stderr,
          "The running Engine does not say the settings it runs with in a form this xrio reads, so its webhookSecret "
            + "could not be compared with this command's: its answer, when asked them, gives none. Run xrio stop with "
            + "this command's settings"
        )
        assert.notInclude(ran.stderr, others.slice("whsec_".length))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )

  for (const [which, answer] of unreadableAnswers) {
    it.live(
      `refuses an Engine ${which}, with a webhooks' secret of its own or none, and sends it no message`,
      () =>
        Effect.gen(function*() {
          for (const variables of [{ XRIO_WEBHOOK_SECRET: others }, {}]) {
            const directory = yield* stateDirectory
            const { received } = yield* standIn(directory, answer)
            const ran = yield* mcp(directory, variables)
            assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
            assert.include(
              ran.stderr,
              "runs a release of xrio it does not name, and this command is xrio "
                + `${version}; it was not stopped for one of this release to start, since its answer, when asked what `
                + "it is, is not one this xrio reads"
            )
            assert.notInclude(askedFor(received), "POST /mcp")
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      mcpCaseLimit
    )
  }

  it.live(
    "ends with engine_outdated's code and words where the Engine is older than its state directory's database",
    () =>
      Effect.gen(function*() {
        const message = "The database is at version 19 of its schema, from a newer release of xrio, and this Engine " +
          "knows 18, so it reads and writes nothing more there: stop this older xrio, or start it again on the newer " +
          "release"
        const outdated = new EngineOutdated({ message, databaseVersion: 19, knownVersion: 18 })
        // With a webhook secret, which the check compares, and with none, the default.
        for (const variables of [{ XRIO_WEBHOOK_SECRET: others }, {}]) {
          const directory = yield* stateDirectory
          yield* standIn(directory, (asked) =>
            asked.keyed && asked.url === "/v1/engine"
              ? { status: 503, body: JSON.stringify(toErrorBody(outdated, "r6")) }
              : engineAnswer(asked))
          const ran = yield* mcp(directory, variables)
          assert.strictEqual(ran.code, exitCodes.engine_outdated, ran.stderr)
          assert.strictEqual(ran.stdout, "")
          assert.include(ran.stderr, message)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "uses an Engine that signs with its own secret, and, with none of its own, one that signs with any",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const { received } = yield* standIn(directory, signingWith(engines))
        const same = yield* mcp(directory, { XRIO_WEBHOOK_SECRET: engines })
        assert.strictEqual(same.code, 0, same.stderr)
        assert.include(askedFor(received), "GET /v1/engine")
        // With no secret of its own, the Engine is used with its own settings, as before; it is still asked what it
        // is, which tells of an Engine older than its database, and its settings are not compared.
        const asked = received.length
        const none = yield* mcp(directory, {})
        assert.strictEqual(none.code, 0, none.stderr)
        assert.include(askedFor(received.slice(asked)), "GET /v1/engine")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})

/**
 * `xrio status` and `xrio stop` on a holder of `directory` that answers as an
 * Engine does: named, then stopped, and only once it proved itself.
 */
const nameAndStop = (directory: string) =>
  Effect.gen(function*() {
    const { holder, received } = yield* standIn(directory, engineAnswer)
    // The log file an Engine started in the background writes, which the status names last.
    const logFile = join(directory, LogFile.fileName)
    writeFileSync(logFile, "")
    const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
    assert.strictEqual(status.code, 0, status.stderr)
    assert.include(status.stdout, `An Engine runs on ${printableLine(directory)}: process ${holder.child.pid}`)
    // Then what it says of itself, asked after its proof, on a line of its own.
    assert.include(
      status.stdout,
      "\nIt runs Xrio Browser 156.0.8078.80; the release check warns: A newer security build of Xrio Browser, "
        + "156.0.8078.95, is available: this Engine runs 156.0.8078.80\n"
    )
    assert.isTrue(status.stdout.endsWith(`\n${logFileLine(logFile)}\n`), status.stdout)
    // Its proof first, with no key; then what it says of itself, which carries the key on a new connection, a
    // stated limit.
    assert.deepStrictEqual(askedFor(received), ["POST /v1/engine/proof", "GET /v1/engine"])
    assert.isUndefined(received[0]?.headers.authorization)
    const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
    assert.strictEqual(stop.code, 0, stop.stderr)
    assert.include(
      stop.stdout,
      `Asked the Engine on ${
        printableLine(directory)
      } to stop at its URL, and its process ${holder.child.pid} has ended`
    )
    // Asked to stop by request, once proven, with no key, and signaled by no one but the stand-in that took it.
    assert.deepStrictEqual(askedFor(received).slice(2), [
      "POST /v1/engine/proof",
      "POST /v1/engine/challenge",
      "POST /v1/engine/stop"
    ])
    assert.isTrue(received.slice(2).every((request) => request.headers.authorization === undefined), "a key was sent")
    // The holder has ended: its exit reaches this process as an event, which may come a moment after `xrio stop`
    // saw the process gone.
    yield* EngineRecordProcess.exited(holder.child).pipe(
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
    )
    assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
  })

describe("xrio status and xrio stop", () => {
  // Only on Linux does the browser present Personas, whose library a machine can be too small for.
  it.effect.skipIf(process.platform !== "linux")(
    "status says, with no Engine running, what Sessions present where the machine is too small for every Windows device",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const browser = yield* executableOfBuildCarrying()
        const status = (
          machine: { readonly threads: number; readonly architecture: "x86"; readonly memory: number },
          named = browser
        ) =>
          xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory, XRIO_BROWSER_PATH: named } }).pipe(
            Effect.provideService(Machine, machine)
          )
        const warned = "For an Engine started with these settings: Sessions present Linux rather than Windows, the "
          + "default: no Windows device in the Persona library fits this machine's 4 CPU threads, and Windows needs at "
          + "least 8 CPU threads and more than 6 GiB of memory.\n"
        const small = yield* status({ threads: 4, architecture: "x86", memory: 16 })
        assert.strictEqual(small.code, engineNotRunning, small.stderr)
        assert.strictEqual(small.stdout, warned)
        // A browser named alone is the file PATH holds of it, as the Engine launches it, whose library is beside it.
        // The command runs in this process, whose own PATH the browser's look reads, so it is set here and put back.
        yield* (yield* FileSystem.FileSystem).writeFileString(browser, "", { mode: 0o755 })
        const onPath = yield* withVariable(
          "PATH",
          `${dirname(browser)}:${process.env["PATH"] ?? ""}`,
          status({ threads: 4, architecture: "x86", memory: 16 }, basename(browser))
        )
        assert.strictEqual(onPath.stdout, warned)
        const tiny = yield* status({ threads: 2, architecture: "x86", memory: 16 })
        assert.strictEqual(tiny.code, engineNotRunning, tiny.stderr)
        assert.match(
          tiny.stdout,
          /^For an Engine started with these settings: No Session can start: no device in the Persona library fits this machine's 2 CPU threads: /
        )
        // A library whose folder never answers, as on a share that stalls, holds status no longer than the look's
        // wait: it ends as it would, with nothing said of the machine.
        const started = Date.now()
        const stalled = yield* xrio(["status"], {
          env: { XRIO_STATE_DIRECTORY: directory, XRIO_BROWSER_PATH: browser },
          fileSystem: (live) => ({
            readDirectory: (path, options) =>
              path === join(dirname(browser), "personas") ? Effect.never : live.readDirectory(path, options)
          })
        }).pipe(Effect.provideService(Machine, { threads: 4, architecture: "x86", memory: 16 }))
        assert.strictEqual(stalled.code, engineNotRunning, stalled.stderr)
        assert.strictEqual(stalled.stdout, "")
        assert.isBelow(Date.now() - started, Duration.toMillis(machineWarningWait) + 5000)
        // With no browser named, the build this release runs by default, which a look resolves from the browser
        // directory, reading its library; a library whose folder never answers holds that look no longer either.
        const releaseRuns = yield* SessionPool.runnableBuilds()
        const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
        const defaultFile = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
        const browsers = join(yield* stateDirectory, "browsers")
        mkdirSync(join(browsers, library), { recursive: true, mode: 0o700 })
        writeFileSync(join(browsers, library, "chrome"), "#!/bin/sh\n", { mode: 0o700 })
        libraryInto(join(browsers, library), forVersion(library))
        writeFileSync(join(browsers, defaultFile), JSON.stringify({ version: library, executable: "chrome" }))
        const byDefault = (fileSystem?: (live: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>) =>
          xrio(["status"], {
            env: { XRIO_STATE_DIRECTORY: directory, XRIO_BROWSER_DIRECTORY: browsers, XRIO_BROWSER_PATH: undefined },
            ...(fileSystem === undefined ? {} : { fileSystem })
          }).pipe(Effect.provideService(Machine, { threads: 4, architecture: "x86", memory: 16 }))
        assert.strictEqual((yield* byDefault()).stdout, warned)
        const defaultStarted = Date.now()
        const defaultStalled = yield* byDefault((live) => ({
          readDirectory: (path, options) =>
            path === join(browsers, library, "personas") ? Effect.never : live.readDirectory(path, options)
        }))
        assert.strictEqual(defaultStalled.code, engineNotRunning, defaultStalled.stderr)
        assert.strictEqual(defaultStalled.stdout, "")
        assert.isBelow(Date.now() - defaultStarted, Duration.toMillis(machineWarningWait) + 5000)
        // A machine the default fits is told nothing.
        const fits = yield* status({ threads: 8, architecture: "x86", memory: 8 })
        assert.strictEqual(fits.code, engineNotRunning, fits.stderr)
        assert.strictEqual(fits.stdout, "")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The stalled look alone takes its whole wait, past Vitest's 5 s for a case.
    60_000
  )

  it.effect("say no Engine runs on a state directory that does not exist, and create none", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const missing = join(yield* stateDirectory, "missing")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineNotRunning, command)
        assert.include(ran.stderr, printableLine(`No Engine runs on ${missing}, which does not exist`), command)
        assert.strictEqual(ran.stdout, "", command)
      }
      assert.isFalse(yield* fileSystem.exists(missing))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("name a state directory as a line writes it, a backslash before a u doubled", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // On Windows the backslash before user-temp is the separator; elsewhere it is a character of the folder's name.
      const parent = join(yield* stateDirectory, process.platform === "win32" ? "user-temp" : "a\\user-temp")
      yield* fileSystem.makeDirectory(parent)
      const missing = join(parent, "missing")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineNotRunning, command)
        assert.include(ran.stderr, printableLine(`No Engine runs on ${missing}, which does not exist`), command)
        assert.include(ran.stderr, "\\\\user-temp", command)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("say a state directory that is a file cannot be used, in the words shared for finding an Engine", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = join(yield* stateDirectory, "state")
      yield* fileSystem.writeFileString(file, "")
      const line = storageLine(new Storage.StorageUnavailable({ path: file, reason: "it is not a folder" }), "Find")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: file } })
        assert.strictEqual(ran.code, engineUnavailable, command)
        assert.strictEqual(ran.stderr, `xrio: ${printableLine(line)}\n`, command)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("say no Engine runs on a state directory no Engine holds", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      // A folder as one only xrio fetch has run on: its mode as the user left it, and no lock file. On Windows, where a
      // folder's mode is its read-only attribute alone, the one Node gives.
      yield* fileSystem.chmod(directory, 0o755)
      const mode = (yield* fileSystem.stat(directory)).mode & 0o777
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(ran.code, engineNotRunning, command)
        assert.include(ran.stderr, printableLine(`No Engine runs on ${directory}`), command)
      }
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      assert.strictEqual((yield* fileSystem.stat(directory)).mode & 0o777, mode)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("xrio status names the log file an Engine started in the background left, with none running, and no folder of its name", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      const before = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(before.stdout, "", "no line before there is a log file")
      const file = join(directory, LogFile.fileName)
      // A folder of the log file's name, which the Engine writes no log to.
      yield* fileSystem.makeDirectory(file)
      const folder = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(folder.stdout, "", "no line for a folder")
      yield* fileSystem.remove(file, { recursive: true })
      yield* fileSystem.writeFileString(file, "")
      const ran = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(ran.code, engineNotRunning)
      assert.include(ran.stderr, printableLine(`No Engine runs on ${directory}`))
      assert.strictEqual(ran.stdout.trim(), logFileLine(file))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "neither name nor stop a process that holds the state directory but does not answer at its record's URL",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const fileSystem = yield* FileSystem.FileSystem
        // Its record names a port where nothing listens, as a process that is not the Engine it claims would.
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
        assert.strictEqual(holder.line, "held")
        // Its key file, as an Engine writes one before it listens.
        const keyFile = join(directory, KeyFile.fileName)
        const key = newKey()
        yield* fileSystem.writeFileString(keyFile, key, { mode: 0o600 })
        const before = (yield* fileSystem.readDirectory(directory)).toSorted()
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, engineUnavailable)
        assert.include(
          status.stderr,
          printableLine(`An Engine holds ${directory} but was not found running within 10s`)
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable)
        assert.include(stop.stderr, "so it was not asked to stop")
        // A SIGTERM would have ended the holder, which lets the state directory go as it ends.
        yield* Effect.sleep("500 millis")
        assert.strictEqual((yield* EngineRecord.look(directory))._tag, "Running", "the holder still holds it")
        // Neither command wrote in the state directory, nor removed anything there.
        assert.deepStrictEqual((yield* fileSystem.readDirectory(directory)).toSorted(), before)
        assert.strictEqual(yield* fileSystem.readFileString(keyFile), key)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live("name the key file, not the record, when the key file cannot be used", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
      assert.strictEqual(holder.line, "held")
      const keyFile = join(directory, KeyFile.fileName)
      yield* fileSystem.writeFileString(keyFile, newKey())
      yield* letOthers(keyFile, "read")
      const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(status.code, engineUnavailable)
      assert.include(
        status.stderr,
        printableLine(
          `The key file ${keyFile} cannot be used: ${
            process.platform === "win32" ? "other users may read it" : "the group or other users have rights to it"
          }`
        )
      )
      assert.notInclude(status.stderr, "record")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live(
    "say no Engine runs, with 14, when the Engine's process is gone once the request to stop gets no answer",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // An Engine that ends as it is asked to stop: the connection ends with no answer.
        yield* standIn(directory, (asked) => asked.url === "/v1/engine/stop" ? "drop" : engineAnswer(asked))
        // A process that has ended and been reaped, whose id no process has now: the record names it, as the
        // record of an Engine that ended as it was asked to stop would, in this process's process-id namespace, as
        // `xrio serve` writes its own.
        const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
        yield* EngineRecordProcess.exited(gone)
        const found = yield* EngineRecord.look(directory)
        const url = found._tag === "Running" ? found.record.url : ""
        const pidNamespace = yield* ProcessState.currentPidNamespace()
        writeFileSync(
          join(directory, EngineRecord.recordFileName),
          JSON.stringify({ pid: gone.pid, url, ...(pidNamespace === undefined ? {} : { pidNamespace }) }),
          { mode: 0o600 }
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineNotRunning, stop.stderr)
        assert.include(
          stop.stderr,
          `process ${gone.pid}, could not be confirmed: no answer came from its URL, so whether it reached the Engine `
            + "and whether it is stopping are not known; its process has ended since"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "name and stop a holder that answers as an Engine does, and only once it has",
    () => Effect.flatMap(stateDirectory, nameAndStop).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "name and stop a holder of a state directory whose path a line writes with a backslash doubled",
    () =>
      Effect.gen(function*() {
        // On Windows the backslash before user-temp is the separator; elsewhere it is a character of the folder's name.
        const parent = join(yield* stateDirectory, process.platform === "win32" ? "user-temp" : "a\\user-temp")
        const directory = yield* Storage.openStateDirectory(join(parent, "state"))
        assert.notStrictEqual(printableLine(directory), directory)
        yield* nameAndStop(directory)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live("say an Engine that does not say what it runs runs, with exit code 0", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // Its proof, and nothing it says of itself, as a server that does not serve the route.
      const { holder } = yield* standIn(
        directory,
        (asked) => asked.url === "/v1/engine" ? { status: 404, body: "{}" } : engineAnswer(asked)
      )
      const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(status.code, 0, status.stderr)
      const [running, said, ...rest] = status.stdout.split("\n")
      assert.include(
        running,
        `An Engine runs on ${printableLine(directory)}: process ${holder.child.pid}, at http://127.0.0.1:`
      )
      assert.strictEqual(said, "It did not say which browser it runs or what its release check has found")
      assert.deepStrictEqual(rest, [""])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live(
    "say an Engine older than its state directory's database runs, that it is, and what to do, with engine_outdated's code",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const message = "The database is at version 19 of its schema, from a newer release of xrio, and this Engine " +
          "knows 18, so it reads and writes nothing more there: stop this older xrio, or start it again on the newer " +
          "release"
        const outdated = new EngineOutdated({ message, databaseVersion: 19, knownVersion: 18 })
        const { holder } = yield* standIn(
          directory,
          (asked) =>
            asked.keyed && asked.url === "/v1/engine"
              ? { status: 503, body: JSON.stringify(toErrorBody(outdated, "r7")) }
              : engineAnswer(asked)
        )
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, exitCodes.engine_outdated, status.stderr)
        assert.include(
          status.stdout,
          `An Engine runs on ${printableLine(directory)}: process ${holder.child.pid}, at http://127.0.0.1:`
        )
        assert.include(status.stderr, message)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live.runIf(namesTakeAnyCharacter)(
    "write the state directory's path without a URL's secrets a folder of it holds, naming and stopping it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder whose path holds a URL with a password, as a path the system resolved writes `https://u:p@host`.
        const base = yield* stateDirectory
        const directory = join(base, "https:", "reader:sample-password@example.test", "state")
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        assert.notInclude(status.stdout, "sample-password")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `process ${holder.child.pid}`)
        assert.notInclude(stop.stdout, "sample-password")
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "keep the process and URL whole in their lines when the state directory's path reads as a URL with a fragment",
    () =>
      Effect.gen(function*() {
        // A folder name the cleaning of URL secrets reads as a URL whose fragment runs to the end of the line.
        // Made as an Engine makes a state directory, so that on Windows it is private, taking nothing from the
        // folder above it.
        const directory = yield* Storage.openStateDirectory(join(yield* stateDirectory, "states", readsAsScheme, "#2"))
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        const { url } = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
          readFileSync(join(directory, EngineRecord.recordFileName), "utf8")
        )
        assert.include(status.stdout, `: process ${holder.child.pid}, at ${url}`)
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `, and its process ${holder.child.pid} has ended`)
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live.runIf(namesTakeAnyCharacter)(
    "cut a URL's query a line break in the state directory's path would hide, keeping the process",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder `https:` holding one whose name has a line feed before a query: read line by line, the query would
        // be on a line with no URL before it.
        const directory = join(yield* stateDirectory, "https:", "reader.example\n?token=sample-secret")
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `: process ${holder.child.pid}, at http://127.0.0.1:`)
        assert.notInclude(status.stdout, "sample-secret")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `, and its process ${holder.child.pid} has ended`)
        assert.notInclude(stop.stdout, "sample-secret")
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect("say a state directory under a path that reads as a URL with a fragment does not exist, saying so whole", () =>
    Effect.gen(function*() {
      const missing = join(yield* stateDirectory, "states", "archive:2026", "#2", "state")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineNotRunning, ran.stderr)
        assert.include(ran.stderr, ", which does not exist")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "take a 200 that is not an Engine's proof for no Engine answering, and stop nothing",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // As a development server with a fallback route answers every path.
        const { holder } = yield* standIn(directory, () => ({ status: 200, body: "<!doctype html><p>Welcome</p>" }))
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, engineUnavailable)
        assert.include(status.stderr, "was not found running within 10s")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable)
        assert.isNull(holder.child.exitCode)
        assert.strictEqual((yield* EngineRecord.look(directory))._tag, "Running", "the holder still holds it")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "send the proof's request and the one for what it says of itself straight to the Engine, never through a proxy",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const { holder, received } = yield* standIn(directory, engineAnswer)
        // A proxy of the test's own, which records what reaches it, as Node's environment proxy would be used.
        const proxied: Array<string> = []
        const proxy = createServer((request, response) => {
          proxied.push(`${request.method} ${request.url}`)
          response.writeHead(502)
          response.end()
        })
        const proxyPort = yield* listen(proxy, new Set<Socket>())
        const configFile = join(yield* stateDirectory, "xrio.yaml")
        yield* fileSystem.writeFileString(configFile, "")
        const status = yield* xrioProcess(["status"], {
          XRIO_STATE_DIRECTORY: directory,
          XRIO_CONFIG: configFile,
          HOME: yield* stateDirectory,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          http_proxy: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: "",
          no_proxy: ""
        })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        assert.deepStrictEqual(proxied, [])
        assert.deepStrictEqual(askedFor(received), ["POST /v1/engine/proof", "GET /v1/engine"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "take a record only once the Engine at its URL has proven it is the record's process, and found it the same",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const recordFile = join(directory, EngineRecord.recordFileName)
        // An Engine that replaced the holder's record between a client's read and its answer, as one started after a
        // killed Engine does: the holder's process must not be named for it.
        let replaced = false
        const { holder } = yield* standIn(directory, (asked) => {
          if (!replaced) {
            replaced = true
            const url = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
              readFileSync(recordFile, "utf8")
            ).url
            writeFileSync(recordFile, JSON.stringify({ pid: process.pid, url }), { mode: 0o600 })
          }
          return engineAnswer(asked)
        })
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.notInclude(status.stdout, `process ${holder.child.pid},`)
        assert.include(status.stdout, `process ${process.pid},`)
        assert.isTrue(yield* fileSystem.exists(recordFile))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live.skipIf(process.getuid?.() === 0)(
    "name a lock file they cannot read, rather than saying no Engine runs, status naming the log file all the same",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
        assert.strictEqual(holder.line, "held")
        const lockFile = join(directory, EngineRecord.lockFileName)
        // Its mode taken away; on Windows, where a mode is a file's read-only attribute alone, the read of its
        // access list fails instead.
        if (process.platform !== "win32") yield* fileSystem.chmod(lockFile, 0o000)
        const why = process.platform === "win32" ? readFailedReason : "it cannot be read"
        const logFile = join(directory, LogFile.fileName)
        yield* fileSystem.writeFileString(logFile, "")
        for (const command of ["status", "stop"]) {
          const failed = { count: 0 }
          const ran = yield* xrio([command], {
            env: { XRIO_STATE_DIRECTORY: directory },
            entryCalls: readsFailing(lockFile, failed)
          })
          assert.strictEqual(ran.code, engineUnavailable, command)
          assert.include(ran.stderr, printableLine(`The Engine's file ${lockFile} cannot be used: `), command)
          assert.include(ran.stderr, why, command)
          assert.strictEqual(failed.count > 0, process.platform === "win32", command)
          assert.strictEqual(ran.stdout.trim(), command === "status" ? logFileLine(logFile) : "", command)
        }
        // The lock file is still there, and its holder still holds it.
        assert.isTrue(yield* fileSystem.exists(lockFile))
        if (process.platform !== "win32") yield* fileSystem.chmod(lockFile, 0o600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "keep the key out of what Node writes with NODE_DEBUG=net as it asks for the proof",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const { holder } = yield* standIn(directory, engineAnswer)
        const key = (yield* fileSystem.readFileString(join(directory, KeyFile.fileName))).trim()
        const configFile = join(yield* stateDirectory, "xrio.yaml")
        yield* fileSystem.writeFileString(configFile, "")
        const status = yield* xrioProcess(["status"], {
          XRIO_STATE_DIRECTORY: directory,
          XRIO_CONFIG: configFile,
          HOME: yield* stateDirectory,
          NODE_DEBUG: "net,http"
        })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        // Node wrote its debugging lines, and none of them holds the key.
        assert.include(status.stderr, "NET")
        assert.notInclude(status.stderr, key)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live.skipIf(process.platform === "win32")(
    "name and stop an Engine whose default build's folder is opened to others while it runs, resolving no browser",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // A browser directory with a default build as an install leaves it, this user's and mode 0700.
        const releaseRuns = yield* SessionPool.runnableBuilds()
        const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
        const defaultFile = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
        // The browser directory in a temporary folder of its own, apart from the state directory, as by default.
        const browsers = join(yield* stateDirectory, "browsers")
        mkdirSync(join(browsers, library), { recursive: true, mode: 0o700 })
        writeFileSync(join(browsers, library, "chrome"), "#!/bin/sh\n", { mode: 0o700 })
        writeFileSync(join(browsers, defaultFile), JSON.stringify({ version: library, executable: "chrome" }))
        const { holder } = yield* standIn(directory, engineAnswer)
        // Opened to its group while the Engine runs: a command that starts the browser refuses it, and neither of
        // these starts one.
        chmodSync(join(browsers, library), 0o770)
        const env = { XRIO_STATE_DIRECTORY: directory, XRIO_BROWSER_DIRECTORY: browsers, XRIO_BROWSER_PATH: undefined }
        const status = yield* xrio(["status"], { env })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `An Engine runs on ${printableLine(directory)}: process ${holder.child.pid}`)
        const stop = yield* xrio(["stop"], { env })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `its process ${holder.child.pid} has ended`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it("write the state directory as the terminal shows it, its format characters escaped", () => {
    assert.strictEqual(
      runningLine("/data/\u202Eetats", { pid: 4242, url: "http://127.0.0.1:43517" }),
      "An Engine runs on /data/\\u202eetats: process 4242, at http://127.0.0.1:43517"
    )
    assert.strictEqual(
      stoppedLine("/data/\u001b[31mstate", 4242),
      "Asked the Engine on /data/\\u001b[31mstate to stop at its URL, and its process 4242 has ended"
    )
  })
})

/**
 * Runs `xrio status` and `xrio stop` on `directory`, whose holder is
 * `holder`, and checks that neither found an Engine, neither sent the key
 * file's key or asked anything to stop, and that no process was signaled:
 * `process.kill` was called with signal 0 alone, which asks whether a process
 * is there, and the holder still runs.
 */
const neitherSendsTheKeyNorStops = (
  directory: string,
  holder: { readonly child: { readonly exitCode: number | null } },
  received: ReadonlyArray<IncomingMessage>
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const key = (yield* fileSystem.readFileString(join(directory, KeyFile.fileName))).trim()
    const kill = process.kill.bind(process)
    const signals: Array<string | number | undefined> = []
    const spy = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (signal !== 0) signals.push(signal)
      return kill(target, signal)
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
    const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
    assert.strictEqual(status.code, engineUnavailable, status.stderr)
    assert.include(status.stderr, "was not found running within 10s")
    const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
    assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
    assert.include(stop.stderr, "so it was not asked to stop")
    assert.deepStrictEqual(signals, [], "no process was signaled")
    assert.isNull(holder.child.exitCode, "the holder still runs")
    assert.isNotEmpty(received)
    for (const request of received) {
      // A boolean, so that a failure does not quote the key.
      assert.isFalse((request.headers.authorization ?? "").includes(key), `the key was sent with ${request.url}`)
      assert.notStrictEqual(request.url, "/v1/engine/stop")
    }
    // Asked for nothing but the proof: no request that would carry the key followed.
    assert.deepStrictEqual([...new Set(askedFor(received))], ["POST /v1/engine/proof"])
  })

describe("xrio status and xrio stop, before they send the key", () => {
  it.live(
    "never send the key to, or signal, a listener at a stale record's address that cannot prove it",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // Another program that took a killed Engine's port, answering every request as a server's refusal does.
        const { holder, received } = yield* standIn(directory, () => unauthorized)
        yield* neitherSendsTheKeyNorStops(directory, holder, received)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "take a listener that holds another key for no Engine: its proof fails, and it is sent nothing more",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // An Engine of its own, as another user's, proving the key of its key file and not this one's.
        const other = Redacted.make(newKey().trim())
        const { holder, received } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/proof" ? proofAnswer(asked, other, asked.recordPid()) : unauthorized
        )
        yield* neitherSendsTheKeyNorStops(directory, holder, received)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "take a record only once it is found the same instance after the proof, and stop the instance it then names",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const recordFile = join(directory, EngineRecord.recordFileName)
        // An Engine replaced between the proof and the record's second read by one of another instance, with the
        // same port and process id: the first proof is the one before it, and the record after it names the new
        // instance, which a stop must be made for.
        let replaced = false
        const { holder } = yield* standIn(directory, (asked) => {
          if (asked.url === "/v1/engine/proof" && !replaced) {
            replaced = true
            const before = asked.recordInstance()
            const written = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
              readFileSync(recordFile, "utf8")
            )
            writeFileSync(recordFile, JSON.stringify({ ...written, instance: EngineProof.newInstance() }), {
              mode: 0o600
            })
            return proofAnswer(asked, asked.key, asked.recordPid(), before)
          }
          return engineAnswer(asked)
        })
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `process ${holder.child.pid}`)
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "take an Engine of another instance for none, though it holds the key and has the record's process id",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // The record a killed Engine left names its instance; what answers at its URL is an Engine started since,
        // with the same key, port and process id, as where a container gives its Engine the same id each time, but
        // of an instance of its own.
        const { holder, received } = yield* standIn(
          directory,
          (asked) =>
            asked.url === "/v1/engine/proof"
              ? proofAnswer(asked, asked.key, asked.recordPid(), EngineProof.newInstance())
              : unauthorized
        )
        const recordFile = join(directory, EngineRecord.recordFileName)
        const written = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
          readFileSync(recordFile, "utf8")
        )
        writeFileSync(recordFile, JSON.stringify({ ...written, instance: EngineProof.newInstance() }), { mode: 0o600 })
        yield* neitherSendsTheKeyNorStops(directory, holder, received)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "stop nothing on a killed Engine's record whose process id another process now has",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // The record a killed Engine left, as the Engine now taking the lock has not yet removed it: it names a
        // process id another process has since been given, and the URL the new Engine listens at, which holds the
        // key and proves it, but for its own process.
        const { holder, received } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/proof" ? proofAnswer(asked, asked.key, asked.holder.pid) : unauthorized
        )
        const reused = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" })
        yield* Effect.addFinalizer(() => EngineRecordProcess.kill(reused))
        const recordFile = join(directory, EngineRecord.recordFileName)
        const { url } = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
          readFileSync(recordFile, "utf8")
        )
        writeFileSync(recordFile, JSON.stringify({ pid: reused.pid, url }), { mode: 0o600 })
        yield* neitherSendsTheKeyNorStops(directory, holder, received)
        assert.isNull(reused.exitCode, "the process given the killed Engine's id still runs")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "send no key and stop nothing when another process takes the port between the proof and the stop's challenge",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        // What reaches the listener that took the port, which answers every request as a server's refusal does.
        const taken: Array<IncomingMessage> = []
        const other = createServer((request, response) => {
          taken.push(request)
          request.resume()
          response.writeHead(unauthorized.status, { "content-type": "application/json" }).end(unauthorized.body)
        })
        yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
        // Filled in once the stand-in listens, which is after its answer is given.
        const control = { takeOver: () => {} }
        let switched = false
        const { holder, received, server, port } = yield* standIn(directory, (asked) => {
          if (asked.url !== "/v1/engine/proof" || switched) return engineAnswer(asked)
          // The Engine proves the key, then stops listening and closes the connection; another process takes its
          // port before the client's next request, for the stop's challenge.
          switched = true
          control.takeOver()
          return { ...proofAnswer(asked, asked.key, asked.recordPid()), close: true }
        })
        control.takeOver = () => {
          server.close()
          other.listen(port, "127.0.0.1")
        }
        const key = (yield* fileSystem.readFileString(join(directory, KeyFile.fileName))).trim()
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(
          stop.stderr,
          "was not asked to stop: no challenge for the stop came from its URL, which answered with status 401"
        )
        // The prover was asked for its proof alone; the listener that took the port was asked for a challenge, with
        // no key, refused it, and was sent nothing that could stop a process.
        assert.deepStrictEqual(askedFor(received), ["POST /v1/engine/proof"])
        assert.deepStrictEqual(askedFor(taken), ["POST /v1/engine/challenge"])
        for (const request of [...received, ...taken]) {
          // A boolean, so that a failure does not quote the key.
          assert.isFalse((request.headers.authorization ?? "").includes(key), `the key was sent with ${request.url}`)
        }
        assert.isNull(holder.child.exitCode, "the holder still runs")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})

describe("xrio stop, when the Engine does not take the request", () => {
  it.live(
    "says the stop could not be confirmed when a 200 that is not a stop's answer comes from the Engine's URL",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // As a process that took the port answers every request with a page of its own.
        const { holder } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/stop" ? { status: 200, body: "{}" } : engineAnswer(asked)
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(
          stop.stderr,
          "could not be confirmed: its URL answered with status 200, not as the Engine answers a stop"
        )
        assert.isNull(holder.child.exitCode)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "says the stop could not be confirmed, not that it was refused, when a 202 comes from the Engine's URL",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // A status below 400 refuses nothing, though the Engine answers a stop it takes with a 200 alone.
        const { holder } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/stop" ? { status: 202, body: "{}" } : engineAnswer(asked)
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(
          stop.stderr,
          "could not be confirmed: its URL answered with status 202, not as the Engine answers a stop"
        )
        assert.notInclude(stop.stderr, "refused")
        assert.isNull(holder.child.exitCode)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "names the status of an Engine that refuses the request to stop, and stops nothing",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const { holder } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/stop" ? unauthorized : engineAnswer(asked)
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(
          stop.stderr,
          `process ${holder.child.pid}, was sent and refused: what answers at its URL answered with status 401`
        )
        assert.isNull(holder.child.exitCode)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "says whether it is stopping is not known when the request to stop gets no answer",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const { holder } = yield* standIn(
          directory,
          (asked) => asked.url === "/v1/engine/stop" ? "drop" : engineAnswer(asked)
        )
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(stop.stderr, "could not be confirmed: no answer came from its URL")
        assert.include(stop.stderr, "xrio status tells whether it still runs")
        assert.isNull(holder.child.exitCode)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})

/** The settings of each held Engine of another release below, and of the command that finds it. */
const releaseSettings: EngineSettings = { form: 1, values: { maxAge: 5 } }

/**
 * A held Engine's answers, as `engineAnswer` gives them, but for what it says
 * of itself: that it runs `release`, that a client started it, that it logs
 * at `debug`, and `releaseSettings`.
 */
const ofRelease = (release: string) => (asked: Asked): Answered =>
  asked.keyed && asked.url === "/v1/engine"
    ? {
      status: 200,
      body: JSON.stringify({
        data: { ...description, version: release, startedByClient: true, logLevel: "debug", settings: releaseSettings },
        meta: { requestId: "r6" }
      })
    }
    : engineAnswer(asked)

/** A release later than `release`, by one more major number: `version` is a release's in every checkout. */
const laterThan = (release: string) => `${Number(release.split(".")[0]) + 1}.0.0`

/** The Engine held on `directory`, found as a command finds it. */
const foundOn = (directory: string) =>
  Finder.findOrStart(directory, { xrio: [process.execPath, "-e", "process.exit(2)"] })

describe("RunningEngine.findOfThisRelease, on an Engine that holds the state directory", () => {
  it.live(
    "stops the Engine of another release a client started, says so, then finds one of this release in its place",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const replacement = yield* stateDirectory
        const older = yield* standIn(directory, ofRelease("0.0.1-older"))
        yield* standIn(replacement, ofRelease(version))
        const said: Array<string> = []
        const finds: Array<RunningEngine.InPlace> = []
        const current = yield* RunningEngine.findOfThisRelease({
          // The first look finds the older Engine; the one after its stop, the Engine of this release.
          find: (inPlace) =>
            Effect.suspend(() => {
              finds.push(inPlace)
              return foundOn(finds.length === 1 ? directory : replacement)
            }),
          stateDirectory: directory,
          port: undefined,
          settings: () => Option.some(releaseSettings),
          say: (line) => Effect.sync(() => said.push(line))
        })
        assert.deepStrictEqual(askedFor(older.received).slice(-2), [
          "POST /v1/engine/challenge",
          "POST /v1/engine/stop"
        ])
        yield* EngineRecordProcess.exited(older.holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the older Engine did not end") })
        )
        assert.deepStrictEqual(said, [
          `Stopped the Engine of xrio 0.0.1-older on ${directory}, process ${older.holder.child.pid}, which a client `
          + `had started, to start one of this release, xrio ${version}, in its place`
        ])
        // The one started in its place is given the port the older one listened on, and the level it logged at.
        assert.deepStrictEqual(finds, [{ variables: {} }, {
          variables: { XRIO_PORT: String(older.port) },
          logLevel: "Debug"
        }])
        assert.notStrictEqual(current.found.pid, older.holder.child.pid)
        assert.strictEqual(current.asked._tag === "Read" ? current.asked.description.version : undefined, version)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )

  it.live(
    "has named both releases on standard error before a start in its place that fails",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const older = yield* standIn(directory, ofRelease("0.0.1-older"))
        const said: Array<string> = []
        const finds = { count: 0 }
        const ended = yield* Effect.flip(RunningEngine.findOfThisRelease({
          // The first look finds the older Engine; the start after its stop fails.
          find: () =>
            Effect.suspend(() => {
              finds.count += 1
              return finds.count === 1
                ? foundOn(directory).pipe(Effect.orDie)
                : Effect.fail("no Engine could be started" as const)
            }),
          stateDirectory: directory,
          port: undefined,
          settings: () => Option.some(releaseSettings),
          say: (line) => Effect.sync(() => said.push(line))
        }))
        assert.strictEqual(ended, "no Engine could be started")
        assert.deepStrictEqual(said, [
          `Stopped the Engine of xrio 0.0.1-older on ${directory}, process ${older.holder.child.pid}, which a client `
          + `had started, to start one of this release, xrio ${version}, in its place`
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )

  it.live(
    "stops no Engine but the one it judged: one of another instance in its place refuses the stop",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const older = yield* standIn(directory, ofRelease("0.0.1-older"))
        const said: Array<string> = []
        const refused = yield* Effect.flip(RunningEngine.findOfThisRelease({
          // The Engine judged is another instance than the one that holds the state directory by the time of the stop.
          find: () => Effect.map(foundOn(directory), (found) => ({ ...found, instance: "an-earlier-instance" })),
          stateDirectory: directory,
          port: undefined,
          settings: () => Option.some(releaseSettings),
          say: (line) => Effect.sync(() => said.push(line))
        }))
        assert.instanceOf(refused, EngineOfAnotherRelease)
        assert.include(refused instanceof EngineOfAnotherRelease ? refused.why : "", "it could not be stopped: ")
        assert.deepStrictEqual(said, [])
        assert.isFalse(yield* ProcessState.hasEnded(older.holder.child.pid ?? 0), "the Engine that holds it still runs")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )

  it.live(
    "stops no Engine of a later release a client started, as one a command left running since an upgrade meets, and refuses it naming both releases",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const later = laterThan(version)
        const newer = yield* standIn(directory, ofRelease(later))
        const said: Array<string> = []
        const finds = { count: 0 }
        const refused = yield* Effect.flip(RunningEngine.findOfThisRelease({
          find: () =>
            Effect.suspend(() => {
              finds.count += 1
              return foundOn(directory)
            }),
          stateDirectory: directory,
          port: undefined,
          settings: () => Option.some(releaseSettings),
          say: (line) => Effect.sync(() => said.push(line))
        }))
        assert.instanceOf(refused, EngineOfAnotherRelease)
        const line = refused instanceof EngineOfAnotherRelease ? anotherReleaseLine(refused) : ""
        assert.include(line, `runs xrio ${later}, and this command is xrio ${version}`)
        assert.include(line, "since it is of a later release than this command. Start this command again")
        assert.deepStrictEqual([finds.count, said], [1, []])
        assert.notInclude(askedFor(newer.received), "POST /v1/engine/stop")
        assert.isFalse(yield* ProcessState.hasEnded(newer.holder.child.pid ?? 0), "the Engine of the later release")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )

  it.live(
    "refuses to start one in the place of an Engine on another port than the command gives, and stops none",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const older = yield* standIn(directory, ofRelease("0.0.1-older"))
        const refused = yield* Effect.flip(RunningEngine.findOfThisRelease({
          find: () => foundOn(directory),
          stateDirectory: directory,
          port: String(older.port === 65535 ? 65534 : older.port + 1),
          settings: () => Option.some(releaseSettings),
          say: () => Effect.void
        }))
        assert.instanceOf(refused, EngineOfAnotherRelease)
        assert.include(refused instanceof EngineOfAnotherRelease ? refused.why : "", `it listens on port ${older.port}`)
        assert.notInclude(askedFor(older.received), "POST /v1/engine/stop")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    mcpCaseLimit
  )
})
