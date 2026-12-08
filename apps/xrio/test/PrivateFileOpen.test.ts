// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { AccessList, WindowsEntryCalls } from "@xrio-dev/engine"
import { entryCallsWorkerScript } from "@xrio-dev/engine/Scripts"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { openedStateDirectory } from "@xrio-dev/engine/test/Paths"
import { Duration, Effect, Fiber, FileSystem, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { randomBytes } from "node:crypto"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import type { FileHandle } from "node:fs/promises"
import { join, sep } from "node:path"
import { vi } from "vitest"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineRunning } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as PrivateFile from "../src/PrivateFile.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { xrio } from "./Xrio.ts"

/** How long each open waits before Node's own, while `slow` is set: a file system slow to answer. */
const openDelay = 500

/**
 * The longest a case waits for what the mock signals, beyond any delay the
 * case gives the mock: a step takes it only on a machine stalled for seconds.
 * One open took 4 s behind a busy pool of Node's threads in a probe, so on a
 * machine that slow, a case whose steps together outlast its own time limit
 * fails by that limit, whose message names no step.
 */
const hang = Duration.seconds(5)

const opens = vi.hoisted(() => {
  const state = {
    slow: false,
    /** While set, only opens of a path in this folder wait while `slow` is set, or are held while `openHold` is. */
    slowWithin: undefined as string | undefined,
    /** While set, each open, of a path in `slowWithin` alone when that is set, waits for it before Node's own. */
    openHold: undefined as Promise<void> | undefined,
    /** While set, each handle's `close` waits for it before the handle's own. */
    closeHold: undefined as Promise<void> | undefined,
    /** The paths of the opens begun, in the order they began. */
    paths: [] as Array<string>,
    /** The opens begun, the handles they gave, the handles closed, and the opens that failed. */
    begun: 0,
    opened: 0,
    closed: 0,
    failed: 0
  }
  let waiting: Array<() => void> = []
  /** Wakes every `until` waiting, to check its condition again, after a count has changed. */
  const changed = () => {
    const woken = waiting
    waiting = []
    for (const wake of woken) wake()
  }
  return Object.assign(state, {
    changed,
    /** Records an open of `path` as it begins: its path, and the count of those begun. */
    began: (path: string) => {
      state.paths.push(path)
      state.begun++
      changed()
    },
    /** Resolves once `check` holds, checked again each time a count changes. */
    until: (check: () => boolean): Promise<void> =>
      new Promise((resolve) => {
        const look = () => (check() ? resolve() : waiting.push(look))
        look()
      }),
    /** Whether every open begun has failed or given a handle since closed. */
    settled: () => state.begun === state.closed + state.failed,
    /** Holds every open from now until the function it gives is called. */
    holdOpens: () => {
      const { promise: held, resolve: release } = Promise.withResolvers<void>()
      state.openHold = held
      return () => {
        state.openHold = undefined
        release()
      }
    },
    /** Holds every handle's close from now until the function it gives is called. */
    holdCloses: () => {
      const { promise: held, resolve: release } = Promise.withResolvers<void>()
      state.closeHold = held
      return () => {
        state.closeHold = undefined
        release()
      }
    },
    /** Starts the counts again; only once the opens before are settled, so that none of theirs comes in later. */
    reset: () => {
      state.paths = []
      state.begun = 0
      state.opened = 0
      state.closed = 0
      state.failed = 0
    },
    /** `handle`, counted as given, with its `close` counted once it has closed. */
    counted: (handle: FileHandle) => {
      state.opened++
      changed()
      const close = handle.close.bind(handle)
      handle.close = async () => {
        if (state.closeHold !== undefined) await state.closeHold
        await close()
        state.closed++
        changed()
      }
      return handle
    }
  })
})

// Node's `open`, recording each open's path and counting it as it begins, then held while `opens.openHold` is set,
// then made to wait `openDelay` while `opens.slow` is set, both for a path in
// `opens.slowWithin` alone when that is set; with each handle's `close` held while `opens.closeHold` is; counting the handles it gives,
// those closed and the opens that failed, each count waking the cases' waits, so that a case waits for what it
// checks, such as a handle that came after its read ended to be closed, not for a time it guesses long enough. The
// finder's, the record's and `xrio serve`'s cases below are here for this same mock, which reaches every read of the
// Engine's private files off Windows, and `heldReads` on Windows.
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      opens.began(String(args[0]))
      if (opens.openHold !== undefined && slowedAt(String(args[0]))) await opens.openHold
      if (opens.slow && slowedAt(String(args[0]))) {
        await new Promise((resolve) => setTimeout(resolve, openDelay))
      }
      const handle = await actual.open(...args).catch((cause: unknown) => {
        opens.failed++
        opens.changed()
        throw cause
      })
      return opens.counted(handle)
    }
  }
})

