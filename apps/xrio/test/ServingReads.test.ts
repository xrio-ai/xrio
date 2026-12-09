// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, an Engine that serves reads the browser directory's default
// file, the folders around it and its own lock through synchronous calls
// through `node:ffi`. These cases hold that each such read is made on a
// worker (`WindowsEntryCalls.Calls`), so that a file system that stalls at an
// open holds that worker and not the thread that answers requests, and that
// a request's read held so is given up on in time and holds nothing after
// it: two cases by an Engine whose read of the default file a stand-in
// worker holds (FileReadsStall.ts), the others by recording what the worker
// is asked.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool, Storage, WindowsEntryCalls } from "@xrio-dev/engine"
import { entryCallsWorkerScript } from "@xrio-dev/engine/Scripts"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { DateTime, Duration, Effect, Fiber, FileSystem, Layer, Option, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { type AutoUpdateInstall, EngineDescriptionResponse } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { describeTimeout } from "../src/EngineAsked.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as ServeCommand from "../src/ServeCommand.ts"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { key } from "./RestClient.ts"

/** The folder a build is installed in, within the browser directory, and its executable's name. */
const buildName = "build"
const executable = "chrome.exe"

/** The build `autoUpdate` made the default in the browser directory these cases make, as `GET /v1/engine` gives it. */
const installed = {
  build: "0123456789abcdef",
  sha256: "a".repeat(64),
  installedAt: "2026-12-05T01:02:03.004Z"
} as const

/**
 * A browser directory, made private as `xrio browser install` makes it,
 * whose default file names a build `autoUpdate` installed and made the
 * default, in its own folder there with its record and an executable: what
 * an Engine started on it reads for each `GET /v1/engine`.
 */
const installedDirectory = Effect.gen(function*() {
  const releaseRuns = yield* SessionPool.runnableBuilds()
  const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
  const defaultName = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
  const fileSystem = yield* FileSystem.FileSystem
  const directory = win32.join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "browsers")
  yield* Storage.openStateDirectory(directory, { refuseShared: true })
  const defaultFile = win32.join(directory, defaultName)
  const build = win32.join(directory, buildName)
  const { build: identifier, installedAt, sha256 } = installed
  writeFileSync(
    defaultFile,
    JSON.stringify({
      version,
      build: identifier,
      sha256,
      folder: buildName,
      executable,
      madeDefaultBy: "autoUpdate",
      madeDefaultAt: installedAt
    })
  )
  mkdirSync(build)
  writeFileSync(win32.join(build, executable), "")
  // The record an install writes in a build's folder, which says the same build as the default file.
  writeFileSync(
    win32.join(build, ".xrio-installed.json"),
    JSON.stringify({ version, build: identifier, sha256, executable })
  )
  return { directory, defaultFile, build, releaseRuns, version }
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
 * Workers that make every call as the Engine's do, but for the read of
 * `file`'s bytes, which the first of them asked for it holds for 30 seconds
 * (FileReadsStall.ts), as a share that stalls would.
 */
const stallingTheReadOf = (file: string) => {
  writeFileSync(`${file}.stall`, "")
  return WindowsEntryCalls.throughWorker(new URL("./FileReadsStall.ts", import.meta.url))
}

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

const decodeDescription = Schema.decodeUnknownSync(Schema.fromJsonString(EngineDescriptionResponse))

/** Whether `promise` has settled by the next turn of the event loop. */
const settled = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true, () => true), new Promise((done) => setImmediate(() => done(false)))])

/** `effect` with an Engine listening on loopback that gives `lastAutoUpdate` for each `GET /v1/engine`. */
const servedWith = <A, E, R>(
  lastAutoUpdate: Effect.Effect<Option.Option<AutoUpdateInstall>>,
  effect: Effect.Effect<A, E, R>
) =>
  effect.pipe(
    Effect.provide(
      Server.layer({
        host: "127.0.0.1",
        port: 0,
        key: Redacted.make(key),
        lastAutoUpdate
      }).pipe(Layer.provide(idleEngine), Layer.provideMerge(NodeServices.layer))
    )
  )

/** The Engine's port, as its listener has it. */
const portOf = Effect.map(
  HttpServer.HttpServer,
  (server) => server.address._tag === "UnixPathAddress" ? 0 : server.address.port
)

