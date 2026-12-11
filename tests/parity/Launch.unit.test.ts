// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser, Connection } from "@xrio-dev/driver"
import { makeFakeBrowser } from "@xrio-dev/driver/test/FakeBrowser"
import { buildStandInsFirst, standInBrowser } from "@xrio-dev/driver/test/StandInBrowser"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Logger,
  PlatformError,
  Queue,
  Schema,
  Sink,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import {
  closeLaunched,
  type Closing,
  follow,
  followChildren,
  launch,
  launchWithPreferences,
  processesEnded,
  type ProcessFunctions,
  removeHeld,
  removeProfile,
  running
} from "./Launch.ts"

// Its stand-ins run only on other systems than Windows, so it builds no Windows program.
buildStandInsFirst([])

/** A process of the test's own that ends after `lifetime` milliseconds. */
const sleeper = Effect.fn("sleeper")(function*(lifetime: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", `setTimeout(() => {}, ${lifetime})`], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore"
    })
  )
})

/** A process of the test's own, followed as a child of the browser's of `type`, that ends after `lifetime` milliseconds. */
const child = Effect.fn("child")(function*(lifetime: number, type: string) {
  const sleeping = yield* sleeper(lifetime)
  return { pid: sleeping.pid, followed: yield* follow({ id: sleeping.pid, type }) }
})

/**
 * A close that stands in for a browser's, each part doing nothing unless
 * `parts` gives it, and that records each part's name in `steps` as it ends.
 */
const closing = (steps: Array<string>, parts: Partial<Closing>): Closing => {
  const step = <A>(name: string, effect: Effect.Effect<A>) =>
    Effect.tap(effect, () => Effect.sync(() => steps.push(name)))
  return {
    children: step("children", parts.children ?? Effect.succeed([])),
    close: step("close", parts.close ?? Effect.void),
    exit: step("exit", parts.exit ?? Effect.void),
    drain: step("drain", parts.drain ?? Effect.void),
    kill: step("kill", parts.kill ?? Effect.void),
    keep: step("keep", parts.keep ?? Effect.void),
    waited: parts.waited ?? (() => []),
    browser: parts.browser ?? { id: 4242, folder: "the-profile" }
  }
}

/** Runs `effect`, and gives each line it logged at the warning level, its annotations included. */
const warningLines = Effect.fn("warningLines")(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const lines: Array<string> = []
  const annotations: Array<Readonly<Record<string, unknown>>> = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel !== "Warn") return
    lines.push(Logger.formatLogFmt.log(entry))
    annotations.push(Logger.formatStructured.log(entry).annotations)
  })
  const result = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
  return { result, lines, annotations }
})

/**
 * Windows' functions for following a process, standing in: every open gives
 * `status`, and a handle opened anyway would read as running.
 */
const unopened = (status: number): ProcessFunctions => ({
  NtOpenProcess: () => status,
  WaitForSingleObject: () => 0x102,
  CloseHandle: () => 1
})

/**
 * Interrupts the fiber that calls it, as a test's timeout interrupts a
 * launch from outside. A running fiber takes an interruption at its next
 * step, so it lands where this is called.
 */
const interruptHere = (): void => Fiber.getCurrent()?.interruptUnsafe()

/**
 * A spawner whose processes stand in for a browser that never answers, never
 * exits and outlives its kill, whose kill never returns, as the spawner's
 * waits for an exit that never comes. Its release returns at once, as the
 * spawner's does when its kill fails. Its pipes end at once, so a launch
 * fails just after the spawn; or the launch is interrupted where
 * `interrupted` names: in the spawn, once the browser has started and its
 * release is added, before the spawn returns; as the launch opens the
 * browser's command pipe; or as its connection starts reading the event
 * pipe.
 */
const unkillable = (interrupted?: "spawn" | "pipe" | "connection") =>
  ChildProcessSpawner.make(() =>
    Effect.acquireRelease(Effect.void, () => Effect.void).pipe(
      Effect.map(() => {
        if (interrupted === "spawn") interruptHere()
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4242),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.never,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => {
            if (interrupted === "pipe") interruptHere()
            return Sink.drain
          },
          getOutputFd: () => {
            if (interrupted === "connection") interruptHere()
            return Stream.empty
          },
          unref: Effect.succeed(Effect.void)
        })
      })
    )
  )