/** Whether an open of `path` waits while `opens.slow` is set: any, or one in `opens.slowWithin` alone when that is set. */
const slowedAt = (path: string) => opens.slowWithin === undefined || path.startsWith(`${opens.slowWithin}${sep}`)

/** The calls through a worker of this process's own, as `WindowsEntryCalls.Calls` makes them by default. */
const throughWorker = WindowsEntryCalls.throughWorker(entryCallsWorkerScript)

/**
 * On Windows, where each of the Engine's private files is read through one
 * handle on a worker (`WindowsEntryCalls.Calls`), the reads the mock's state
 * stands for: counted as each begins, held while `opens.openHold` is set,
 * made to wait as the mock's open waits, then read through the worker, the
 * one handle it opens counted as given and, once `opens.closeHold` lets it,
 * closed. A read given up on goes on to its end, as an open given up on
 * does. A read of an entry alone, with no limit, as Storage reads the state
 * directory and the folders around it, goes to the worker as it is, so that
 * the mock stands for the private files' reads alone, as it did before
 * Storage read through the worker. The cases of an interrupted read and of a
 * file system slow to open below are given it; off Windows nothing reads
 * through it.
 */
const heldReads: WindowsEntryCalls.ReadThroughOneHandle = (path, limit) =>
  limit === undefined ? throughWorker.read(path) : Effect.callback((resume) => {
    let abandoned = false
    void (async () => {
      opens.began(path)
      if (opens.openHold !== undefined && slowedAt(path)) await opens.openHold
      if (opens.slow && slowedAt(path)) await new Promise((resolve) => setTimeout(resolve, openDelay))
      const read = await Effect.runPromise(Effect.exit(throughWorker.read(path, limit)))
      opens.opened++
      opens.changed()
      if (!abandoned) resume(read)
      if (opens.closeHold !== undefined) await opens.closeHold
      opens.closed++
      opens.changed()
    })()
    return Effect.sync(() => {
      abandoned = true
    })
  })

/** Gives `heldReads` as the reads of the Engine's private files on Windows. */
const withHeldReads = Effect.provideService(WindowsEntryCalls.Calls, {
  read: heldReads,
  makePrivateFolder: throughWorker.makePrivateFolder
})

/** Fails the case, saying what did not happen, when `effect` takes longer than `within`, by default `hang`. */
const orHang = (what: string, within: Duration.Input = hang) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: within,
      orElse: () =>
        Effect.sync(() => assert.fail(`${what}: not within ${Duration.format(Duration.fromInputUnsafe(within))}`))
    })
  )

/** Waits until the mock's counts meet `check`, as `orHang` bounds it. */
const until = (check: () => boolean, what: string, within?: Duration.Input) =>
  Effect.promise(() => opens.until(check)).pipe(orHang(what, within))

/**
 * Waits until every open begun has failed or given a handle since closed,
 * `delay` and a hang at most, and stops the mock's waits for the next case.
 */
const settle = (delay: Duration.Input = Duration.zero) =>
  until(opens.settled, "every handle given closed", Duration.sum(Duration.fromInputUnsafe(delay), hang)).pipe(
    Effect.ensuring(Effect.sync(() => {
      opens.slow = false
    }))
  )

