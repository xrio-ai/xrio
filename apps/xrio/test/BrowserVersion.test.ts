// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool } from "@xrio-ai/engine"
import { systemPath } from "@xrio-ai/engine/test/Paths"
import { Effect, FileSystem, Option, Schema } from "effect"
import { realpathSync } from "node:fs"
import { ErrorBody } from "xrio-contract"
import { EngineConnection } from "../src/EngineConnection.ts"
import { usageError } from "../src/ExitCode.ts"
import { nameTheBrowser } from "../src/Settings.ts"
import { archiveOf, browserScript, platform, releases, sha256 } from "./ServedBuilds.ts"
import { xrio } from "./Xrio.ts"

/** The version of Xrio Browser the Engine's own Persona library is for, which the tests' builds are made around. */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)

/** A newer build of the library's major version, as `xrio browser update` installs past the pinned one. */
const later = `${major}.${minor}.${build}.${patch + 1}`

/** The identifiers of the builds: the pinned rebuild of `library`, the build it replaces, and `later`'s. */
const pinnedBuild = "1".repeat(16)
const replacedBuild = "2".repeat(16)
const laterBuild = "3".repeat(16)

/** The release a build's archive is in, as Xrio's own list names its downloads: a tag with a rebuild's number. */
const releaseFile = (release: string, version: string) =>
  `releases/download/${release}/xrio-browser-${version}-${platform}.tar.gz`

/** A connection that fails the test if asked, so that each run shows it looks for no Engine. */
const connection = EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") })

/** The envelope `xrio browser version --json` writes. */
const BuildJson = Schema.NullOr(Schema.Struct({
  version: Schema.String,
  build: Schema.NullOr(Schema.String),
  release: Schema.NullOr(Schema.String)
}))
const readReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  data: Schema.Struct({
    path: Schema.String,
    installed: Schema.Boolean,
    version: Schema.NullOr(Schema.String),
    build: Schema.NullOr(Schema.String),
    release: Schema.NullOr(Schema.String),
    pinned: BuildJson,
    isPinned: Schema.Boolean,
    newerThanPinned: Schema.Boolean,
    newer: BuildJson,
    next: Schema.NullOr(Schema.String)
  }),
  meta: Schema.Struct({ requestId: Schema.String })
})))
const readError = Schema.decodeUnknownSync(Schema.fromJsonString(ErrorBody))

/** This release's pin of `version`, the build `pinned` whose archive is `archive`, in a file of the test's own. */
const pinOf = (version: string, pinned: string, archive: Buffer) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const file = `${yield* fileSystem.makeTempDirectoryScoped()}/pinned-build.json`
    yield* fileSystem.writeFileString(
      file,
      JSON.stringify({ version, downloads: { [platform]: { build: pinned, sha256: sha256(archive) } } })
    )
    return file
  })

/**
 * A browser directory and a state directory of the test's own, and the
 * commands run on them: `xrio browser version`, `install` and `update`, each
 * with the release list `list` where given, which the state directory keeps
 * by its address, the pin `pinFile` gives where one does, and no browser
 * named unless `extra` names one, the location database a file of the
 * user's own, so that only the browser is installed.
 */
const setUp = (list?: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const scratch = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
    const directory = `${scratch}/browsers`
    const env = {
      XRIO_BROWSER_PATH: undefined,
      XRIO_STATE_DIRECTORY: `${scratch}/state`,
      XRIO_LOCATION_DATABASE: "/nonexistent/xrio/own.mmdb",
      ...(list === undefined ? {} : { XRIO_RELEASE_LIST: list })
    }
    const run = (args: ReadonlyArray<string>, pinFile?: string) =>
      xrio([...args, "--browser-directory", directory], {
        connection,
        env,
        ...(pinFile === undefined ? {} : { pinFile })
      })
    return {
      scratch,
      directory,
      version: (pinFile?: string, ...extra: ReadonlyArray<string>) => run(["browser", "version", ...extra], pinFile),
      install: (pinFile: string) => run(["browser", "install"], pinFile),
      update: () => run(["browser", "update"])
    }
  })