/** A command as the driver writes it to the browser's pipe, read for its id and method alone. */
const decodeCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, method: Schema.String }))
)

/**
 * A process of the test's own that stands in for a browser's renderer: it
 * exits 100 ms after its input ends, which `end` asks for. That input is a
 * stream the test's scope holds, so nothing that ends the renderer outlives
 * the test, and asking a renderer that has already ended does nothing.
 */
const rendererProcess = Effect.fn("rendererProcess")(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const asked = yield* Deferred.make<void>()
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", "process.stdin.on('end', () => setTimeout(() => {}, 100)).resume()"], {
      stdin: Stream.drain(Stream.fromEffect(Deferred.await(asked))),
      stdout: "ignore",
      stderr: "ignore"
    })
  )
  return { handle, end: Effect.asVoid(Deferred.succeed(asked, undefined)) }
})

/** A renderer `pipeBrowser` lists and ends: its process ID, and how to ask it to end. */
interface Renderer {
  readonly pid: number
  readonly end: Effect.Effect<void>
}

/**
 * A spawner whose process stands in for a browser over its pipes, in the
 * driver's framing: each message JSON, ended by a NUL byte. It answers
 * `Browser.getVersion`; `SystemInfo.getProcessInfo`, listing itself and
 * `renderer`; and `Browser.close`, after which it exits with 0 and asks
 * `renderer` to end, as a browser's children end after it. A command it
 * cannot read fails its pipe, typed. It records the method of each command
 * it reads, and whether it was killed, which also ends it.
 */
const pipeBrowser = Effect.fn("pipeBrowser")(function*(renderer: Renderer) {
  const events = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
  const received: Array<string> = []
  let killed = false
  let unread = ""
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const answer = (id: number, result: object) =>
    Queue.offer(events, encoder.encode(`${JSON.stringify({ id, result })}\0`))
  const receive = Effect.fn("pipeBrowser.receive")(function*(message: string) {
    const { id, method } = yield* decodeCommand(message).pipe(
      Effect.mapError((error) =>
        PlatformError.badArgument({
          module: "pipeBrowser",
          method: "receive",
          description: `A command it cannot read: ${error.message}`
        })
      )
    )
    received.push(method)
    if (method === "Browser.getVersion") {
      yield* answer(id, { protocolVersion: "1.3", product: "Stand-in", revision: "", userAgent: "", jsVersion: "" })
    } else if (method === "SystemInfo.getProcessInfo") {
      yield* answer(id, {
        processInfo: [{ type: "browser", id: 4243, cpuTime: 0 }, { type: "renderer", id: renderer.pid, cpuTime: 0 }]
      })
    } else if (method === "Browser.close") {
      yield* answer(id, {})
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))
      yield* Queue.end(events)
      yield* renderer.end
    }
  })
  const commands = Sink.forEach((bytes: Uint8Array) => {
    const messages = (unread + decoder.decode(bytes, { stream: true })).split("\0")
    unread = messages.pop() ?? ""
    return Effect.forEach(messages, receive, { discard: true })
  })
  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(4243),
      exitCode: Deferred.await(exited),
      isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
      kill: () =>
        Effect.sync(() => {
          killed = true
        }).pipe(Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)))),
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => commands,
      getOutputFd: () => Stream.fromQueue(events),
      unref: Effect.succeed(Effect.void)
    }))
  )
  return { spawner, received, killed: () => killed }
})

/**
 * The file system, but that it makes each temporary directory under a
 * folder of the scope's whose name holds a space, as a user's own folder's
 * can, and records each it makes, for a test to check; they go with that
 * folder.
 */
const recordingFolders = Effect.fn("recordingFolders")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "parity fixtures " })
  const made: Array<string> = []
  const recording: FileSystem.FileSystem = {
    ...fileSystem,
    makeTempDirectory: (options) =>
      fileSystem.makeTempDirectory({ ...options, directory: parent }).pipe(
        Effect.tap((directory) => Effect.sync(() => made.push(directory)))
      )
  }
  return { made, recording }
})