describe("PrivateFile.read, interrupted", () => {
  it.live(
    "ends at once when its caller gives up while the open is still under way, and closes the handle that comes later",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
        yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
        opens.reset()
        // The open is held until the read has ended, so that it is under way however slow the machine is: a caller
        // that gives up by a time it sets, as a timeout, could give up before the open began, or after it ended.
        const release = opens.holdOpens()
        yield* Effect.addFinalizer(() => Effect.sync(release))
        const reading = yield* Effect.forkChild(PrivateFile.read(file, 1_024))
        yield* until(() => opens.begun === 1, "the read's open begun")
        // A caller's timeout ends the read as this does, by interrupting it.
        yield* Fiber.interrupt(reading).pipe(orHang("the read ended, its open still held"))
        assert.strictEqual(opens.opened, 0)
        release()
        yield* until(() => opens.closed === 1, "the handle that came after the read ended closed")
        assert.strictEqual(opens.opened, 1)
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  it.live("reads the file whole when nothing interrupts it, and closes its handle", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
      yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
      opens.slow = true
      opens.reset()
      const found = yield* PrivateFile.read(file, 1_024)
      opens.slow = false
      assert.strictEqual(found?.kind, "File")
      assert.strictEqual(found?.kind === "File" ? found.bytes?.toString() : undefined, "{}")
      yield* until(() => opens.closed === 1, "its handle closed")
      assert.strictEqual(opens.opened, 1)
    }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)), 10_000)

  it.live("ends without waiting for its handle's close, which comes later", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
      yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
      opens.reset()
      // The close is held until the read has ended, so that a read that waited for it would not end. The read runs
      // in a fiber of its own, whose end the case waits for: a read that waited for the close would do so where
      // nothing interrupts it, and the case would wait with it, not fail when its wait runs out.
      const release = opens.holdCloses()
      yield* Effect.addFinalizer(() => Effect.sync(release))
      const reading = yield* Effect.forkChild(PrivateFile.read(file, 1_024))
      const found = yield* Fiber.join(reading).pipe(orHang("the read ended, its handle's close still held"))
      assert.strictEqual(found?.kind, "File")
      assert.strictEqual(opens.closed, 0)
      release()
      yield* until(() => opens.closed === 1, "its handle closed")
      assert.strictEqual(opens.opened, 1)
    }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)), 10_000)
})

describe.runIf(process.platform === "win32")("PrivateFile.read on Windows, through one handle", () => {
  it.live(
    "reads a file through no open of Node's, and fails, naming it, where this user may not read its access list",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const file = join(directory, EngineRecord.recordFileName)
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.writeFileString(file, "{}"))
        opens.reset()
        const found = yield* PrivateFile.read(file, 1_024)
        assert.strictEqual(found?.kind === "File" ? found.bytes?.toString() : found?.kind, "{}")
        assert.strictEqual(opens.begun, 0)
        // Reading the file's list is denied to this user and to its owner, which may otherwise always read it: the
        // file is there, and is refused rather than taken for none.
        icacls(file, "/deny", `*${yield* AccessList.user}:(RC)`, "*S-1-3-4:(RC)")
        const failed = yield* Effect.flip(PrivateFile.read(file, 1_024))
        assert.include(failed.message, "PrivateFile.read")
        assert.include(failed.message, file)
        assert.isTrue(existsSync(file))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})

describe("Finder.findOrStart, on a file system slow to open", () => {
  it.live(
    "ends its wait by its deadline when a look takes all the time left, not a look's pause later",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        // An Engine of this process's own holds the state directory, with a record, so that each look reads the
        // record, whose open waits `openDelay`: longer than the whole wait.
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        opens.slow = true
        const begun = Date.now()
        const refused = yield* Effect.flip(Finder.findOrStart(directory, { wait: Duration.millis(30) }))
        const took = Date.now() - begun
        assert.strictEqual(refused._tag, "EngineNotFound")
        // Before the fix, the finder paused `lookEvery`, 100 ms, after the look that took the last of the time.
        assert.isBelow(took, 30 + Duration.toMillis(Finder.lookEvery) - 10)
        yield* settle(openDelay)
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})

describe("EngineRecord.holder, on a file system slow to open", () => {
  it.live(
    "gives up the record of an Engine found holding the lock once its read outlasts its wait, saying so",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        opens.slow = true
        const begun = Date.now()
        const running = yield* EngineRecord.holder(directory, { nameWait: Duration.millis(50) })
        const took = Date.now() - begun
        assert.isBelow(took, openDelay / 2)
        assert.isUndefined(running?.record)
        assert.include(running?.unreadable?.reason ?? "", "it could not be read within 50ms")
        yield* settle(openDelay)
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})

describe("xrio serve, refused, on a file system slow to open", () => {
  it.live(
    "refuses at the end of one 3 s window from finding the lock held, its record's read and its look both, when the record's reads are slow",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* openedStateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        yield* fileSystem.writeFileString(
          join(directory, KeyFile.fileName),
          `${randomBytes(32).toString("base64url")}\n`,
          { mode: 0o600 }
        )
        // The run reads a test clock, which only the case moves, and every read of a file's bytes in the state
        // directory, through the stand-in for `open` or, on Windows, `heldReads`, is held until the case lets it go:
        // so the window is read on the run's own clock, whatever the runner's pace. A read of an entry alone, as
        // `heldReads` passes on to the worker, is not held, nor is a read outside the state directory, as the
        // settings' read of the browser directory's default file. The lock is checked through SQLite, which reads
        // nothing through either. The look's span, which ends as the look does, is read on the same clock.
        const clock = yield* TestClock.make()
        const looks: Array<Tracer.Span> = []
        const recording = Tracer.make({
          span: (options) => {
            const span = Tracer.nativeTracer.span(options)
            if (options.name === "Finder.look") looks.push(span)
            return span
          }
        })
        const record = join(directory, EngineRecord.recordFileName)
        const recordReads = () => opens.paths.filter((path) => path === record).length
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            opens.openHold = undefined
            opens.slowWithin = undefined
          })
        )
        opens.reset()
        opens.slowWithin = directory
        const releaseFirst = opens.holdOpens()
        yield* Effect.addFinalizer(() => Effect.sync(releaseFirst))
        const serving = yield* Effect.forkChild(
          xrio(["serve"], { clock, env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory } }).pipe(
            Effect.withTracer(recording)
          )
        )
        yield* until(() => recordReads() === 1, "the refused start's read of the record begun")
        // The refused start's read of the record takes 2 s of its 3; the opens after it are held again before it
        // is let go, so that the look's own read of the record is held from its start.
        yield* clock.adjust(Duration.seconds(2))
        const releaseLook = yield* Effect.sync(() => {
          releaseFirst()
          return opens.holdOpens()
        })
        yield* Effect.addFinalizer(() => Effect.sync(releaseLook))
        yield* until(() => recordReads() === 2, "the look's read of the record begun")
        // The look at the record's URL has the 1 s left: it ends once the clock reaches the window's end, with its
        // read of the record still held, and its span ends then, on the run's clock. Given less time, its span
        // would have ended before, whenever the run itself ends; given a time of its own, the run would still wait.
        yield* clock.adjust(Duration.seconds(1))
        const ran = yield* Fiber.join(serving).pipe(orHang("the refusal at the 3 s window's end"))
        const windowEnd = clock.currentTimeNanosUnsafe()
        assert.lengthOf(looks, 1)
        const looked = looks[0]?.status
        assert.strictEqual(looked?._tag === "Ended" ? looked.endTime : undefined, windowEnd, "the look's end")
        assert.strictEqual(ran.code, engineRunning, ran.stderr)
        assert.include(ran.stderr, "was not found running at its record's URL yet")
        assert.notInclude(opens.paths, join(directory, KeyFile.fileName), opens.paths.join("\n"))
        releaseLook()
        yield* settle()
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000
  )
})

