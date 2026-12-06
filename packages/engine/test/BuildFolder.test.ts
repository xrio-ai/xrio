// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { libraryBesideWrapper } from "./BuildFolder.ts"

layer(NodeServices.layer)("libraryBesideWrapper", (it) => {
  // A build run from its output folder, as a local build is, has no library
  // beside it, so the link it is given leads nowhere. The tests of a wrapper
  // link it once when they make the wrapper's folder and again when they
  // write the wrapper into it. A link to a file asks for a privilege on
  // Windows, where no test runs a browser through a wrapper.
  it.effect.skipIf(process.platform === "win32")(
    "links a build without a library once, however often it is asked for one folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const build = yield* fileSystem.makeTempDirectoryScoped()
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const executablePath = path.join(build, "chrome")
        yield* libraryBesideWrapper(executablePath, folder)
        yield* libraryBesideWrapper(executablePath, folder)
        assert.strictEqual(yield* fileSystem.readLink(path.join(folder, "personas")), path.join(build, "personas"))
      }).pipe(Effect.scoped)
  )

  it.effect("links nothing into a folder that holds a library of its own", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const build = yield* fileSystem.makeTempDirectoryScoped()
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      yield* fileSystem.makeDirectory(path.join(folder, "personas"))
      yield* libraryBesideWrapper(path.join(build, "chrome"), folder)
      assert.strictEqual((yield* fileSystem.stat(path.join(folder, "personas"))).type, "Directory")
    }).pipe(Effect.scoped))
})
