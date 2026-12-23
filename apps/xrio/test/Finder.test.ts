// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { withWallTime } from "@xrio-ai/engine/test/WallClock"
import { Cause, Clock, Duration, Effect, FileSystem, type LogLevel, Option, type Path, Redacted, Scope } from "effect"
import { GlobalFlag } from "effect/cli"
import { execFile, spawn } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { inspect, promisify } from "node:util"
import { vi } from "vitest"
import { makeEngineKey } from "xrio-contract"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as Finder from "../src/Finder.ts"
import * as LogFile from "../src/LogFile.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import * as FinderOptionsProcess from "./FinderOptionsProcess.ts"
import { handClock, lateClock } from "./LateClock.ts"
import { withVariable } from "./ProcessVariable.ts"

/** Runs a process to its end, giving its output. */
const run = promisify(execFile)

/** The processes started in this file, by their ids, as Node gives them. */
const children = vi.hoisted(() => new Map<number, import("node:child_process").ChildProcess>())

// Node's `spawn`, keeping each process it starts by its id, so that a case can wait for what the finder reads of
// one it started.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>()
  const kept = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args)
    if (child.pid !== undefined) children.set(child.pid, child)
    return child
  }
  return { ...actual, spawn: kept }
})

/**
 * Waits until Node has told this process that the process `child` names, which
 * the finder started, has exited: its `exit` event, by which the finder learns
 * it. The system can say the process is gone before that, as Windows does,
 * and a finder that has not had the event yet rightly takes it for running.
 */
const exited = (child: { readonly pid: number }) =>
  Effect.suspend(() => {
    const started = children.get(child.pid)
    return started === undefined
      ? Effect.die(`no process ${child.pid} was started`)
      : EngineRecordProcess.exited(started)
  })

/**
 * A stand-in for `xrio`, as `standIn` is, that exits with 2 once a file is at
 * `file`, which the test writes (`exitNow`) to order its exit, or with 3 once
 * `folder`, the case's own folder that `file` goes in, is gone: as the case's
 * scope closes, so that a stand-in a failed case left waiting ends with it.
 */
const exitsOnFile = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = yield* fileSystem.makeTempDirectoryScoped()
  const file = join(folder, "exit")
  const exitNow = Effect.sync(() => writeFileSync(file, ""))
  const xrio = standIn(
    `const { existsSync } = require("node:fs"); setInterval(() => { if (existsSync(${
      JSON.stringify(file)
    })) process.exit(2); if (!existsSync(${JSON.stringify(folder)})) process.exit(3) }, 5)`
  )
  return { xrio, exitNow, folder }
})

/**
 * An effect that takes `directory` for this process, as an Engine holds it,
 * until the test's scope closes, and puts a record that does not decode in
 * the record's place: a look after it refuses that record with its error.
 */
const takingOver = (directory: string) =>
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    return Effect.andThen(
      EngineRecord.hold(directory).pipe(Scope.provide(scope), Effect.provide(services), Effect.orDie),
      Effect.sync(() => writeFileSync(join(directory, EngineRecord.recordFileName), "{}", { mode: 0o600 }))
    )
  })

/** A stand-in for `xrio`, to which `serve` is added: Node running `program`, which takes no Engine's part. */
const standIn = (program: string) => [process.execPath, "-e", program]

/** `effect` with this process's `XRIO_PORT` set to `port`, and put back after. */
const withPort = <A, E, R>(port: string, effect: Effect.Effect<A, E, R>) => withVariable("XRIO_PORT", port, effect)