describe("Finder.findOrStart, on a file system slow to open, when the Engine it started fails", () => {
  it.live(
    "says so as the Engine exits, without waiting for the look under way to end",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const fileSystem = yield* FileSystem.FileSystem
        const exitNow = join(yield* fileSystem.makeTempDirectoryScoped(), "exit")
        opens.reset()
        // Every open of this process is held until the finder has answered. The Engine started is a holder that
        // takes the lock, writes its record and exits with 2 once the file `exitNow` is there, which is written once
        // this process's look has begun to open that record: the exit comes while that open is under way, however
        // slow the machine is to start the holder or to look.
        const release = opens.holdOpens()
        yield* Effect.addFinalizer(() => Effect.sync(release))
        const finding = yield* Effect.forkChild(Effect.flip(
          Finder.findOrStart(directory, {
            xrio: [process.execPath, EngineRecordProcess.path, directory, "http://127.0.0.1:2", `when:${exitNow}`],
            wait: Duration.minutes(10)
          })
        ))
        yield* until(() => opens.begun === 1, "the look's open of the record begun", Duration.minutes(1))
        writeFileSync(exitNow, "")
        // Told once the look under way ended, it would never come, its open held until it has.
        const refused = yield* Fiber.join(finding).pipe(
          orHang("the finder's answer, the look's open still held", Duration.minutes(1))
        )
        assert.strictEqual(opens.opened, 0)
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "exited with 2 before it was found running"
        )
        // The handle of the open the look left comes once the open is let go, and is closed then.
        release()
        yield* settle()
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    150_000
  )

  it.live(
    "leaves no holder waiting for a file to exit on once the folder that file goes in is gone",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* openedStateDirectory
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const { child, line } = yield* EngineRecordProcess.start(
          directory,
          "http://127.0.0.1:2",
          `when:${join(folder, "exit")}`
        ).pipe(orHang("the holder's first line", Duration.minutes(1)))
        assert.strictEqual(line, "held")
        rmSync(folder, { recursive: true, force: true })
        yield* EngineRecordProcess.exited(child).pipe(orHang("the holder's exit", Duration.minutes(1)))
        assert.strictEqual(child.exitCode, 3)
      }).pipe(withHeldReads, Effect.scoped, Effect.provide(NodeServices.layer)),
    150_000
  )
})
