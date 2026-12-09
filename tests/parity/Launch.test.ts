// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { NodeFfi } from "@xrio-dev/engine"
import { Duration, Effect, Exit, FileSystem, Logger, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { browserEventBound, childProcesses, follow, launch, processesEnded, removeProfile, running } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"

/**
 * A process of the test's own, in `scope`, that says so on its standard
 * output once it runs, and ends `lifetime` milliseconds later.
 */
const standIn = Effect.fn("standIn")(function*(lifetime: number, scope: Scope.Scope) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", `console.log("running"); setTimeout(() => {}, ${lifetime})`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore"
    })
  ).pipe(Scope.provide(scope))
  const said = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
  assert.deepEqual(said._tag === "Some" ? said.value : undefined, "running", "the stand-in runs")
  return handle
})

// What `node:ffi` takes for the two functions of `kernel32.dll` the holder
// below calls, in their C order. A handle Windows gives is a bigint.
const kernelSignatures = {
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" }
} as const

/** The part of `node:ffi` the holder uses, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (path: string, given: typeof kernelSignatures) => {
    readonly functions: {
      readonly CreateFileW: (
        path: Buffer,
        access: number,
        share: number,
        security: bigint,
        disposition: number,
        flags: number,
        template: bigint
      ) => bigint
      readonly CloseHandle: (handle: bigint) => number
    }
  }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

const GENERIC_WRITE = 0x40000000
const CREATE_ALWAYS = 2
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn

/**
 * On Windows, holds `file` open from this process, sharing nothing, so that
 * removing it fails as busy, until `lifetime` passes or the scope closes,
 * whichever comes first. It calls Windows itself, since Node opens every
 * file so that it may be deleted, and a process of its own would start late
 * on a loaded machine.
 */
const exclusiveHold = Effect.fn("exclusiveHold")(function*(file: string, lifetime: Duration.Input) {
  const module = NodeFfi.load()
  if (!hasFfi(module)) assert.fail(NodeFfi.windowsNeeds(process.versions.node))
  const { CreateFileW, CloseHandle } = module.dlopen("kernel32.dll", kernelSignatures).functions
  let held = false
  const letGo = Effect.fn("exclusiveHold.letGo")((handle: bigint) =>
    Effect.sync(() => {
      if (held) CloseHandle(handle)
      held = false
    })
  )
  // The open and its close's finalizer are one step, so that no
  // interruption between them leaves the file held.
  const handle = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const opened = CreateFileW(Buffer.from(`${file}\0`, "utf16le"), GENERIC_WRITE, 0, 0n, CREATE_ALWAYS, 0, 0n)
      held = opened !== 0n && BigInt.asUintN(64, opened) !== INVALID_HANDLE_VALUE
      return opened
    }),
    letGo
  )
  assert.isTrue(held, "the file is held")
  yield* letGo(handle).pipe(Effect.delay(lifetime), Effect.forkScoped)
})

/**
 * A temporary directory holding one file, `held`, for `exclusiveHold`, which
 * goes with the scope once the file is let go.
 */
const heldProfile = Effect.fn("heldProfile")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "xrio-parity-held-" }),
    (created) => Effect.ignore(removeProfile(created))
  )
  return { directory, file: `${directory}\\held` }
})

/** Runs `effect`, and gives how it ended and the messages it logged at the warning level. */
const warnings = Effect.fn("warnings")(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const logged: Array<string> = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") logged.push(String(entry.message))
  })
  const result = yield* Effect.exit(effect.pipe(Effect.provide(Logger.layer([logger]))))
  return { result, logged }
})