/**
 * Runs `launching`, a launch, to its end on the test clock, with `spawner`'s
 * processes, and the temporary directories it makes recorded under a folder
 * whose name holds a space. The launch runs in a fiber of its own, as a
 * test's does, so that an interruption of it ends that fiber alone, and its
 * scope then closes, as a test's timeout ends the test. Gives how it ended,
 * the directories made, and each warning it logged, as its line and as its
 * annotations.
 */
const launchedOnTestClock = Effect.fn("launchedOnTestClock")(function*<A, E, R>(
  launching: Effect.Effect<A, E, R>,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
) {
  const { made, recording } = yield* recordingFolders()
  const { result, lines, annotations } = yield* warningLines(
    onTestClock(
      Effect.scoped(Effect.flatMap(Effect.forkChild(launching), Fiber.join)).pipe(
        Effect.provideService(FileSystem.FileSystem, recording),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      ),
      600
    )
  )
  return { result, made, lines, annotations }
})

/**
 * Runs `effect` on the test clock to its end, a second of the clock at a
 * time, and lets real work, such as the file system's, run between the
 * seconds; at most `seconds` of them.
 */
const onTestClock = Effect.fn("onTestClock")(function*<A, E, R>(effect: Effect.Effect<A, E, R>, seconds: number) {
  const fiber = yield* Effect.forkChild(Effect.exit(effect))
  for (let second = 0; second < seconds && fiber.pollUnsafe() === undefined; second++) {
    yield* TestClock.adjust("1 second")
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
  }
  assert.isDefined(fiber.pollUnsafe(), `it had not ended after ${seconds} seconds of the test clock`)
  return yield* Fiber.join(fiber)
})

/** A removal of a file something holds, as Node's `remove` fails on Windows. */
const busy = (path: string) =>
  PlatformError.systemError({
    _tag: "Busy",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: "EBUSY" })
  })

/** A removal of a file Windows has marked for deletion, as Node's `remove` fails there. */
const pendingDeletion = (path: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`EPERM: operation not permitted, rmdir '${path}'`), { code: "EPERM" })
  })

layer(NodeServices.layer, { excludeTestServices: true })("Launch's wait for a browser's processes", (it) => {
  it.effect("returns once every process it waits for has ended", () =>
    Effect.gen(function*() {
      const { pid, followed } = yield* child(1_000, "sleeper")
      assert.isTrue(running(pid), "the process runs as the wait starts")
      yield* processesEnded([followed], "30 seconds")
      assert.isFalse(running(pid))
    }))

  it.effect("fails naming the processes still running at its bound", () =>
    Effect.gen(function*() {
      const { pid, followed } = yield* child(60_000, "sleeper")
      const error = yield* Effect.flip(processesEnded([followed], "200 millis"))
      assert.strictEqual(error._tag, "BrowserProcessesLeft")
      assert.include(error.message, `${pid} (sleeper)`)
    }))

  it.effect("returns at once with nothing to wait for", () => processesEnded([], "1 second"))

  // Windows gives the status of an open that fails. Only one that says no
  // process has the ID means the process has ended.
  it.effect("takes a process Windows has no such ID for as ended", () =>
    Effect.gen(function*() {
      const followed = yield* follow({ id: process.pid, type: "renderer" }, unopened(0xc000000b))
      assert.isTrue(running(process.pid))
      assert.isTrue(followed.ended())
    }))

  it.effect("takes a process Windows does not open for another reason as running, and warns with the status", () =>
    Effect.gen(function*() {
      const ended = yield* sleeper(0)
      yield* ended.exitCode
      assert.isFalse(running(ended.pid))
      const { result: followed, lines } = yield* warningLines(
        follow({ id: ended.pid, type: "renderer" }, unopened(0xc0000022))
      )
      assert.isFalse(followed.ended())
      assert.strictEqual(lines.length, 1)
      assert.include(lines[0], `id=${ended.pid}`)
      assert.include(lines[0], "status=0xc0000022")
    }))

  // A test's timeout can interrupt a follow at any step, right after the
  // open included.
  it.effect("closes the handle it opened, though interrupted right after the open", () =>
    Effect.gen(function*() {
      let closed = 0
      const functions: ProcessFunctions = {
        NtOpenProcess: (handle) => {
          handle.writeBigUInt64LE(42n, 0)
          interruptHere()
          return 0
        },
        WaitForSingleObject: () => 0x102,
        CloseHandle: (handle) => {
          if (handle === 42n) closed++
          return 1
        }
      }
      const result = yield* Effect.scoped(follow({ id: 4242, type: "renderer" }, functions)).pipe(
        Effect.forkChild,
        Effect.flatMap(Fiber.await)
      )
      assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause), "an interruption ended it")
      assert.strictEqual(closed, 1, "the handle was closed once")
    }))
})