describe.skipIf(process.platform === "win32")("xrio browser version", () => {
  it.effect("names the pinned build installed, its release, and the newer security build the list read last names", () =>
    Effect.gen(function*() {
      const archive = yield* archiveOf(library)
      const { list } = yield* releases([
        {
          version: later,
          archive: yield* archiveOf(later),
          build: laterBuild,
          file: releaseFile(`browser-${later}`, later)
        },
        { version: library, archive, build: pinnedBuild, file: releaseFile(`browser-${library}-2`, library) }
      ])
      const pin = yield* pinOf(library, pinnedBuild, archive)
      const { directory, install, update, version } = yield* setUp(list)
      const installed = yield* install(pin)
      assert.strictEqual(installed.code, 0, installed.stderr)
      const pinnedAt = `${realpathSync(directory)}/${library}/chrome`

      const ran = yield* version(pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stderr, "")
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library}, from browser-${library}-2 (build ${pinnedBuild}), at ${pinnedAt}\n`
          + "It is the build this release of xrio pins\n"
          + `The release list read last names a newer security build, Xrio Browser ${later}, from browser-${later} `
          + `(build ${laterBuild}): xrio browser update installs it\n`
      )
      const json = yield* version(pin, "--json")
      assert.strictEqual(json.code, 0, json.stderr)
      const report = readReport(json.stdout.trim())
      assert.deepStrictEqual(report.data, {
        path: pinnedAt,
        installed: true,
        version: library,
        build: pinnedBuild,
        release: `browser-${library}-2`,
        pinned: { version: library, build: pinnedBuild, release: `browser-${library}-2` },
        isPinned: true,
        newerThanPinned: false,
        newer: { version: later, build: laterBuild, release: `browser-${later}` },
        next: "xrio browser update"
      })

      // The newer build `xrio browser update` installs: not the pinned one, and nothing to do.
      const updated = yield* update()
      assert.strictEqual(updated.code, 0, updated.stderr)
      const newer = yield* version(pin)
      assert.strictEqual(newer.code, 0, newer.stderr)
      assert.strictEqual(
        newer.stdout,
        `Xrio Browser ${later}, from browser-${later} (build ${laterBuild}), at ${realpathSync(directory)}/${later}/`
          + "chrome\n"
          + `It is newer than the build this release of xrio pins, Xrio Browser ${library}, from browser-${library}-2 `
          + `(build ${pinnedBuild})\n`
      )
      const newerJson = readReport((yield* version(pin, "--json")).stdout.trim()).data
      assert.isFalse(newerJson.isPinned)
      assert.isTrue(newerJson.newerThanPinned)
      assert.isNull(newerJson.newer)
      assert.isNull(newerJson.next)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("tells an older rebuild of the pinned version from the pinned one, and names xrio browser install", () =>
    Effect.gen(function*() {
      const archive = yield* archiveOf(library)
      const rebuilt = yield* archiveOf(library, { script: `${browserScript(library)}// rebuilt\n` })
      // The rebuild listed first, as the list's writer puts it before the build it replaces.
      const { list } = yield* releases([
        { version: library, archive: rebuilt, build: pinnedBuild, file: releaseFile(`browser-${library}-2`, library) },
        { version: library, archive, build: replacedBuild, file: releaseFile(`browser-${library}-1`, library) }
      ])
      const { directory, install, version } = yield* setUp(list)
      // Installed as the release before pinned it; this release pins the rebuild.
      const installed = yield* install(yield* pinOf(library, replacedBuild, archive))
      assert.strictEqual(installed.code, 0, installed.stderr)
      const pin = yield* pinOf(library, pinnedBuild, rebuilt)
      const ran = yield* version(pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library}, from browser-${library}-1 (build ${replacedBuild}), at ${realpathSync(directory)}/`
          + `${library}/chrome\n`
          + `It is not the build this release of xrio pins, Xrio Browser ${library}, from browser-${library}-2 `
          + `(build ${pinnedBuild}): xrio browser install installs it\n`
      )
      const report = readReport((yield* version(pin, "--json")).stdout.trim()).data
      assert.isFalse(report.isPinned)
      assert.isFalse(report.newerThanPinned)
      assert.isNull(report.newer)
      assert.strictEqual(report.next, "xrio browser install")

      // Once installed, the rebuild is the pinned build.
      const again = yield* install(pin)
      assert.strictEqual(again.code, 0, again.stderr)
      const pinned = yield* version(pin)
      assert.match(pinned.stdout, /\nIt is the build this release of xrio pins\n$/u, pinned.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a browser a setting names from its build's file, and says it is not a build xrio installed", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* archiveOf(library)
      const pin = yield* pinOf(library, pinnedBuild, archive)
      const { scratch, version } = yield* setUp()
      // An unpacked build, with the file its archive carries beside its executable.
      yield* fileSystem.makeDirectory(`${scratch}/unpacked`)
      yield* fileSystem.writeFileString(`${scratch}/unpacked/chrome`, browserScript(library), { mode: 0o755 })
      yield* fileSystem.writeFileString(
        `${scratch}/unpacked/xrio-build.json`,
        JSON.stringify({ version: library, build: pinnedBuild, variant: "release", personaSchema: 1 })
      )
      const ran = yield* version(pin, "--browser", `${scratch}/unpacked/chrome`)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library} (build ${pinnedBuild}), at ${scratch}/unpacked/chrome, which --browser names: not a `
          + "build xrio installed\nIt is the build this release of xrio pins\n"
      )
      const report = readReport(
        (yield* version(pin, "--browser", `${scratch}/unpacked/chrome`, "--json")).stdout.trim()
      )
      assert.isFalse(report.data.installed)
      assert.isTrue(report.data.isPinned)
      // A setting wins over any build installed, so no command is named.
      assert.isNull(report.data.next)

      // A browser with no such file, as Chrome: nothing of it is read, and nothing is started.
      yield* fileSystem.writeFileString(`${scratch}/chrome`, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const other = yield* version(pin, "--browser", `${scratch}/chrome`)
      assert.strictEqual(other.code, 0, other.stderr)
      assert.strictEqual(
        other.stdout,
        `The browser at ${scratch}/chrome, which --browser names, is not a build xrio installed, and has no file that `
          + "names its build; xrio status names the version of the browser a running Engine runs\n"
      )
      const otherJson = readReport((yield* version(pin, "--browser", `${scratch}/chrome`, "--json")).stdout.trim())
      assert.isNull(otherJson.data.version)
      assert.isFalse(otherJson.data.isPinned)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("ends with code 2, naming how to install one, where no browser is installed or named", () =>
    Effect.gen(function*() {
      const { version } = yield* setUp()
      const none = yield* version()
      assert.strictEqual(none.code, usageError, none.stderr)
      assert.strictEqual(none.stdout, "")
      assert.strictEqual(none.stderr, `xrio: invalid_request: ${nameTheBrowser}\n`)
      const json = yield* version(undefined, "--json")
      assert.strictEqual(json.code, usageError, json.stderr)
      assert.strictEqual(readError(json.stdout.trim()).error.message, nameTheBrowser)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
