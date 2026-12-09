// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, an Engine that serves reads the browser directory's default
// file, the folders around it and its own lock through synchronous calls
// through `node:ffi`. These cases hold that each such read is made on a
// worker (`WindowsEntryCalls.Calls`), so that a file system that stalls at an
// open holds that worker and not the thread that answers requests: one case
// by an Engine that answers a request while another's read is held
// (FileReadsStall.ts), the others by recording what the worker is asked.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool, Storage, WindowsEntryCalls } from "@xrio-dev/engine"
import { entryCallsWorkerScript } from "@xrio-dev/engine/Scripts"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem, Layer, Option, Redacted } from "effect"
import { HttpServer } from "effect/http"
import { mkdirSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { key } from "./RestClient.ts"

/** The folder a build is installed in, within the browser directory, and its executable's name. */
const buildName = "build"
const executable = "chrome.exe"

/**
 * A browser directory, made private as `xrio browser install` makes it,
 * whose default file names a build installed in its own folder there, with
 * an executable: what the Engine reads for each `GET /v1/engine`.
 */
const installedDirectory = Effect.gen(function*() {
  const releaseRuns = yield* SessionPool.runnableBuilds()
  const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
  const defaultName = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
  const fileSystem = yield* FileSystem.FileSystem
  const directory = win32.join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "browsers")
  yield* Storage.openStateDirectory(directory, { refuseShared: true })
  const defaultFile = win32.join(directory, defaultName)
  const build = win32.join(directory, buildName)
  writeFileSync(defaultFile, JSON.stringify({ version: library, folder: buildName, executable }))
  mkdirSync(build)
  writeFileSync(win32.join(build, executable), "")
  return { directory, defaultFile, build, releaseRuns }
})

/** The calls through a worker of this process's own, as `WindowsEntryCalls.Calls` makes them by default. */
const throughOwnWorker = WindowsEntryCalls.throughWorker(entryCallsWorkerScript)

/** Runs `effect` with each call of `WindowsEntryCalls.Calls` made by this process's own worker, its path kept in `asked`. */
const recordedIn = (asked: Array<string>) =>
  Effect.provideService(WindowsEntryCalls.Calls, {
    read: (path, limit) => Effect.suspend(() => (asked.push(path), throughOwnWorker.read(path, limit))),
    makePrivateFolder: (path) => Effect.suspend(() => (asked.push(path), throughOwnWorker.makePrivateFolder(path)))
  })

/** Whether `promise` has settled by the next turn of the event loop. */
const settled = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true, () => true), new Promise((done) => setImmediate(() => done(false)))])

describe.runIf(process.platform === "win32")("an Engine's reads while it serves, on Windows", () => {
  // On the live clock, since it listens on a socket.
  it.live(
    "answers another request while GET /v1/engine's read of the default file never returns",
    () =>
      Effect.gen(function*() {
        const { directory, releaseRuns } = yield* installedDirectory
        // Every read of a file's bytes held in its worker for 30 seconds; the folders read as they are.
        const lastAutoUpdate = BrowserBuilds.lastAutoUpdate(directory, releaseRuns).pipe(
          Effect.provideService(
            WindowsEntryCalls.Calls,
            WindowsEntryCalls.throughWorker(new URL("./FileReadsStall.ts", import.meta.url))
          ),
          Effect.provide(NodeServices.layer)
        )
        const held = new AbortController()
        const answered = yield* Effect.gen(function*() {
          const server = yield* HttpServer.HttpServer
          const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
          const ask = (path: string, signal?: AbortSignal) =>
            fetch(`http://127.0.0.1:${port}${path}`, {
              headers: { authorization: `Bearer ${key}` },
              signal: signal ?? null
            })
          const description = ask("/v1/engine", held.signal)
          // Long enough for the request to reach its read of the default file, which then holds its worker.
          yield* Effect.sleep("1 second")
          const begun = Date.now()
          const status = yield* Effect.promise(() => ask("/v1/health").then((response) => response.status))
          const took = Date.now() - begun
          const stillHeld = !(yield* Effect.promise(() => settled(description)))
          return { status, took, stillHeld }
        }).pipe(
          Effect.ensuring(Effect.sync(() => held.abort())),
          Effect.provide(
            Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(key), lastAutoUpdate }).pipe(
              Layer.provide(idleEngine),
              Layer.provideMerge(NodeServices.layer)
            )
          )
        )
        assert.strictEqual(answered.status, 200)
        assert.isBelow(answered.took, 5_000)
        // Where the default file is read on the thread that serves, it is read at once, never held, and its request has
        // been answered by now.
        assert.isTrue(answered.stillHeld)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.effect("reads the default file, the browser directory's list and the build's folder on the worker", () =>
    Effect.gen(function*() {
      const { build, defaultFile, directory, releaseRuns } = yield* installedDirectory
      const asked: Array<string> = []
      yield* Effect.exit(recordedIn(asked)(BrowserBuilds.current(directory, releaseRuns)))
      // The default file with its bytes (`OwnFiles.readOwnFile`), the folder it is in for the list it passes on
      // (`AccessList.heldEntryJudgment`), and the build's folder and its executable (`AccessList.heldFolderProblem`).
      for (const path of [defaultFile, build, win32.join(build, executable)]) assert.include(asked, path)
      assert.isAtLeast(asked.filter((path) => path === directory).length, 2, "the browser directory, found and judged")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads the Engine's lock on the worker as it holds the state directory", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = win32.join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "state")
      yield* Storage.openStateDirectory(directory, { refuseShared: true })
      const asked: Array<string> = []
      yield* recordedIn(asked)(EngineRecord.hold(directory))
      assert.include(asked, win32.join(directory, EngineRecord.lockFileName))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