describe("Launch's wait for a browser's processes, on a test clock", () => {
  // A process can end between the wait's last read and its bound.
  it.effect("reads once more at its bound, and returns if none is left", () =>
    Effect.gen(function*() {
      let ended = false
      const wait = yield* processesEnded([{ id: 1, type: "stand-in", ended: () => ended }], "85 millis").pipe(
        Effect.forkChild
      )
      yield* TestClock.adjust("75 millis")
      ended = true
      yield* TestClock.adjust("10 millis")
      yield* Fiber.join(wait)
    }))
})

layer(NodeServices.layer, { excludeTestServices: true })("Launch's close of a browser", (it) => {
  // On Windows nothing ends a browser's child processes with it, so the
  // children read before the close are waited for once it has exited.
  it.effect("waits, once the browser has exited, for the child processes it read before the close", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const { pid, followed } = yield* child(1_000, "network")
      yield* closeLaunched(closing(steps, { children: Effect.succeed([followed]) }), "30 seconds")
      assert.isFalse(running(pid), "the child ended before the close did")
      assert.deepEqual(steps, ["children", "close", "exit", "drain"])
    }))

  // The spawner ends a browser's children only while the browser runs, so
  // a browser that exits while its stderr drains, after the exit wait, has
  // its children waited for all the same, and is not killed.
  it.effect("waits for the children of a browser that exits after the exit wait, while its stderr drains", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const { pid, followed } = yield* child(60_000, "network")
      const error = yield* Effect.flip(closeLaunched(
        closing(steps, {
          children: Effect.succeed([followed]),
          exit: Effect.sleep("300 millis"),
          drain: Effect.sleep("900 millis")
        }),
        "100 millis"
      ))
      assert.deepEqual(steps, ["children", "close", "exit", "drain"])
      assert.strictEqual(error._tag, "BrowserProcessesLeft")
      assert.include(error.message, `${pid} (network)`)
    }))

  it.effect("kills a browser that has not exited once its stderr has drained, then waits for its children", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const { pid, followed } = yield* child(60_000, "network")
      const error = yield* Effect.flip(closeLaunched(
        closing(steps, { children: Effect.succeed([followed]), exit: Effect.never }),
        "100 millis"
      ))
      assert.deepEqual(steps, ["children", "close", "drain", "kill", "keep"])
      assert.strictEqual(error._tag, "BrowserProcessesLeft")
      // The browser itself has not ended.
      assert.strictEqual(error.message, `Still running after a wait of 100ms: ${pid} (network)`)
    }))

  // A browser asked to close by a test may no longer answer when the scope
  // closes, so its children are read just before the test's ask.
  it.effect("waits for the children read before a close a test asks for, which no later read lists", () =>
    Effect.gen(function*() {
      const sleeping = yield* sleeper(1_000)
      let closed = false
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Browser.close") {
          closed = true
          return { result: {} }
        }
        if (command.method !== "SystemInfo.getProcessInfo") return undefined
        return closed
          ? { error: { code: -32000, message: "The browser has closed" } }
          : {
            result: {
              processInfo: [{ type: "browser", id: 1, cpuTime: 0 }, { type: "renderer", id: sleeping.pid, cpuTime: 0 }]
            }
          }
      })
      const children = yield* followChildren(yield* Connection.make(browser.transport), true)
      yield* children.send("Browser.close", {})
      yield* closeLaunched(closing([], { children: children.read }), "30 seconds")
      assert.isFalse(running(sleeping.pid), "the renderer ended before the close did")
    }))

  // Nothing else reports a kill that failed: the browser would go on
  // writing its profile while it was removed.
  it.effect("warns of a browser still running after its kill, naming it and its folder, which it keeps", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const { result, lines } = yield* warningLines(
        closeLaunched(
          closing(steps, { exit: Effect.never, browser: { id: 4242, folder: "the-profile" } }),
          "100 millis"
        )
      )
      assert.isUndefined(result)
      assert.deepEqual(steps, ["children", "close", "drain", "kill", "keep"])
      assert.strictEqual(lines.length, 1)
      assert.include(lines[0], "id=4242")
      assert.include(lines[0], "folder=the-profile")
    }))

  // The spawner's kill waits for the browser's exit without limit.
  it.effect("warns of a browser still running after a kill that never returns, at its bound", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const closed = yield* warningLines(
        closeLaunched(closing(steps, { exit: Effect.never, kill: Effect.never }), "100 millis").pipe(
          Effect.timeoutOption("2 seconds")
        )
      )
      assert.strictEqual(closed.result._tag, "Some", "the close ended")
      assert.deepEqual(steps, ["children", "close", "drain", "keep"])
      assert.strictEqual(closed.lines.length, 1)
      assert.include(closed.lines[0], "id=4242")
    }))

  it.effect("neither warns nor keeps the folder of a browser that ends on its kill", () =>
    Effect.gen(function*() {
      const steps: Array<string> = []
      const killed = yield* Deferred.make<void>()
      const { lines } = yield* warningLines(
        closeLaunched(
          closing(steps, { exit: Deferred.await(killed), kill: Effect.asVoid(Deferred.succeed(killed, undefined)) }),
          "100 millis"
        )
      )
      // The exit comes only of the kill, which runs beside the wait.
      assert.include(steps, "exit")
      assert.notInclude(steps, "keep")
      assert.deepEqual(lines, [])
    }))

  it.effect("waits for the processes of a test's own beside the children", () =>
    Effect.gen(function*() {
      const own = yield* child(1_000, "a test's")
      yield* closeLaunched(closing([], { waited: () => [own.followed] }), "30 seconds")
      assert.isFalse(running(own.pid))
    }))
})