describe.runIf(process.platform === "win32")("an Engine's reads while it serves, on Windows", () => {
  // On the live clock, since it listens on a socket.
  it.live(
    "answers another request while GET /v1/engine's read of the default file stalls",
    () =>
      Effect.gen(function*() {
        const { defaultFile, directory, releaseRuns } = yield* installedDirectory
        // With no limit of its own, so that the request stays held while the other is asked.
        const lastAutoUpdate = BrowserBuilds.lastAutoUpdate(directory, releaseRuns).pipe(
          Effect.provideService(WindowsEntryCalls.Calls, stallingTheReadOf(defaultFile)),
          Effect.provide(NodeServices.layer)
        )
        const held = new AbortController()
        const answered = yield* servedWith(
          lastAutoUpdate,
          Effect.gen(function*() {
            const port = yield* portOf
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
          })
        ).pipe(Effect.ensuring(Effect.sync(() => held.abort())))
        assert.strictEqual(answered.status, 200)
        assert.isBelow(answered.took, 5_000)
        assert.isTrue(answered.stillHeld)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  // On the live clock, since it listens on a socket and its limit is the Engine's own.
  it.live(
    "answers GET /v1/engine while a client waits though its read stalls, and holds no later read behind it",
    () =>
      Effect.gen(function*() {
        const { build, defaultFile, directory, releaseRuns, version } = yield* installedDirectory
        // One set of workers, as the Engine's process has, for its requests and the update's read alike.
        const calls = stallingTheReadOf(defaultFile)
        const onCalls = Effect.provideService(WindowsEntryCalls.Calls, calls)
        // The read `xrio serve` gives its server, for an Engine started on this default file.
        const lastAutoUpdate =
          (yield* ServeCommand.describedAutoUpdate(Option.some(defaultFile), Option.some(releaseRuns)))
            .pipe(onCalls)
        const answered = yield* servedWith(
          lastAutoUpdate,
          Effect.gen(function*() {
            const port = yield* portOf
            /** `GET /v1/engine`'s status, the `lastAutoUpdate` it gave and how long it took, or a failure past 5 seconds. */
            const described = Effect.tryPromise(async () => {
              const begun = Date.now()
              const response = await fetch(`http://127.0.0.1:${port}/v1/engine`, {
                headers: { authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(5_000)
              })
              const { data } = decodeDescription(await response.text())
              return { status: response.status, lastAutoUpdate: data.lastAutoUpdate, took: Date.now() - begun }
            })
            const first = yield* Effect.forkChild(described)
            yield* heldReadOf(defaultFile)
            // The daily update reads the default build through the same workers (`autoUpdate`, `current`), asked
            // while the request's read is held and before its limit gives it up.
            const update = yield* Effect.forkChild(
              BrowserBuilds.current(directory, releaseRuns).pipe(
                onCalls,
                Effect.timeoutOrElse({
                  duration: "5 seconds",
                  orElse: () => Effect.die(new Error("the update waited"))
                })
              )
            )
            const held = yield* Fiber.join(first)
            const updated = yield* Fiber.join(update)
            const next = yield* described
            return { held, updated, next }
          })
        )
        // Answered within the time a client waits, without what its read would have given.
        assert.strictEqual(answered.held.status, 200)
        assert.isBelow(answered.held.took, Duration.toMillis(describeTimeout))
        assert.isUndefined(answered.held.lastAutoUpdate)
        // The update's read, asked while the held one waited, and the next request's go to other workers.
        assert.strictEqual(Option.getOrUndefined(answered.updated)?.executablePath, win32.join(build, executable))
        assert.strictEqual(answered.next.status, 200)
        const given = answered.next.lastAutoUpdate
        assert.strictEqual(given?.version, version)
        assert.strictEqual(given?.build, installed.build)
        assert.strictEqual(
          given === undefined ? undefined : DateTime.formatIso(given.installedAt),
          installed.installedAt
        )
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
      // in again, the build's folder as an entry there and for its own list, and each of its two entries, its record
      // and its executable, in the order the folder lists them. A read made on the thread that serves is missing from
      // these, whichever it is.
      const look = asked.indexOf(defaultFile)
      assert.deepStrictEqual(asked.slice(look, look + 5), [defaultFile, directory, directory, build, build])
      assert.sameMembers(asked.slice(look + 5, look + 7), [
        win32.join(build, ".xrio-installed.json"),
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
