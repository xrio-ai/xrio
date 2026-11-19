// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser } from "@xrio/driver"
import { Effect, FileSystem, Logger, Schema } from "effect"
import { delimiter } from "node:path"
import * as CoreSizeLimit from "../src/CoreSizeLimit.ts"
import * as Engine from "../src/Engine.ts"
import { ownLimit, prlimit, run, shown } from "./CoreSizeLimitProcess.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"

// The Engine lowers its limit only on Linux, with `prlimit`, and these cases
// read it in `/proc`.
const unable = process.platform !== "linux" || prlimit === undefined
// Under a hard limit of 0 this process can give none of its processes more.
const hardZero = ownLimit?.hard === "0"
// Root, outside a container, may raise a hard limit of 0, which a process
// without that privilege cannot.
const root = process.getuid?.() === 0

const kept = "The Engine keeps the core size limit it inherits, so a crash can leave its memory on disk"

const LogLine = Schema.Struct({
  message: Schema.String,
  level: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown)
})

const decodeLogLine = Schema.decodeUnknownEffect(Schema.fromJsonString(LogLine))

/** The log lines in a process's stderr, written as JSON. */
const logLines = (stderr: string) =>
  Effect.forEach(stderr.split("\n").filter((line) => line !== ""), (line) => decodeLogLine(line))

/** This process's `PATH`, all that a process `run` starts needs of its environment. */
const pathOnly = { PATH: process.env["PATH"] ?? "" }

/** One line of a `/proc/<pid>/limits` file, padded as Linux pads it (`proc_pid_limits`). */
const limitLine = (name: string, soft: string, hard: string, units: string) =>
  `${name.padEnd(25)} ${soft.padEnd(20)} ${hard.padEnd(20)} ${units.padEnd(10)}\n`

/** A `/proc/<pid>/limits` file with the core size limit given, among the lines around it. */
const limitsFile = (soft: string, hard: string) =>
  limitLine("Limit", "Soft Limit", "Hard Limit", "Units")
  + limitLine("Max file size", "unlimited", "unlimited", "bytes")
  + limitLine("Max data size", "unlimited", "unlimited", "bytes")
  + limitLine("Max core file size", soft, hard, "bytes")
  + limitLine("Max resident set", "unlimited", "unlimited", "bytes")

/** A limit as Linux writes it: `unlimited`, or a number of bytes below `RLIM_INFINITY`, 2^64 - 1. */
const LimitValue = Schema.Union([
  Schema.Literal("unlimited"),
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 2n ** 64n - 2n }))
])