layer(NodeServices.layer, { excludeTestServices: true })("Launch's removal of a profile", (it) => {
  // Each try of a removal takes time, which a count of tries leaves out: 50
  // tries 100 ms apart, of 300 ms each, would take 20 seconds.
  it.effect(
    "tries a held profile's removal again until five seconds have passed since its first failure",
    () =>
      Effect.gen(function*() {
        let tries = 0
        const held = FileSystem.makeNoop({
          remove: (path) =>
            Effect.sleep("300 millis").pipe(
              Effect.andThen(Effect.sync(() => tries++)),
              Effect.andThen(Effect.fail(busy(path)))
            )
        })
        const started = Date.now()
        const error = yield* Effect.flip(
          removeProfile("profile", true).pipe(Effect.provideService(FileSystem.FileSystem, held))
        )
        const took = Date.now() - started
        assert.strictEqual(error.reason._tag, "Busy")
        assert.isAtLeast(took, 5_000, `${tries} tries took ${took} ms`)
        assert.isBelow(took, 6_500, `${tries} tries took ${took} ms`)
      }),
    15_000
  )

  it.effect("does not try a held profile's removal again unless asked", () =>
    Effect.gen(function*() {
      let tries = 0
      const held = FileSystem.makeNoop({
        remove: (path) => Effect.sync(() => tries++).pipe(Effect.andThen(Effect.fail(busy(path))))
      })
      yield* Effect.flip(removeProfile("profile", false).pipe(Effect.provideService(FileSystem.FileSystem, held)))
      assert.strictEqual(tries, 1)
    }))
})

