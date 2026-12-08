// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, PlatformError } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { closeLaunched, type Closing, follow, processesEnded, removeProfile, running } from "./Launch.ts"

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
    waited: parts.waited ?? (() => [])
  }
}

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
      assert.deepEqual(steps, ["children", "close", "drain", "kill"])
      assert.strictEqual(error._tag, "BrowserProcessesLeft")
      assert.include(error.message, `${pid} (network)`)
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