layer(NodeServices.layer, { excludeTestServices: true })("Launch", (it) => {
  // Closing the scope once waited only for the browser's pipe to close, which
  // it does while the browser is still writing its profile. The browser was
  // then killed, and on Windows its profile could not be removed until the
  // files it held were released, so the scope failed to close.
  it.effect("closing a launch's scope lets its browser exit by itself, then removes its profile", () =>
    Effect.gen(function*() {
      const url = yield* serveBlankPage()
      const outer = yield* Effect.scope
      const { browser, children } = yield* Effect.scoped(Effect.gen(function*() {
        const launched = yield* launch()
        const page = yield* Page.open(yield* BrowserContext.make(launched))
        const navigation = yield* Page.navigate(page, url, { maxWait: browserEventBound })
        assert.strictEqual(navigation.response?.status, 200, "the page")
        const listed = yield* Effect.forEach(yield* childProcesses(launched), (info) => follow(info)).pipe(
          Scope.provide(outer)
        )
        return { browser: launched, children: listed }
      }))
      assert.strictEqual(yield* browser.exitCode, 0, "the browser exited by itself, not by a kill")
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(browser.userDataDir), "its profile is removed")
      assert.isTrue(children.some(({ type }) => type === "renderer"), "the page's renderer is among its children")
      // On Windows nothing ends a browser's child processes with it. On
      // Linux, a child the browser left is reaped by whoever adopts it, which
      // in a container may never happen, so its ID alone says nothing.
      if (process.platform === "win32") {
        assert.deepEqual(children.filter((child) => !child.ended()), [], "every child process has ended")
      }
    }))

  // On Windows a browser's network service has held its profile's files
  // after the browser's own exit, and nothing ended it with the browser. A
  // process of the test's own stands in for it, as no child of the browser
  // can be held alive on purpose.
  it.effect("closing a launch's scope waits for a process it waits for, then removes its profile", () =>
    Effect.gen(function*() {
      const outer = yield* Effect.scope
      const { browser, holder } = yield* Effect.scoped(Effect.gen(function*() {
        const launched = yield* launch()
        // Longer than a browser's exit has taken, so that a close that does not
        // wait for it ends first.
        const held = yield* standIn(10_000, outer)
        yield* launched.waitFor(held.pid, "stand-in")
        return {
          browser: launched,
          holder: yield* follow({ id: held.pid, type: "stand-in" }).pipe(Scope.provide(outer))
        }
      }))
      // As the scope waits for it: by Windows, the process has its exit code, before Node may have
      // read its end.
      assert.isTrue(holder.ended(), "the stand-in ended before the scope closed")
      assert.strictEqual(yield* browser.exitCode, 0)
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(browser.userDataDir), "its profile is removed")
    }))

  // Windows gives an ended process's ID to another. A process followed from
  // its listing reads as ended once it has, though its ID now names a running
  // process, this one.
  it.effect.skipIf(process.platform !== "win32")(
    "on Windows, a followed process reads as ended once it has, whatever process takes its ID",
    () =>
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const ending = yield* spawner.spawn(
          ChildProcess.make(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore"
          })
        )
        const followed = yield* follow({ id: ending.pid, type: "renderer" })
        assert.isFalse(followed.ended(), "it runs as it is followed")
        yield* ending.exitCode
        assert.isTrue(running(process.pid))
        yield* processesEnded([{ ...followed, id: process.pid }], "1 second")
      })
  )

  // On Windows, removals have failed on files a browser wrote as it closed,
  // after every process the close waits for had ended. The test holds one
  // here instead.
  it.effect.skipIf(process.platform !== "win32")(
    "on Windows, a profile held for less than five seconds is removed when tried again, with a warning",
    () =>
      Effect.gen(function*() {
        const { directory, file } = yield* heldProfile()
        yield* exclusiveHold(file, "1500 millis")
        const { result, logged } = yield* warnings(removeProfile(directory))
        assert.isTrue(Exit.isSuccess(result), Exit.isFailure(result) ? String(result.cause) : "the removal succeeded")
        assert.isDefined(Exit.isSuccess(result) ? result.value : undefined, "it was tried again")
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(directory), "the profile is removed")
        assert.include(logged, "A browser's profile was removed only when tried again")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "on Windows, a profile still held after five seconds fails its removal as busy",
    () =>
      Effect.gen(function*() {
        const { directory, file } = yield* heldProfile()
        yield* exclusiveHold(file, "60 seconds")
        const started = Date.now()
        const { result } = yield* warnings(removeProfile(directory))
        const took = Date.now() - started
        assert.isTrue(Exit.isFailure(result), "the removal failed")
        assert.isAtLeast(took, 5_000, "after the five seconds of tries")
        assert.isBelow(took, 30_000)
        const error = yield* Effect.flip(result)
        assert.strictEqual(error.reason._tag, "Busy")
      })
  )
})
