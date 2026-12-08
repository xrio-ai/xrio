// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { browserEventBound, childProcesses, launch, running } from "./Launch.ts"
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
})