describe("Finder.findOrStart", () => {
  it.live(
    "starts no Engine while NODE_DEBUG turns on Node's log of child processes, which would write the caller's proxy, though process.env no longer names it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        // Node reads NODE_DEBUG as it starts: a client that removes it from process.env after is still logged.
        for (const clear of [false, true]) {
          const directory = yield* openedStateDirectory
          const written = join(folder, `engine-options-${clear}.json`)
          const { stdout, stderr } = yield* Effect.promise(() =>
            run(process.execPath, [FinderOptionsProcess.path, directory], {
              env: {
                ...process.env,
                NODE_DEBUG: "child_process",
                XRIO_PROXY: "http://user-session-1:debug-log-secret@127.0.0.1:9",
                XRIO_TEST_ENGINE_OPTIONS: written,
                ...(clear ? { XRIO_TEST_CLEAR_NODE_DEBUG: "1" } : {})
              },
              timeout: 60_000
            })
          )
          assert.deepInclude(JSON.parse(stdout), { refused: "EngineNotFound" }, String(clear))
          assert.include(stdout, "NODE_DEBUG turns on Node's log of child processes")
          assert.isFalse(stderr.includes("debug-log-secret"), "the proxy's password on the client's standard error")
          // The Engine, which writes this file as it starts, was never started.
          assert.isFalse(yield* fileSystem.exists(written))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "starts the Engine with its log in engine.log in the state directory, at the caller's --log-level or warnings by default",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const directory = yield* openedStateDirectory
        const written = join(folder, "arguments.json")
        // A stand-in that writes the arguments it was started with and exits, which ends the wait at once.
        const xrio = standIn(
          `require("node:fs").writeFileSync(${JSON.stringify(written)}, JSON.stringify(process.argv.slice(1))); `
            + "process.exit(2)"
        )
        const argumentsGiven = (level: Option.Option<LogLevel.LogLevel> | undefined) =>
          Effect.gen(function*() {
            const started = Effect.flip(Finder.findOrStart(directory, { xrio }))
            yield* level === undefined ? started : started.pipe(Effect.provideService(GlobalFlag.LogLevel, level))
            return JSON.parse(yield* fileSystem.readFileString(written))
          })
        const logFile = join(directory, LogFile.fileName)
        // Outside a command, and in one given no --log-level, as `Command.run` gives it.
        for (const level of [undefined, Option.none()]) {
          assert.deepStrictEqual(yield* argumentsGiven(level), ["serve", "--log-file", logFile, "--log-level", "warn"])
        }
        assert.deepStrictEqual(yield* argumentsGiven(Option.some("Debug")), [
          "serve",
          "--log-file",
          logFile,
          "--log-level",
          "debug"
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "says, rather than start an Engine that would exit at once, that XRIO_PORT is no port, and takes one xrio serve takes",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const started: Array<number> = []
        const refused = yield* Effect.flip(
          withPort(
            "port-text-9",
            Finder.findOrStart(directory, { xrio: standIn("process.exit(2)"), onStart: (pid) => started.push(pid) })
          )
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        const reason = refused._tag === "EngineNotFound" ? refused.reason : ""
        assert.include(reason, "XRIO_PORT, which an Engine a client starts is given, is not a port")
        assert.notInclude(reason, "port-text-9")
        assert.lengthOf(started, 0)
        // `+80` is a port xrio serve takes, so the Engine is started, and its exit is told with what to run.
        const taken = yield* Effect.flip(
          withPort(
            "+80",
            Finder.findOrStart(directory, { xrio: standIn("process.exit(2)"), onStart: (pid) => started.push(pid) })
          )
        )
        assert.include(
          taken._tag === "EngineNotFound" ? taken.reason : "",
          "exited with 2 before it was found running; xrio serve, run in a terminal with the same settings, says why"
        )
        assert.lengthOf(started, 1)
        // The port checked is the one the Engine would be given, the caller's variables over this process's, both ways.
        const overridden = yield* Effect.flip(
          withPort(
            "port-text-9",
            Finder.findOrStart(directory, { xrio: standIn("process.exit(2)"), variables: { XRIO_PORT: "8080" } })
          )
        )
        assert.include(overridden._tag === "EngineNotFound" ? overridden.reason : "", "exited with 2")
        const given = yield* Effect.flip(
          withPort(
            "8080",
            Finder.findOrStart(directory, { xrio: standIn("process.exit(2)"), variables: { XRIO_PORT: "port-text-9" } })
          )
        )
        assert.include(
          given._tag === "EngineNotFound" ? given.reason : "",
          "XRIO_PORT, which an Engine a client starts is given"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("refuses a variable too long for an Engine's environment, naming it, and starts nothing", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      for (const name of ["XRIO_ALLOW", "XRIO_ECHO_ENDPOINT"]) {
        const started: Array<number> = []
        const value = "a".repeat(Finder.maxVariableBytes - name.length - 1)
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: standIn("process.exit(2)"),
            variables: { [name]: value },
            onStart: (pid) => started.push(pid)
          })
        )
        assert.strictEqual(refused._tag, "VariableTooLong", name)
        assert.strictEqual(refused._tag === "VariableTooLong" ? refused.variable : "", name)
        assert.notInclude(refused.message, value)
        // Refused where an Engine would be started: nothing was.
        assert.lengthOf(started, 0, name)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("says why when Node refuses the Engine's launch at once, as for a variable it cannot pass", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      // A variable with a NUL in it, which Node refuses as it is given the launch, by throwing an error that quotes it.
      const value = "http://user-session-1:launch-secret@127.0.0.1:9\u0000"
      const refused = yield* Effect.flip(
        Finder.findOrStart(directory, { xrio: standIn("process.exit(0)"), variables: { XRIO_ECHO_ENDPOINT: value } })
      )
      assert.strictEqual(refused._tag, "EngineNotFound")
      const reason = refused._tag === "EngineNotFound" ? refused.reason : ""
      assert.strictEqual(reason, "no Engine could be started: Node refused to start it (ERR_INVALID_ARG_VALUE)")
      assert.isFalse(reason.includes("launch-secret"), "the reason quotes the variable's value")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses variables for an Engine it starts that name server mode's or the raw CDP endpoint's, and starts nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* openedStateDirectory
      assert.sameMembers([...Finder.neverPassed], [
        "XRIO_HOST",
        "XRIO_API_KEY",
        "XRIO_NO_AUTHENTICATION",
        "XRIO_CDP_PORT"
      ])
      // A state directory not there yet, which the finder's open would make: one still not there was not opened.
      const unopened = join(directory, "state")
      // A name that is no variable's, as one holding `=`, which Node would split into another name and a value.
      const malformed = yield* Effect.flip(
        Finder.findOrStart(unopened, {
          xrio: standIn("process.exit(2)"),
          variables: { "NODE_OPTIONS=--stack-trace-limit=1 X": "1" }
        })
      )
      assert.strictEqual(malformed._tag, "VariableNameInvalid")
      // Neither its message nor its logged form holds the name, whose part after `=` is a value.
      for (const shown of [malformed.message, inspect(malformed), Cause.pretty(Cause.fail(malformed))]) {
        assert.notInclude(shown, "stack-trace-limit")
      }
      assert.isFalse(yield* fileSystem.exists(unopened))
      for (const name of Finder.neverPassed) {
        const started: Array<number> = []
        const refused = yield* Effect.flip(
          Finder.findOrStart(unopened, {
            xrio: standIn("process.exit(2)"),
            variables: { XRIO_MAX_AGE: "5", [name]: "1" },
            onStart: (pid) => started.push(pid)
          })
        )
        assert.strictEqual(refused._tag, "VariableNotPassed", name)
        assert.strictEqual(refused._tag === "VariableNotPassed" ? refused.variable : "", name)
        assert.lengthOf(started, 0, name)
        // Refused before the state directory was opened: it is still not there.
        assert.isFalse(yield* fileSystem.exists(unopened), name)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "ends the wait at once when the Engine it started exits for another reason than one running",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const started: Array<number> = []
        const begun = Date.now()
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: standIn("process.exit(2)"),
            onStart: (pid) => started.push(pid)
          })
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "exited with 2 before it was found running"
        )
        assert.lengthOf(started, 1)
        assert.isBelow(Date.now() - begun, 10_000)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "starts another, up to three in all, when each it started exits for finding one running",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const started: Array<number> = []
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            // As an Engine that found another holding the state directory exits.
            xrio: standIn("process.exit(13)"),
            wait: Duration.seconds(5),
            onStart: (pid) => started.push(pid)
          })
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "no Engine was found running in time after one was started"
        )
        assert.lengthOf(started, 3)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live.skipIf(process.getuid?.() === 0)(
    "starts an Engine beside a lock file it cannot read, as a start killed before it set the file's mode leaves",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* openedStateDirectory
        const lockFile = join(directory, EngineRecord.lockFileName)
        yield* fileSystem.writeFileString(lockFile, "", { mode: 0o600 })
        yield* fileSystem.chmod(lockFile, 0o000)
        const started: Array<number> = []
        // The stand-in exits 2, so the wait ends at once: what shows is that it was started, not refused at the look.
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, { xrio: standIn("process.exit(2)"), onStart: (pid) => started.push(pid) })
        )
        assert.include(refused._tag === "EngineNotFound" ? refused.reason : "", "exited with 2")
        assert.lengthOf(started, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "says why the Engine it started exited when that comes during its last pause, not that the wait ran out",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const child = { pid: 0 }
        // The pause after the start waits until Node has told of the stand-in's exit with 2 (`exited`), and then
        // ends past the wait's deadline, as a pause on a busy event loop may: the exit came within the last pause.
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: standIn("setTimeout(() => process.exit(2), 50)"),
            wait: Duration.seconds(1),
            onStart: (started) => (child.pid = started)
          }).pipe(Effect.provideService(Clock.Clock, lateClock(1_000, exited(child))))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "exited with 2 before it was found running"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "says why the Engine it started exited when that comes during a pause with time left, looking no more",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const child = { pid: 0 }
        // Within the pause after the start, this process takes the state directory, which the stand-in does not
        // hold, and puts a record that does not decode in it, and then waits until Node has told of the stand-in's
        // exit with 2: a look after the pause would refuse that record and end the wait with its error rather than
        // with the exit.
        const takeOver = yield* takingOver(directory)
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: standIn("setTimeout(() => process.exit(2), 50)"),
            wait: Duration.seconds(10),
            onStart: (started) => (child.pid = started)
          }).pipe(Effect.provideService(Clock.Clock, lateClock(0, Effect.andThen(takeOver, exited(child)))))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "exited with 2 before it was found running"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "says why the Engine it started exited when that comes after a pass has read how it stands, before its look",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const child = { pid: 0 }
        const takeOver = yield* takingOver(directory)
        const { exitNow, xrio } = yield* exitsOnFile
        // Within the pause after the start, this process takes the state directory with a record that does not
        // decode. The next pass reads the stand-in as running, as it is until told to exit, and its next reading
        // of the time, before its look, tells it to exit and waits until Node has told of its exit with 2: an exit
        // between the two steps. A look that did not race that exit would refuse the record and end the wait with
        // its error.
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio,
            wait: Duration.seconds(10),
            onStart: (started) => (child.pid = started)
          }).pipe(Effect.provideService(Clock.Clock, lateClock(0, takeOver, Effect.andThen(exitNow, exited(child)))))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "exited with 2 before it was found running"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("says when no Engine can be started at all", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      const refused = yield* Effect.flip(Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"] }))
      assert.strictEqual(refused._tag, "EngineNotFound")
      assert.include(refused._tag === "EngineNotFound" ? refused.reason : "", "no Engine could be started")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

  it.live("keeps to its wait when the system's clock is set back while it waits", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      // Held, with no record yet, so that each look finds an Engine still starting and the finder waits it out.
      yield* EngineRecord.hold(directory)
      const wall = Date.now.bind(Date)
      let back = 0
      const setBack = vi.spyOn(Date, "now").mockImplementation(() => wall() - back)
      yield* Effect.addFinalizer(() => Effect.sync(() => setBack.mockRestore()))
      // The wait's own clock: each pause ends 150 ms late, so that the 1 s wait is four of them, and the time moves
      // by nothing else, as `lateClock` says, however long the open and the looks take. In the first pause, once
      // the deadline is set, the system's clock goes back 5 s: `Date.now` and the clock's time of day both.
      let pauses = 0
      const steady = lateClock(
        150,
        Effect.sync(() => {
          pauses++
          back = 5_000
        })
      )
      const clock = withWallTime(steady, () => steady.currentTimeMillisUnsafe() - back)
      const started: Array<number> = []
      const refused = yield* Effect.flip(
        Finder.findOrStart(directory, {
          wait: Duration.seconds(1),
          xrio: standIn("process.exit(2)"),
          onStart: (pid) => started.push(pid)
        }).pipe(Effect.provideService(Clock.Clock, clock))
      )
      assert.strictEqual(refused._tag, "EngineNotFound")
      // Each look found this process's hold, so nothing was started and the wait ran out on a held folder.
      assert.include(
        refused._tag === "EngineNotFound" ? refused.reason : "",
        "the Engine that holds it was not found running in time"
      )
      assert.lengthOf(started, 0)
      // On the system's clock, the wait would have lasted 5 s more: twenty pauses more.
      assert.strictEqual(pauses, 4)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)
})