describe("Launch's removal of a profile, on a test clock", () => {
  // A removal that would succeed only after the five seconds must not be
  // started then: each try is started only within them. Tries of 50 ms, 150
  // ms apart, reach 4,950 ms with the wait before the next still to come.
  it.effect("starts no try of a held profile's removal more than five seconds after its first failure", () =>
    Effect.gen(function*() {
      const starts: Array<number> = []
      let firstFailure: number | undefined
      const held = FileSystem.makeNoop({
        remove: (path) =>
          Effect.gen(function*() {
            const start = yield* Clock.currentTimeMillis
            starts.push(start)
            yield* Effect.sleep("50 millis")
            // Only a try that starts after the five seconds succeeds.
            const late = firstFailure !== undefined && start - firstFailure > 5_000
            if (!late) firstFailure ??= yield* Clock.currentTimeMillis
            yield* late ? Effect.void : Effect.fail(busy(path))
          })
      })
      const removal = yield* removeProfile("profile", true).pipe(
        Effect.provideService(FileSystem.FileSystem, held),
        Effect.exit,
        Effect.forkChild
      )
      yield* TestClock.adjust("20 seconds")
      const result = yield* Fiber.join(removal)
      const tries = `tries started at ${starts.join(", ")} ms, the first failure at ${firstFailure} ms`
      assert.isTrue(Exit.isFailure(result), `a try started after the five seconds: ${tries}`)
      const last = starts.at(-1) ?? 0
      assert.isAtMost(last - (firstFailure ?? 0), 5_000, tries)
      assert.isAbove(last - (firstFailure ?? 0), 4_600, tries)
    }))

  // As the CodeIntegrity cases remove their copy of the browser: a folder
  // Windows still holds, pending deletion, is tried again within the bound
  // given, each try again warned of as it starts, with the time since the
  // first failure.
  it.effect("tries a held folder pending deletion again, warning of each try again with the time since the first failure", () =>
    Effect.gen(function*() {
      let tries = 0
      const pending = FileSystem.makeNoop({
        remove: (path) =>
          Effect.sync(() => ++tries).pipe(
            Effect.flatMap((attempt) => attempt <= 3 ? Effect.fail(pendingDeletion(path)) : Effect.void)
          )
      })
      const removal = yield* warningLines(
        removeHeld("copy", { what: "A copy", within: Duration.seconds(30), retryHeld: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, pending)
        )
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 second")
      const { result, lines, annotations } = yield* Fiber.join(removal)
      assert.strictEqual(tries, 4)
      assert.strictEqual(result?.reason._tag, "PermissionDenied", "the first failure is returned")
      assert.lengthOf(lines, 4)
      lines.slice(0, 3).forEach((line) => assert.include(line, "A copy was held, so its removal is tried again"))
      assert.include(lines[3], "A copy was removed only when tried again")
      assert.deepStrictEqual(annotations.slice(0, 3).map((annotation) => annotation["sinceFirst"]), [
        "100 ms",
        "200 ms",
        "300 ms"
      ])
    }))

  // A removal whose bound has passed is not tried again, so its last failure
  // must not be warned of as if it were.
  it.effect("warns of no try again after the last failure, once the bound has passed", () =>
    Effect.gen(function*() {
      let tries = 0
      const pending = FileSystem.makeNoop({
        remove: (path) => Effect.sync(() => ++tries).pipe(Effect.andThen(Effect.fail(pendingDeletion(path))))
      })
      const removal = yield* warningLines(
        Effect.flip(
          removeHeld("copy", { what: "A copy", within: Duration.seconds(1), retryHeld: true }).pipe(
            Effect.provideService(FileSystem.FileSystem, pending)
          )
        )
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("5 seconds")
      const { result, lines } = yield* Fiber.join(removal)
      assert.strictEqual(result.reason._tag, "PermissionDenied")
      assert.strictEqual(tries, 11, "tries 100 ms apart, the last 1 second after the first")
      assert.lengthOf(
        lines,
        tries - 1,
        `a warning for each try again, and none after the last failure: ${lines.join(" | ")}`
      )
      lines.forEach((line) => assert.include(line, "A copy was held, so its removal is tried again"))
    }))
})

layer(NodeServices.layer)("Launch's profile, on a test clock", (it) => {
  // A launch that fails, or is interrupted, after the browser started
  // returns nothing to its caller, but its close may still keep the profile
  // of a browser that outlived its kill: that folder must still be there.
  // `interrupted` says whether an interruption ended the launch, rather
  // than a failure.
  const keptAfter = Effect.fn("keptAfter")(function*<A, E, R>(
    launching: Effect.Effect<A, E, R>,
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    interrupted: boolean
  ) {
    const { result, made, annotations } = yield* launchedOnTestClock(launching, spawner)
    assert.isTrue(Exit.isFailure(result), "the launch did not return")
    if (Exit.isFailure(result)) {
      assert.strictEqual(
        Cause.hasInterruptsOnly(result.cause),
        interrupted,
        `what ended it: ${Cause.pretty(result.cause)}`
      )
    }
    assert.strictEqual(made.length, 1, "the launch made one profile")
    const folder = made[0] ?? ""
    assert.include(folder, " ", "the profile's path holds a space")
    assert.deepEqual(annotations.map((annotation) => annotation["folder"]), [folder], "the warning names it")
    assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(folder), `${folder} was kept`)
  })

  it.effect(
    "keeps the profile of a browser that outlived its kill, though its launch failed after the spawn",
    () => keptAfter(launchWithPreferences({}, [], "stand-in-browser"), unkillable(), false),
    30_000
  )

  // A test's timeout can interrupt a launch at any step once the browser
  // has started, the spawn's own included.
  it.effect(
    "keeps the profile of a browser that outlived its kill, though the launch was interrupted before its spawn returned",
    () => keptAfter(launch([], undefined, {}, Browser.requestSettings, "stand-in-browser"), unkillable("spawn"), true),
    30_000
  )

  // Each step of the setup after the spawn can fail, the browser running,
  // or be interrupted.
  it.effect(
    "keeps the profile of a browser that outlived its kill, though opening its stderr's file failed",
    () =>
      Effect.gen(function*() {
        const missing = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "xrio-parity-unit-" })
        yield* keptAfter(
          launch([], undefined, {}, Browser.requestSettings, "stand-in-browser", true, `${missing}/no such folder`),
          unkillable(),
          false
        )
      }),
    30_000
  )

  it.effect(
    "keeps the profile of a browser that outlived its kill, though the launch was interrupted opening its pipe",
    () => keptAfter(launch([], undefined, {}, Browser.requestSettings, "stand-in-browser"), unkillable("pipe"), true),
    30_000
  )

  it.effect(
    "keeps the profile of a browser that outlived its kill, though the launch was interrupted starting its connection",
    () =>
      keptAfter(launch([], undefined, {}, Browser.requestSettings, "stand-in-browser"), unkillable("connection"), true),
    30_000
  )

  // A test may leave its browser to the launch's scope: the close must
  // still read the browser's children and ask it to close, through its pipe,
  // whether its renderer is still running or has already ended.
  const leftToScope = Effect.fn("leftToScope")(function*(endedFirst: boolean) {
    const renderer = yield* rendererProcess()
    if (endedFirst) {
      yield* Effect.ignore(renderer.handle.kill())
      yield* Effect.ignore(renderer.handle.exitCode)
    }
    const browser = yield* pipeBrowser({ pid: renderer.handle.pid, end: renderer.end })
    const { result, made, lines } = yield* launchedOnTestClock(
      launch([], undefined, {}, Browser.requestSettings, "stand-in-browser", true, undefined, [], true),
      browser.spawner
    )
    assert.isTrue(Exit.isSuccess(result), "the launch returned")
    assert.deepEqual(browser.received, ["Browser.getVersion", "SystemInfo.getProcessInfo", "Browser.close"])
    assert.isFalse(browser.killed(), "the browser exited on its close, unkilled")
    assert.isFalse(running(renderer.handle.pid), "its renderer ended before the close did")
    assert.deepEqual(lines, [], "nothing was warned of")
    assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(made[0] ?? ""), "its profile was removed")
  })

  it.effect(
    "reads the children of a browser left to its scope, asks it to close through its pipe, and waits for them",
    () => leftToScope(false),
    30_000
  )

  it.effect(
    "closes a browser left to its scope through its pipe, though its renderer had already ended",
    () => leftToScope(true),
    30_000
  )

  // The stand-in's own failure on a command it cannot read is typed, not
  // thrown into the pipe's writer.
  it.effect("the stand-in browser fails its pipe, typed, on a command it cannot read", () =>
    Effect.gen(function*() {
      const browser = yield* pipeBrowser({ pid: 0, end: Effect.void })
      const handle = yield* browser.spawner.spawn(ChildProcess.make("stand-in-browser", []))
      const result = yield* Effect.exit(
        Stream.run(Stream.make(new TextEncoder().encode("not a command\0")), handle.getInputFd(3))
      )
      assert.isTrue(Exit.isFailure(result), "the pipe failed")
      if (Exit.isFailure(result)) {
        assert.isFalse(Cause.hasDies(result.cause), `it failed typed: ${Cause.pretty(result.cause)}`)
        assert.isTrue(Cause.hasFails(result.cause))
      }
    }))

  // A caller's folder may serve several launches in turn.
  it.effect.skipIf(process.platform === "win32")(
    "says a launch kept its caller's folder only when its own close did, whatever an earlier launch's did",
    () =>
      Effect.gen(function*() {
        const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "xrio-parity-unit-" })
        const first = yield* launchedOnTestClock(
          launch([], folder, {}, Browser.requestSettings, "stand-in-browser"),
          unkillable()
        )
        assert.strictEqual(first.annotations.length, 1, "the first launch's close kept the folder")
        const browser = yield* standInBrowser()
        const kept = yield* TestClock.withLive(
          Effect.scoped(
            Effect.map(launch([], folder, {}, Browser.requestSettings, browser), (launched) => launched.profileKept)
          )
        )
        assert.isFalse(kept(), "the second launch's close kept nothing")
      }),
    30_000
  )
})

