// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Exit, FileSystem, Logger, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { browserEventBound, childProcesses, launch, removeProfile, running } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"

/**
 * A process of the test's own that opens `file`, says so on its standard
 * output, and ends `lifetime` milliseconds later, holding the file open until
 * then: on Windows, a profile that holds it cannot be removed meanwhile.
 */
const standIn = Effect.fn("standIn")(function*(file: string, lifetime: number, scope: Scope.Scope) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const script = "require('node:fs').openSync(process.argv[1], 'w'); console.log('open'); "
    + `setTimeout(() => {}, ${lifetime})`
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", script, file], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  ).pipe(Scope.provide(scope))
  const said = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
  assert.deepEqual(said._tag === "Some" ? said.value : undefined, "open", "the stand-in holds its file")
  return handle
})

/**
 * On Windows, a process of the test's own that opens `file` sharing nothing,
 * so that removing it fails as busy, says so, and lets go of it `lifetime`
 * milliseconds later. Windows PowerShell, from the system folder, opens it:
 * Node opens every file it may delete.
 */
const exclusiveHolder = Effect.fn("exclusiveHolder")(function*(file: string, lifetime: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const powershell = `${process.env["SystemRoot"]}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  const script = `$held = [System.IO.File]::Open('${file}', 'OpenOrCreate', 'ReadWrite', 'None'); `
    + `[Console]::Out.WriteLine('open'); [Console]::Out.Flush(); `
    + `[System.Threading.Thread]::Sleep(${lifetime}); $held.Close()`
  const handle = yield* spawner.spawn(
    ChildProcess.make(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore"
    })
  )
  const said = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
  assert.deepEqual(said._tag === "Some" ? said.value.trim() : undefined, "open", "the holder holds its file")
  return handle
})

/**
 * A temporary directory holding one file, `held`, for `exclusiveHolder`, which
 * goes with the scope once the holder has let go.
 */
const heldProfile = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "xrio-parity-held-" }),
    (created) => Effect.ignore(removeProfile(created))
  )
  return { directory, file: `${directory}\\held` }
})

/** Runs `effect`, and gives how it ended and the messages it logged at the warning level. */
const warnings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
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
      const { browser, children } = yield* Effect.scoped(Effect.gen(function*() {
        const launched = yield* launch()
        const page = yield* Page.open(yield* BrowserContext.make(launched))
        const navigation = yield* Page.navigate(page, url, { maxWait: browserEventBound })
        assert.strictEqual(navigation.response?.status, 200, "the page")
        return { browser: launched, children: yield* childProcesses(launched) }
      }))
      assert.strictEqual(yield* browser.exitCode, 0, "the browser exited by itself, not by a kill")
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(browser.userDataDir), "its profile is removed")
      assert.isTrue(children.some(({ type }) => type === "renderer"), "the page's renderer is among its children")
      // On Windows nothing ends a browser's child processes with it. On
      // Linux, a child the browser left is reaped by whoever adopts it, which
      // in a container may never happen, so its ID alone says nothing.
      if (process.platform === "win32") {
        assert.deepEqual(children.filter(({ id }) => running(id)), [], "every child process has ended")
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
        const held = yield* standIn(`${launched.userDataDir}/held`, 10_000, outer)
        launched.waited.add(held.pid)
        return { browser: launched, holder: held }
      }))
      assert.isFalse(yield* holder.isRunning, "the stand-in ended before the scope closed")
      assert.strictEqual(yield* browser.exitCode, 0)
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(browser.userDataDir), "its profile is removed")
    }))

  // On Windows, a file a browser wrote as it closed has still been held, now
  // and then, after every one of its processes ended, by something outside
  // them. A process of the test's own holds one here instead.
  it.effect.skipIf(process.platform !== "win32")(
    "on Windows, a profile held for less than five seconds is removed when tried again, with a warning",
    () =>
      Effect.gen(function*() {
        const { directory, file } = yield* heldProfile
        yield* exclusiveHolder(file, 1_500)
        const { result, logged } = yield* warnings(removeProfile(directory))
        assert.isTrue(Exit.isSuccess(result), "the removal succeeded")
        assert.isDefined(Exit.isSuccess(result) ? result.value : undefined, "it was tried again")
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(directory), "the profile is removed")
        assert.include(logged, "A browser's profile was removed only when tried again")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "on Windows, a profile still held after five seconds fails its removal as busy",
    () =>
      Effect.gen(function*() {
        const { directory, file } = yield* heldProfile
        yield* exclusiveHolder(file, 60_000)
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
