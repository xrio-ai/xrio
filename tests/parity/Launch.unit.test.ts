// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Connection } from "@xrio-dev/driver"
import { makeFakeBrowser } from "@xrio-dev/driver/test/FakeBrowser"
import { Clock, Deferred, Effect, Exit, Fiber, FileSystem, Logger, PlatformError } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import {
  closeLaunched,
  type Closing,
  follow,
  followChildren,
  processesEnded,
  type ProcessFunctions,
  removeProfile,
  running
} from "./Launch.ts"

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
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") lines.push(Logger.formatLogFmt.log(entry))
  })
  const result = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
  return { result, lines }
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

/** A removal of a file something holds, as Node's `remove` fails on Windows. */
const busy = (path: string) =>
  PlatformError.systemError({
    _tag: "Busy",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: "EBUSY" })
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
      assert.include(error.message, `${pid} (network)`)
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
      assert.sameMembers(steps, ["children", "close", "drain", "kill", "exit"])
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
})