/**
 * How long, in milliseconds, `Finder.pauseBefore` pauses before `deadline`,
 * at `now` on a clock of the test's own whose every sleep moves its time by
 * as much as was asked: the pause asked for, and not how late the machine's
 * timer ends it.
 */
const pauseTaken = (now: number, deadline: number) =>
  Effect.gen(function*() {
    const { clock, time } = handClock((moved) => (duration) =>
      Effect.sync(() => {
        moved.millis += Duration.toMillis(duration)
      })
    )
    time.millis = now
    yield* Finder.pauseBefore(deadline).pipe(Effect.provideService(Clock.Clock, clock))
    return time.millis - now
  })

describe("a stand-in told to exit by a file", () => {
  it.live(
    "exits once the folder that file goes in is gone, so that none a failed case started is left waiting",
    () =>
      Effect.gen(function*() {
        const { folder, xrio } = yield* exitsOnFile
        const [command = process.execPath, ...args] = xrio
        const child = spawn(command, [...args, "serve"], { stdio: "ignore" })
        yield* Effect.addFinalizer(() => Effect.sync(() => child.kill("SIGKILL")))
        rmSync(folder, { recursive: true, force: true })
        yield* EngineRecordProcess.exited(child).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(20),
            orElse: () => Effect.sync(() => assert.fail("the stand-in's exit: not within 20 s"))
          })
        )
        assert.strictEqual(child.exitCode, 3)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )
})

