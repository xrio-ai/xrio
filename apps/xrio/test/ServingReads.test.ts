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
import { Duration, Effect, Fiber, FileSystem, Layer, Option, Redacted } from "effect"
import { HttpServer } from "effect/http"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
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

/**
 * Waits for the file `FileReadsStall.ts` writes beside `file` once it holds
 * the read of `file`'s bytes, for at most 15 seconds: a read made elsewhere
 * than on the worker writes none, and fails the wait.
 */
const heldReadOf = (file: string) =>
  Effect.gen(function*() {
    const marker = `${file}.held`
    for (let waited = 0; !existsSync(marker); waited += 50) {
      yield* waited >= 15_000
        ? Effect.die(new Error(`the worker never held the read of ${file}`))
        : Effect.sleep("50 millis")
    }
  })

/** Whether `promise` has settled by the next turn of the event loop. */
const settled = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true, () => true), new Promise((done) => setImmediate(() => done(false)))])

describe.runIf(process.platform === "win32")("an Engine's reads while it serves, on Windows", () => {
  // On the live clock, since it listens on a socket.
  it.live(
    "answers another request while GET /v1/engine's read of the default file stalls",
    () =>
      Effect.gen(function*() {
        const { defaultFile, directory, releaseRuns } = yield* installedDirectory
        // The first read of a file's bytes held in its worker for 30 seconds; the folders read as they are.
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
          // The request has reached its read of the default file, which now holds its worker.
          yield* heldReadOf(defaultFile)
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
        assert.isTrue(answered.stillHeld)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  // On the live clock, since it listens on a socket and its deadline is the Engine's own.
  it.live(
    "answers GET /v1/engine within its limit while its read stalls, then the next request's and the update's reads",
    () =>
      Effect.gen(function*() {
        const { build, defaultFile, directory, releaseRuns } = yield* installedDirectory
        // One set of workers, as the Engine's process has, for the requests and for the update's read alike; the
        // first read of a file's bytes held for 30 seconds, every later one made.
        const calls = WindowsEntryCalls.throughWorker(new URL("./FileReadsStall.ts", import.meta.url))
        const onCalls = Effect.provideService(WindowsEntryCalls.Calls, calls)
        const lastAutoUpdate = BrowserBuilds.lastAutoUpdateForRequest(directory, releaseRuns).pipe(
          onCalls,
          Effect.provide(NodeServices.layer)
        )
        const answered = yield* Effect.gen(function*() {
          const server = yield* HttpServer.HttpServer
          const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
          /** `GET /v1/engine`'s status and how long it took, or a failure past 5 seconds. */
          const described = Effect.tryPromise(async () => {
            const begun = Date.now()
            const response = await fetch(`http://127.0.0.1:${port}/v1/engine`, {
              headers: { authorization: `Bearer ${key}` },
              signal: AbortSignal.timeout(5_000)
            })
            await response.text()
            return { status: response.status, took: Date.now() - begun }
          })
          const first = yield* Effect.forkChild(described)
          yield* heldReadOf(defaultFile)
          const held = yield* Fiber.join(first)
          const next = yield* described
          // The daily update reads the default build through the same workers (`autoUpdate`, `current`).
          const update = yield* BrowserBuilds.current(directory, releaseRuns).pipe(
            onCalls,
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.die(new Error("the update's read waited"))
            })
          )
          return { held, next, update }
        }).pipe(
          Effect.provide(
            Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(key), lastAutoUpdate }).pipe(
              Layer.provide(idleEngine),
              Layer.provideMerge(NodeServices.layer)
            )
          )
        )
        // The held read is given up on at the limit, and the request answered without it.
        assert.strictEqual(answered.held.status, 200)
        assert.isBelow(answered.held.took, Duration.toMillis(BrowserBuilds.requestReadLimit) + 1_000)
        // The next request's read, and the update's, go to another worker, which reads the default file.
        assert.strictEqual(answered.next.status, 200)
        assert.strictEqual(Option.getOrUndefined(answered.update)?.executablePath, win32.join(build, executable))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.effect("makes each read of the default build's look on the worker, in the order it judges them", () =>
    Effect.gen(function*() {
      const { build, defaultFile, directory, releaseRuns } = yield* installedDirectory
      const asked: Array<string> = []
      const found = yield* recordedIn(asked)(BrowserBuilds.current(directory, releaseRuns))
      assert.strictEqual(Option.getOrUndefined(found)?.executablePath, win32.join(build, executable))
      // After the browser directory is found (`Storage.findOwnFolder`), each read of the look, one by one: the default
      // file with its bytes (`OwnFiles.readOwnFile`); the folder it is in, for the list it passes on
      // (`AccessList.heldEntryJudgment`); then the build's folder (`AccessList.heldFolderProblem`): the folder it is
      // in again, the build's folder as an entry there and for its own list, and its executable. A read made on the
      // thread that serves is missing from these, whichever it is.
      const look = asked.indexOf(defaultFile)
      assert.deepStrictEqual(asked.slice(look, look + 6), [
        defaultFile,
        directory,
        directory,
        build,
        build,
        win32.join(build, executable)
      ])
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
