// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, Storage reads an entry's owner and list, and makes a private
// folder, through synchronous calls through `node:ffi`, made on a worker
// (`WindowsEntryCalls.Calls`), so that a file system that stalls at an open
// holds that worker and not the thread whose deadline is waiting. These cases
// give a worker that holds each call, or each make alone, past the wait
// (EveryCallStalls.ts, FolderMakeStalls.ts), as a share that stalls would.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { WindowsEntryCalls } from "@xrio-dev/engine"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Duration, Effect, FileSystem } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import * as EngineCommands from "../src/EngineCommands.ts"
import * as Finder from "../src/Finder.ts"

/** A state directory of the test's own, resolved as Storage resolves one. */
const stateDirectory = Effect.flatMap(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  systemPath
)

/** Runs `effect` with every read of an entry's owner and list held in its worker for 30 seconds. */
const stalled = Effect.provideService(
  WindowsEntryCalls.Calls,
  WindowsEntryCalls.throughWorker(new URL("./EveryCallStalls.ts", import.meta.url))
)

/** Runs `effect` with each read made as the worker makes it, and each make of a folder held in it for 30 seconds. */
const makeStalled = Effect.provideService(
  WindowsEntryCalls.Calls,
  WindowsEntryCalls.throughWorker(new URL("./FolderMakeStalls.ts", import.meta.url))
)

describe.runIf(process.platform === "win32")("the state directory's reads on Windows, held where they stall", () => {
  it.live(
    "bounds xrio status's resolving of the state directory by its wait while a read of it never returns",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const begun = Date.now()
        const looked = yield* stalled(EngineCommands.lookWithin(directory, Duration.seconds(1)))
        assert.deepStrictEqual(looked, { opened: directory, found: { _tag: "Unknown" } })
        assert.isBelow(Date.now() - begun, 5_000)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000
  )

  it.live(
    "bounds a client's open of the state directory by its wait while a read of it never returns",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const begun = Date.now()
        const refused = yield* Effect.flip(
          stalled(Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"], wait: Duration.seconds(1) }))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "could not be opened before the wait ended"
        )
        assert.isBelow(Date.now() - begun, 5_000)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000
  )

  it.live(
    "bounds a client's open of a missing state directory by its wait while the make of its folder never returns",
    () =>
      Effect.gen(function*() {
        const missing = join(yield* stateDirectory, "state")
        const begun = Date.now()
        const refused = yield* Effect.flip(
          makeStalled(Finder.findOrStart(missing, { xrio: ["/nonexistent/xrio"], wait: Duration.seconds(1) }))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "could not be opened before the wait ended"
        )
        assert.isBelow(Date.now() - begun, 5_000)
        // The stand-in made nothing: what was asked of it was held, not made on the thread that waited.
        assert.isFalse(existsSync(missing))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000
  )
})
