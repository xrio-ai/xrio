// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Builds the `xrio` package as it is packed: the command, with the Engine,
 * the driver, the content package and every third-party JavaScript package
 * they need bundled into it, so that the package declares no dependencies,
 * and the files they read at run time beside it.
 *
 *   node scripts/build.ts [--release-list LIST]
 *
 * - `dist/main.js`, the command, the content package's two worker scripts,
 *   the Engine's and the driver's, which it starts by path, as entry points
 *   of their own,
 *   with the modules they share beside them: all in one folder, so that
 *   every lookup a module makes from its own file, as `../package.json`,
 *   `../skill/SKILL.md` and `../personas` are, reaches the package's root
 *   from any of them. Not minified, and with no source maps: the names
 *   Effect's spans carry stay as written, and the source is public.
 * - `personas/`, the Persona library, copied from the folder the Engine names
 *   for it (`personaLibraryFolder`), to where the bundled Engine's same lookup
 *   finds it.
 * - `cmaps/`, pdf.js's character maps, with their license.
 * - `THIRD_PARTY_NOTICES.txt`, the license and notice of every npm package
 *   the bundle holds a module of, written from the bundle's own modules, so
 *   that a package bundled with a license off the allowed list fails the
 *   build.
 * - `pinned-build.json`, with `--release-list`, the build of Xrio Browser
 *   this release pins: the list's first build, the one its writer added for
 *   this release (`PinnedBuildWriter.ts`). Without it, the package pins no
 *   build, and neither does the checkout it is built in, from which `xrio`
 *   reads the same file when run from its source.
 *
 * Every output is removed before the build writes it, so that nothing of an
 * earlier build is packed.
 *
 * While `src/WidevineRelease.ts` keeps the Widevine commands out of packages
 * (`widevineShips`), the bundle takes `NoWidevineCommand.ts` in the place of
 * `src/WidevineCommand.ts`, and the build fails where it holds that module.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as WorkspaceFiles from "@xrio-dev/content/Files"
