// SPDX-License-Identifier: AGPL-3.0-only
// A launch on Windows where LOCALAPPDATA is on a network drive: a file of its
// own, since the driver keeps the functions it opens through node:ffi, here a
// stand-in's, for the rest of this process.
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Cause, Effect, Exit, FileSystem } from "effect"
import { join } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as Launcher from "./Launcher.ts"
import { buildStandInsFirst, standInBrowser } from "./StandInBrowser.ts"

buildStandInsFirst()

/** What `GetDriveTypeW` answers for a root on a network drive. */
const DRIVE_REMOTE = 4

/**
 * `ffi`, `node:ffi` as this Node loads it, but with `kernel32.dll`'s
 * `GetDriveTypeW` answering that every drive is a network drive, as one
 * mapped to a share is, and recording in `asked` each root it is asked about,
 * as the bytes Windows reads, its ending NUL included.
 */
const everyDriveRemote = (asked: Array<Buffer>) => {
  const GetDriveTypeW = (root: Buffer) => {
    asked.push(Buffer.from(root))
    return DRIVE_REMOTE
  }
  return (ffi: object) => ({
    dlopen: (library: string, signatures: object): unknown => {
      const dlopen: unknown = Reflect.get(ffi, "dlopen")
      if (typeof dlopen !== "function") return undefined
      const opened: unknown = Reflect.apply(dlopen, ffi, [library, signatures])
      if (library !== "kernel32.dll" || typeof opened !== "object" || opened === null) return opened
      const functions: unknown = Reflect.get(opened, "functions")
      return { functions: Object.assign({}, functions, { GetDriveTypeW }) }
    },
    toBuffer: Reflect.get(ffi, "toBuffer"),
    getRawPointer: Reflect.get(ffi, "getRawPointer")
  })
}

/** Gives `node:ffi`, as `process.getBuiltinModule` loads it, as `replace` makes it, until the scope closes. */
const withFfiReplaced = Effect.fn("withFfiReplaced")(function*(replace: (ffi: object) => object) {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const own = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")
      const load = process.getBuiltinModule.bind(process)
      const replaced: typeof process.getBuiltinModule = (id: string) => {
        const module: object | undefined = load(id)
        return id === "node:ffi" && module !== undefined ? replace(module) : module
      }
      process.getBuiltinModule = replaced
      return own
    }),
    (own) =>
      Effect.sync(() => {
        if (own === undefined) Reflect.deleteProperty(process, "getBuiltinModule")
        else Object.defineProperty(process, "getBuiltinModule", own)
      })
  )
})

/** A launch of Browser's own, with a stand-in browser, in this process. */
const launchOptions = (executablePath: string): Browser.LaunchOptions => ({
  executablePath,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

layer(NodeServices.layer, { excludeTestServices: true })("a launch's folder on a network drive", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA is on a drive Windows reads as a network drive, asking of its root and looking nothing up",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const local = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.makeDirectory(join(local, "Temp"))
        yield* Launcher.withVariable("LOCALAPPDATA", local)
        const asked: Array<Buffer> = []
        yield* withFfiReplaced(everyDriveRemote(asked))
        const program = yield* standInBrowser()
        // The real file system, but every look at a path is recorded.
        const looked: Array<string> = []
        const recording: FileSystem.FileSystem = {
          ...fileSystem,
          realPath: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.realPath(path)),
          stat: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.stat(path))
        }

        const launched = yield* Effect.scoped(Browser.launch(launchOptions(program))).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.exit
        )
        const failure = Exit.isFailure(launched) ? Cause.pretty(launched.cause) : ""
        assert.include(failure, "LOCALAPPDATA")
        assert.include(failure, "which Windows reads as a network drive")
        assert.deepStrictEqual(
          asked,
          [Buffer.from(`${local.slice(0, 2).toUpperCase()}\\\0`, "utf16le")],
          "asked of the drive's root, as C:\\, ended by a NUL"
        )
        assert.deepStrictEqual(looked, [], "nothing looked up")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(join(local, "Temp")), [], "nothing made there")
      }),
    { timeout: 60_000 }
  )
})