describe("Launch's removal of a held folder, on a test clock whose time is set back", () => {
  // A change of the system's time, as a clock's synchronization makes, must
  // not lengthen a removal's bound: a profile's five seconds, or the thirty
  // the CodeIntegrity cases give their copy of the browser. The test clock
  // sets its time back 6 seconds while its monotonic time runs on.
  const removals = [
    { what: "a profile", seconds: 5, failure: busy, removal: removeProfile("profile", true) },
    {
      what: "a copy",
      seconds: 30,
      failure: pendingDeletion,
      removal: removeHeld("copy", { what: "A copy", within: Duration.seconds(30), retryHeld: true })
    }
  ]
  for (const { what, seconds, failure, removal } of removals) {
    it.effect(`starts no try of ${what} more than ${seconds} seconds after the first failure, when the time is set back`, () =>
      Effect.gen(function*() {
        const starts: Array<number> = []
        let firstFailure: number | undefined
        const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))
        const held = FileSystem.makeNoop({
          remove: (path) =>
            Effect.gen(function*() {
              const start = yield* monotonicMillis
              starts.push(start)
              yield* Effect.sleep("50 millis")
              // Only a try that starts after the bound succeeds.
              const late = firstFailure !== undefined && start - firstFailure > seconds * 1_000
              if (!late) firstFailure ??= yield* monotonicMillis
              yield* late ? Effect.void : Effect.fail(failure(path))
            })
        })
        const removing = yield* removal.pipe(
          Effect.provideService(FileSystem.FileSystem, held),
          Effect.exit,
          Effect.forkChild
        )
        yield* TestClock.adjust("1 second")
        yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 6_000)
        yield* TestClock.adjust(Duration.seconds(seconds + 30))
        const result = yield* Fiber.join(removing)
        const tries = `tries started at ${starts.join(", ")} ms, the first failure at ${firstFailure} ms`
        assert.isTrue(Exit.isFailure(result), `a try started after the ${seconds} seconds: ${tries}`)
        assert.isAtMost((starts.at(-1) ?? 0) - (firstFailure ?? 0), seconds * 1_000, tries)
      }))
  }
})