import * as WorkspaceDriverScripts from "@xrio-dev/driver/Scripts"
import { personaLibraryFolder } from "@xrio-dev/engine/Files"
import * as WorkspaceScripts from "@xrio-dev/engine/Scripts"
import { Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { fileURLToPath } from "node:url"
import { type Plugin, rolldown } from "rolldown"
import * as WorkspaceOutputScripts from "../src/OutputScripts.ts"
import { pinFileName } from "../src/PinnedBuild.ts"
import { widevineShips } from "../src/WidevineRelease.ts"
import * as BundledDriverScripts from "./BundledDriverScripts.ts"
import * as BundledFiles from "./BundledFiles.ts"
import * as BundledOutputScripts from "./BundledOutputScripts.ts"
import * as BundledScripts from "./BundledScripts.ts"
import { pinOfListFile, writePin } from "./PinnedBuildWriter.ts"
import { noticesFileName, writeThirdPartyNotices } from "./ThirdPartyNotices.ts"

/** The bundler failed, or its output is not the bundle this build makes. */
class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", { reason: Schema.String }) {}

const failed = (error: unknown) => new BuildFailed({ reason: error instanceof Error ? error.message : String(error) })

const packageFolder = fileURLToPath(new URL("..", import.meta.url))

/** What this build writes in the package's folder, each removed before it writes. */
const outputs = ["dist", "personas", "cmaps", noticesFileName, pinFileName] as const

/**
 * Each module the bundle takes another in the place of, with that other: the
 * workspace modules of where scripts the bundle starts are, the content
 * package's (`Files.ts`, and `BundledFiles.ts` in its place), the
 * Engine's (`Scripts.ts`, and `BundledScripts.ts`), the driver's
 * (`Scripts.ts`, and `BundledDriverScripts.ts`) and the CLI's own
 * (`OutputScripts.ts`, and `BundledOutputScripts.ts`); and, while
 * `widevineShips` is off, the Widevine commands (`WidevineCommand.ts`, and
 * `NoWidevineCommand.ts`).
 */
const bundledInPlace: ReadonlyMap<string, string> = new Map([
  [
    fileURLToPath(import.meta.resolve("@xrio-dev/content/Files")),
    fileURLToPath(new URL("./BundledFiles.ts", import.meta.url))
  ],
  [
    fileURLToPath(import.meta.resolve("@xrio-dev/engine/Scripts")),
    fileURLToPath(new URL("./BundledScripts.ts", import.meta.url))
  ],
  [
    fileURLToPath(import.meta.resolve("@xrio-dev/driver/Scripts")),
    fileURLToPath(new URL("./BundledDriverScripts.ts", import.meta.url))
  ],
  [
    fileURLToPath(new URL("../src/OutputScripts.ts", import.meta.url)),
    fileURLToPath(new URL("./BundledOutputScripts.ts", import.meta.url))
  ],
  ...(widevineShips ? [] : [
    [
      fileURLToPath(new URL("../src/WidevineCommand.ts", import.meta.url)),
      fileURLToPath(new URL("./NoWidevineCommand.ts", import.meta.url))
    ] as const
  ])
])

/**
 * Resolves every import of a module `bundledInPlace` names to the bundle's
 * module in its place. Their imports are written `./Files.ts`,
 * `./Scripts.ts`, `./OutputScripts.ts` and `./WidevineCommand.ts`, which the
 * filter matches before the resolution says which module each is.
 */
const bundledModulesInPlace: Plugin = {
  name: "xrio-bundled-modules",
  resolveId: {
    filter: { id: /(^|\/)(Files|Scripts|OutputScripts|WidevineCommand)\.ts$/ },
    handler: async function(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      const inPlace = resolved === null ? undefined : bundledInPlace.get(resolved.id)
      return inPlace ?? resolved
    }
  }
}

const bundle = Effect.fn("build.bundle")(function*(path: Path.Path) {
  // An entry point is written as `<name>.js`, by the name `BundledFiles.ts`, `BundledScripts.ts`,
  // `BundledDriverScripts.ts` or `BundledOutputScripts.ts` gives its file.
  const entryName = (bundled: URL) => path.basename(fileURLToPath(bundled), ".js")
  const written = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        rolldown({
          cwd: packageFolder,
          input: {
            main: path.join(packageFolder, "src", "main.ts"),
            [entryName(BundledFiles.workerScript)]: fileURLToPath(WorkspaceFiles.workerScript),
            [entryName(BundledFiles.memoryWatchScript)]: fileURLToPath(WorkspaceFiles.memoryWatchScript),
            [entryName(BundledScripts.entryCallsWorkerScript)]: fileURLToPath(WorkspaceScripts.entryCallsWorkerScript),
            [entryName(BundledDriverScripts.directoryCallsWorkerScript)]: fileURLToPath(
              WorkspaceDriverScripts.directoryCallsWorkerScript
            ),
            [entryName(BundledOutputScripts.outputWriterScript)]: fileURLToPath(
              WorkspaceOutputScripts.outputWriterScript
            )
          },
          platform: "node",
          plugins: [bundledModulesInPlace]
        }),
      catch: failed
    }),
    (built) =>
      Effect.tryPromise({
        try: () =>
          built.write({
            dir: path.join(packageFolder, "dist"),
            format: "esm",
            entryFileNames: "[name].js",
            chunkFileNames: "[name]-[hash].js",
            sourcemap: false,
            minify: false
          }),
        catch: failed
      }),
    (built) => Effect.promise(() => built.close())
  )
  // A bundle that still holds a workspace module, or lacks the bundle's in its
  // place, would start its workers from paths the package does not have, or
  // carry the Widevine commands while `widevineShips` is off.
  const modules = written.output.flatMap((file) => file.type === "chunk" ? file.moduleIds : [])
  for (const [workspaceModule, bundledModule] of bundledInPlace) {
    if (modules.includes(workspaceModule)) {
      return yield* new BuildFailed({
        reason: `the bundle holds ${workspaceModule}, which the build replaces with ${bundledModule}`
      })
    }
    if (!modules.includes(bundledModule)) {
      return yield* new BuildFailed({ reason: `the bundle lacks ${bundledModule}` })
    }
  }
  // The download, the copy and the folder they put a module in, should another module than the commands import one.
  for (const name of ["WidevineDownload.ts", "WidevineCopy.ts", "WidevineFolder.ts"]) {
    const widevineModule = fileURLToPath(new URL(`../src/${name}`, import.meta.url))
    if (!widevineShips && modules.includes(widevineModule)) {
      return yield* new BuildFailed({ reason: `the bundle holds ${widevineModule}, while widevineShips is off` })
    }
  }
  return modules
})

const build = Effect.fn("build")(function*(input: { readonly releaseList: Option.Option<string> }) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Read and checked first, so that a list among the outputs is read before they are removed, and a list that
  // cannot be pinned leaves the earlier build as it was.
  const pin = yield* Effect.transposeOption(Option.map(input.releaseList, pinOfListFile))
  for (const output of outputs) {
    yield* fileSystem.remove(path.join(packageFolder, output), { recursive: true, force: true })
  }
  const modules = yield* bundle(path)
  yield* writeThirdPartyNotices({ packageFolder, modules })
  yield* fileSystem.copy(personaLibraryFolder, path.join(packageFolder, "personas"))
  yield* fileSystem.copy(WorkspaceFiles.characterMapFolder, path.join(packageFolder, "cmaps"))
  yield* Console.log(`bundled ${modules.length} modules into ${path.join(packageFolder, "dist")}`)
  if (Option.isSome(pin)) {
    yield* writePin(pin.value, path.join(packageFolder, pinFileName))
    yield* Console.log(`pinned Xrio Browser ${pin.value.version} in ${path.join(packageFolder, pinFileName)}`)
  }
})

const command = Command.make("build", {
  releaseList: Flag.File("release-list", { mustExist: true }).pipe(
    Flag.optional,
    Flag.withDescription("The release list of this release, whose first build the package pins")
  )
}, build)

Command.run(command, { version: "0.0.0" }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
