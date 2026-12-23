// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { Machine, machineWarningFor } from "../src/Machine.ts"
import type { Host } from "../src/PersonaSelection.ts"
import { executableOfBuildCarrying, forVersion, windowsBeyondEveryMachine } from "./BuildFolder.ts"

/** `effect` with Personas drawn for `machine` (`Machine`). */
const on = (machine: Host) => Effect.provideService(Machine, machine)

describe("machineWarningFor", () => {
  // Too small for every Windows device of the library, which asks 8 threads at least, but not for a Linux one.
  const tooSmallForWindows = { threads: 4, architecture: "x86", memory: 16 } as const

  it.effect("says that Sessions present Linux on a Linux machine too small for every Windows device of the build's library", () =>
    Effect.gen(function*() {
      const executablePath = yield* executableOfBuildCarrying()
      assert.strictEqual(
        yield* machineWarningFor(executablePath, "linux").pipe(on(tooSmallForWindows)),
        "Sessions present Linux rather than Windows, the default: no Windows device in the Persona library fits this " +
          "machine's 4 CPU threads, and Windows needs at least 8 CPU threads and more than 6 GiB of memory."
      )
      assert.match(
        (yield* machineWarningFor(executablePath, "linux").pipe(
          on({ ...tooSmallForWindows, threads: 2 })
        )) ??
          "",
        /^No Session can start: /
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads the build's own library, of any version, not this release's", () =>
    Effect.gen(function*() {
      // A build whose Windows devices no machine can back: a machine the release's own library fits is told so.
      const executablePath = yield* executableOfBuildCarrying((entry) =>
        windowsBeyondEveryMachine(forVersion("1.2.3.4")(entry))
      )
      assert.match(
        (yield* machineWarningFor(executablePath, "linux").pipe(
          on({ threads: 64, architecture: "x86", memory: 32 })
        )) ?? "",
        /^Sessions present Linux rather than Windows, the default: no Windows device in the Persona library fits this machine's 64 CPU threads, and Windows needs at least 4096 CPU threads /
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("says nothing where the default fits, off Linux, or for a browser with no library beside it", () =>
    Effect.gen(function*() {
      const executablePath = yield* executableOfBuildCarrying()
      assert.isUndefined(
        yield* machineWarningFor(executablePath, "linux").pipe(
          on({ threads: 8, architecture: "x86", memory: 8 })
        )
      )
      for (const platform of ["darwin", "win32"] as const) {
        assert.isUndefined(yield* machineWarningFor(executablePath, platform).pipe(on(tooSmallForWindows)))
      }
      const chrome = (yield* Path.Path).join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "chrome")
      assert.isUndefined(yield* machineWarningFor(chrome, "linux").pipe(on(tooSmallForWindows)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