describe("CoreSizeLimit.limitIn", () => {
  it("reads the core size limit, soft and hard, and nothing from a file without one", () => {
    assert.deepStrictEqual(CoreSizeLimit.limitIn(limitsFile("0", "unlimited")), { soft: "0", hard: "unlimited" })
    assert.deepStrictEqual(CoreSizeLimit.limitIn(limitsFile("1", "1")), { soft: "1", hard: "1" })
    assert.isUndefined(CoreSizeLimit.limitIn(limitLine("Max file size", "unlimited", "unlimited", "bytes")))
    assert.isUndefined(CoreSizeLimit.limitIn(""))
  })

  it.effect.prop(
    "reads back any limit Linux writes",
    [LimitValue, LimitValue],
    ([soft, hard]) =>
      Effect.sync(() =>
        assert.deepStrictEqual(CoreSizeLimit.limitIn(limitsFile(String(soft), String(hard))), {
          soft: String(soft),
          hard: String(hard)
        })
      )
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("CoreSizeLimit.lower", (it) => {
  it.effect("does nothing off Linux, where it has no `prlimit`, and says nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // On Linux, where these tests run in CI, the limit shows whether it was
      // lowered, while this worker's is above 1 byte: so this case runs
      // before any that lowers the worker, as the `Engine.layer` case does.
      const readLimit = process.platform === "linux"
        ? fileSystem.readFileString("/proc/self/limits").pipe(Effect.map(CoreSizeLimit.limitIn))
        : Effect.succeed(undefined)
      const before = yield* readLimit
      const logged: Array<unknown> = []
      const logger = Logger.make((options) => void logged.push(options.message))
      yield* CoreSizeLimit.lower("darwin").pipe(Effect.provide(Logger.layer([logger])))
      assert.deepStrictEqual(logged, [])
      assert.deepStrictEqual(yield* readLimit, before)
    }))

  it.effect.skipIf(unable || hardZero)(
    "lowers a soft limit of 0, as shells start with, to 1 byte, soft and hard",
    () =>
      Effect.gen(function*() {
        const { limit, stderr } = yield* run("0:", pathOnly)
        assert.strictEqual(limit, "1 1")
        assert.deepStrictEqual(yield* logLines(stderr), [])
      })
  )

  it.effect.skipIf(unable || root)(
    "keeps a hard limit of 0, which only a privileged process may raise, and warns of it",
    () =>
      Effect.gen(function*() {
        const { limit, stderr } = yield* run("0:0", pathOnly)
        assert.strictEqual(limit, "0 0")
        const [line, ...others] = yield* logLines(stderr)
        assert.lengthOf(others, 0)
        assert.deepStrictEqual([line?.level, line?.message], ["WARN", kept])
        assert.include(String(line?.annotations["reason"]), "a hard limit of 0")
      })
  )

  it.effect.skipIf(unable || hardZero)(
    "leaves a limit of 1 byte a launch gave it, with no prlimit and no warning",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { limit, stderr } = yield* run("1:1", { PATH: yield* fileSystem.makeTempDirectoryScoped() })
        assert.strictEqual(limit, "1 1")
        assert.deepStrictEqual(yield* logLines(stderr), [])
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(unable || hardZero)(
    "keeps its limit and warns where prlimit is not installed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const hard = CoreSizeLimit.limitIn(yield* fileSystem.readFileString("/proc/self/limits"))?.hard
        const { limit, stderr } = yield* run("0:", { PATH: yield* fileSystem.makeTempDirectoryScoped() })
        assert.strictEqual(limit, `0 ${hard}`)
        const [line, ...others] = yield* logLines(stderr)
        assert.lengthOf(others, 0)
        assert.deepStrictEqual(
          [line?.level, line?.message, line?.annotations["reason"]],
          ["WARN", kept, "prlimit, from util-linux, is not installed"]
        )
      }).pipe(Effect.scoped)
  )

  // The Engine's environment holds credentials, which a record of prlimit's
  // crash would keep with its environment.
  it.effect.skipIf(unable)("starts prlimit with no variable but the Engine's PATH", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      // A stand-in prlimit, found first on the PATH, that saves the environment it started with.
      yield* fileSystem.writeFileString(
        `${directory}/prlimit`,
        `#!/bin/sh\ncat /proc/$$/environ > "${directory}/environ"\n`
      )
      yield* fileSystem.chmod(`${directory}/prlimit`, 0o755)
      const path = `${directory}${delimiter}${pathOnly.PATH}`
      yield* run("0:", { PATH: path, XRIO_PROXY: "http://user:secret@proxy.invalid:1" })
      const environment = yield* fileSystem.readFileString(`${directory}/environ`)
      assert.deepStrictEqual(environment.split("\0").filter((variable) => variable !== ""), [`PATH=${path}`])
    }).pipe(Effect.scoped))
})

layer(NodeServices.layer, { excludeTestServices: true })("Engine.layer", (it) => {
  it.effect.skipIf(unable || hardZero)(
    "lowers its own core size limit to 1 byte first, so that the browser inherits it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A browser that prints the core size limit it started with and exits.
        const executablePath = `${yield* fileSystem.makeTempDirectoryScoped()}/browser`
        yield* fileSystem.writeFileString(
          executablePath,
          "#!/bin/sh\ngrep '^Max core file size' /proc/$$/limits >&2\nexit 1\n"
        )
        yield* fileSystem.chmod(executablePath, 0o755)
        const engine = Engine.layer({
          browser: {
            executablePath,
            headless: true,
            screen: { width: 1, height: 1 },
            environment: Browser.environmentFrom(process.env)
          },
          locationDatabase: yield* temporaryFile(maxMindDb([])),
          stateDirectory: yield* fileSystem.makeTempDirectoryScoped(),
          allow: []
        })
        const error = yield* Effect.flip(Effect.provide(Effect.void, engine))
        assert.strictEqual(error._tag, "BrowserLaunchError")
        const started = error._tag === "BrowserLaunchError" ? CoreSizeLimit.limitIn(error.stderr) : undefined
        assert.strictEqual(shown(started), "1 1")
        assert.strictEqual(shown(CoreSizeLimit.limitIn(yield* fileSystem.readFileString("/proc/self/limits"))), "1 1")
      }).pipe(Effect.scoped)
  )
})