describe("Finder.pauseBefore", () => {
  it.effect("pauses a look's interval, or only the time left before the deadline, and not at all once it has passed", () =>
    Effect.gen(function*() {
      const every = Duration.toMillis(Finder.lookEvery)
      assert.strictEqual(yield* pauseTaken(5_000, 5_000 + 10 * every), every)
      assert.strictEqual(yield* pauseTaken(5_000, 5_020), 20)
      assert.strictEqual(yield* pauseTaken(5_000, 5_000), 0)
      assert.strictEqual(yield* pauseTaken(5_000, 4_000), 0)
    }))
})

describe("the Engine a client starts", () => {
  it.live(
    "gets none of the client's Node options and no NODE_OPTIONS, an inspector's, a config file's and one the finder does not name, nor XRIO_HOST, XRIO_API_KEY, XRIO_NO_AUTHENTICATION or XRIO_CDP_PORT",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const directory = yield* openedStateDirectory
        const config = join(folder, "node.config.json")
        const written = join(folder, "engine-options.json")
        yield* fileSystem.writeFileString(config, "{}")
        // `--inspect-port` sets an inspector's port and opens none; `--experimental-config-file=` is the form
        // CI's Node takes. Each would reach the Engine's command if the finder passed the client's options.
        const execArgv = ["--inspect-port=0", `--experimental-config-file=${config}`, "--max-old-space-size=200"]
        const { stdout } = yield* Effect.promise(() =>
          run(process.execPath, [...execArgv, FinderOptionsProcess.path, directory], {
            env: {
              ...process.env,
              NODE_OPTIONS: "--max-old-space-size=210",
              XRIO_TEST_ENGINE_OPTIONS: written,
              // Server mode's variables, which would start the Engine off loopback with a server's key, or with its
              // key off, were they passed: the finder leaves them out, and the port in.
              XRIO_HOST: "0.0.0.0",
              XRIO_API_KEY: Redacted.value(makeEngineKey()),
              XRIO_NO_AUTHENTICATION: "true",
              // The raw CDP endpoint, off by default, which nobody asked the Engine for.
              XRIO_CDP_PORT: "9222",
              XRIO_PORT: "0"
            },
            timeout: 60_000
          })
        )
        const found: unknown = JSON.parse(stdout)
        assert.deepInclude(found, { refused: "EngineNotFound" })
        assert.include(stdout, "exited with 0 before it was found running")
        const engine: unknown = JSON.parse(yield* fileSystem.readFileString(written))
        assert.deepStrictEqual(engine, {
          execArgv: [],
          // Its log in its state directory, at the default level, as the client's command gave none.
          args: ["serve", "--log-file", join(directory, LogFile.fileName), "--log-level", "warn"],
          nodeOptions: null,
          serverVariables: ["XRIO_PORT"],
          // On Windows, started hidden, and so are the worker processes it starts to read pages, each with no console
          // window: a worker started otherwise gets one of its own, since the Engine, detached, has none, and it would
          // stay open on the user's desktop.
          windows: process.platform === "win32"
            ? {
              engine: { consoleWindow: false, startedHidden: true },
              worker: { consoleWindow: false, startedHidden: true }
            }
            : null
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    90_000
  )
})
