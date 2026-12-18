// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, beforeAll, beforeEach, describe, it } from "@effect/vitest"
import {
  AccessList,
  Engine,
  ReleaseCheck,
  ReleaseList,
  SessionPool,
  Storage,
  Telemetry,
  VerifiedLists
} from "@xrio-ai/engine"
import { type EntryJson, unknownKey, unreadableOwnLibrary } from "@xrio-ai/engine/test/BuildFolder"
import { isolated, makeCollector } from "@xrio-ai/engine/test/Collector"
import { buildEpoch, maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { makeTestKey, signedList, trusting } from "@xrio-ai/engine/test/ReleaseSigning"
import { echoing, makeStandInBrowser } from "@xrio-ai/engine/test/StandInBrowser"
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  PlatformError,
  References,
  Schedule,
  Schema
} from "effect"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { gzipSync } from "node:zlib"
import { withAutoUpdate } from "../src/AutoUpdate.ts"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { printableLine } from "../src/Output.ts"
import { connection } from "../src/RunningEngine.ts"
import type { Read, Reads, SettingNames, Source } from "../src/Settings.ts"
import {
  archiveOf as archiveForLinuxOrMac,
  browserScript,
  listedBuild,
  platform,
  releases as releasesOf,
  windowsArchiveOf
} from "./ServedBuilds.ts"
import { defaultDatabaseIn, xrio } from "./Xrio.ts"

/** A span as OTLP/HTTP exports it, with what these tests read of it. */
const ExportedSpan = Schema.Struct({
  name: Schema.String,
  status: Schema.optional(
    Schema.Struct({ code: Schema.optional(Schema.Number), message: Schema.optional(Schema.String) })
  ),
  events: Schema.optional(Schema.Array(Schema.Struct({
    name: Schema.String,
    attributes: Schema.optional(Schema.Array(Schema.Struct({
      key: Schema.String,
      value: Schema.Struct({ stringValue: Schema.optional(Schema.String) })
    })))
  })))
})

const decodeTraces = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  resourceSpans: Schema.Array(Schema.Struct({
    scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(ExportedSpan) }))
  }))
})))

/** Every span a collector received, from each export of traces. */
const exportedSpans = (received: ReadonlyArray<{ readonly path: string; readonly body: string }>) =>
  received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) =>
    decodeTraces(sent.body).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  )

/**
 * The version of Xrio Browser the Persona library is for, which this release
 * is made for; it runs any build of that major version whose library it can
 * use. The tests' builds are made around it, so that they hold whatever
 * version the library moves to.
 */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)

/** A build older than the library's version, of its major version. */
const older = `${major}.${minor}.${build - 1}.${patch}`

/** A newer build than the library's version, of its major version. */
const later = `${major}.${minor}.${build}.${patch + 1}`

/** The builds this release runs here. */
const releaseRuns = await Effect.runPromise(
  SessionPool.runnableBuilds().pipe(Effect.provide(NodeServices.layer))
)

/** Whether this is Windows, whose builds hold `chrome.exe`, a program, where Linux's hold `chrome`, a script. */
const onWindows = process.platform === "win32"

/** The executable at the top of a build's archive, as this system's builds name it, and a list gives it. */
const executable = onWindows ? "chrome.exe" : "chrome"

/** What a test's archive differs by: a rebuild of its version, or, on Linux and macOS, the Persona library it carries. */
type Variant = { readonly rebuilt?: true; readonly library?: (entry: EntryJson) => EntryJson }

/**
 * The Windows builds' archives the tests serve, by version, made once before
 * them (`beforeAll` below), and the library's rebuilt, made once by the first
 * case that serves it (`archiveOf`), so that its making and its check fail
 * that case alone: each stand-in is a Node program, about 100 MB, which takes
 * seconds to make and pack.
 */
const windowsBuilds = new Map<string, Buffer>()

/** The key of a Windows build's archive in `windowsBuilds`. */
const windowsKey = (version: string, variant: Variant) => variant.rebuilt === true ? `${version} rebuilt` : version

/**
 * A build's archive of `version` for this system: on Linux and macOS as
 * `ServedBuilds.archiveOf` makes it, a rebuild's stand-in with a line of its
 * own; on Windows a stand-in Windows build (`ServedBuilds.windowsArchiveOf`),
 * made before the tests, or, for a rebuild, by the first case that serves it,
 * holding other resources than its build, as a rebuild's bytes differ. It
 * carries no Persona library, as Sessions present none there, though a
 * Windows release's archive carries one.
 */
const archiveOf = Effect.fn("AutoUpdate.test.archiveOf")(function*(version: string, variant: Variant = {}) {
  if (onWindows) {
    const key = windowsKey(version, variant)
    const made = windowsBuilds.get(key)
    if (made !== undefined || variant.rebuilt !== true) {
      return made ?? assert.fail(`no Windows build of ${version} was made`)
    }
    const rebuilt = yield* Effect.scoped(windowsArchiveOf(version, "answers", undefined, "y".repeat(4_096)))
    assert.isFalse(windowsBuilds.get(version)?.equals(rebuilt) ?? true, "the rebuild's archive is the build's")
    windowsBuilds.set(key, rebuilt)
    return rebuilt
  }
  return yield* archiveForLinuxOrMac(version, {
    ...(variant.rebuilt === true ? { script: `${browserScript(version)}// rebuilt\n` } : {}),
    ...(variant.library === undefined ? {} : { library: variant.library })
  })
})

/**
 * The time a case that installs a build has: 60 s, or 180 s on Windows, where
 * each install unpacks a build of about 100 MB: about 5 times the slowest
 * green time measured for such a case on a hosted runner, 31.0 s, as a slow
 * runner takes up to twice a quick one's time for the whole job.
 */
const caseLimit = onWindows ? 180_000 : 60_000

/**
 * The time a case has that serves the library's rebuilt, which on Windows the
 * first such case makes (`archiveOf`): `caseLimit`, and 60 s more there. No
 * archive's making was timed alone: the four made before the tests took at
 * most 42 s together at their slowest green time on a hosted runner, 10.5 s
 * an archive on average, of which 60 s is about 5 times, an estimate.
 */
const rebuildCaseLimit = caseLimit + (onWindows ? 60_000 : 0)

/** The list's builds served on 127.0.0.1, as `ServedBuilds.releases` serves them, each with this system's executable. */
const releases = Effect.fn("AutoUpdate.test.releases")(
  function*(builds: Parameters<typeof releasesOf>[0], signed?: Parameters<typeof releasesOf>[1]) {
    return yield* releasesOf(builds.map((each) => ({ executable, ...each })), signed)
  }
)

/** The file in a browser directory that names the build this release runs by default. */
const defaultName = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")

const urlOf = (url: string) => Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(url)

/** A setting as `readSettings` reads it, of `value`, from `source`: its default, unless given. */
const readOf = <A>(
  names: Omit<SettingNames, "secret" | "kind">,
  value: A,
  source: Source = { _tag: "Default" }
): Read<A> => ({
  names: { ...names, secret: false, kind: "program" },
  value,
  source
})

/**
 * The settings `withAutoUpdate` reads, as `readSettings` gives them:
 * autoUpdate as `on`; the browser named by `--browser` where `named`, or
 * else the default build of `directory`, found by this release's default
 * file there; and the location database at its default place `database`
 * where given, which an install fetches, or else a file of the user's own,
 * named by `--location-database`, which it leaves alone.
 */
const readsOf = (
  on: boolean,
  directory: string,
  named = false,
  database?: string
): Pick<Reads, "autoUpdate" | "browser" | "locationDatabase"> => {
  const names: Omit<SettingNames, "secret" | "kind"> = {
    key: ["browser"],
    flag: "browser",
    variable: "XRIO_BROWSER_PATH"
  }
  const databaseNames: Omit<SettingNames, "secret" | "kind"> = {
    key: ["locationDatabase"],
    flag: "location-database",
    variable: "XRIO_LOCATION_DATABASE"
  }
  return {
    autoUpdate: readOf({ key: ["autoUpdate"], flag: "auto-update", variable: "XRIO_AUTO_UPDATE" }, on),
    locationDatabase: database === undefined
      ? readOf(databaseNames, "/nonexistent/xrio.mmdb", { _tag: "Flag" })
      : readOf(databaseNames, database),
    browser: named
      ? readOf(names, Option.some("/opt/xrio/chrome"), { _tag: "Flag" })
      : {
        ...readOf(names, Option.some(`${directory}/${library}/${executable}`)),
        defaultFile: `${directory}/${defaultName}`
      }
  }
}

/** An Engine's options, with its release check on, reading `list`. */
const optionsOf = (list: string, executablePath = "/opt/xrio/chrome"): Engine.EngineOptions => ({
  browser: { executablePath, screen: { width: 1920, height: 1080 }, environment: {} },
  locationDatabase: "/nonexistent/xrio.mmdb",
  stateDirectory: "/nonexistent/xrio-state",
  allow: [],
  releaseCheck: { list: urlOf(list) }
})

/** The warnings logged while a test runs, by their messages, with their annotations. */
const warnings = () => {
  const logged: Array<string> = []
  const annotations: Array<Readonly<Record<string, unknown>>> = []
  const logger = Logger.make((options) => {
    if (options.logLevel !== "Warn") return
    logged.push(String(options.message))
    annotations.push({ ...options.fiber.getRef(References.CurrentLogAnnotations) })
  })
  return { logged, annotations, layer: Logger.layer([logger]) }
}

/**
 * The list at `url`, read and verified as the release check reads it, and
 * what it hands `autoUpdate` of `version` under the day's claim `claim`.
 */
const updateOf = (url: string, version: string, replaces = older, claim = 1) =>
  Effect.map(
    ReleaseList.read(urlOf(url)).pipe(trusting()),
    ({ list }): ReleaseCheck.Update => ({
      version,
      // As the check hands it: the identifier of the record of `version` the update takes.
      build: ReleaseList.foundIn(list, new URL(url), platform, releaseRuns.personaSchema).builds.get(version)?.chosen,
      replaces,
      replacesBuild: undefined,
      list,
      listUrl: new URL(url),
      platform,
      claim,
      listKey: VerifiedLists.keyOf(urlOf(url))
    })
  )

/**
 * The name of the attempt file of the build `identifier` of `version`, by default
 * the one `ServedBuilds` lists, under `claim` of the list at `url`, as an
 * install makes it.
 */
const attemptOf = (url: string, claim: number, version: string, identifier = listedBuild) =>
  `.auto-update-attempt-${
    createHash("sha256").update(VerifiedLists.keyOf(urlOf(url))).digest("hex")
  }-${claim}-${version}-${identifier}`

/** The attempt files in `state`, the state directory, sorted. */
const attemptsIn = (state: string) =>
  Effect.map(
    Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readDirectory(state)),
    (names) => names.filter((name) => name.startsWith(".auto-update-attempt-")).toSorted()
  )

/** The build autoUpdate made the default in `directory`, while it is, as its default file says. */
const lastInstall = (directory: string) => BrowserBuilds.lastAutoUpdate(directory, releaseRuns)

/** A call of the file system's `method` refused, as a full disk or a scanner holding a file refuses one. */
const refused = (method: string) =>
  Effect.fail(
    PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method, description: "refused" })
  )

/**
 * A file system whose `fails` calls fail (`refused`), each asked as the call
 * runs, not as it is made, so that a call the install runs again, as its
 * rename while Windows refuses it as held, is asked at each try.
 */
const failingWhere = (
  fileSystem: FileSystem.FileSystem,
  fails: { readonly writeFileString?: (path: string) => boolean; readonly rename?: (to: string) => boolean }
): FileSystem.FileSystem => {
  return {
    ...fileSystem,
    writeFileString: (path, data, options) =>
      Effect.suspend(() =>
        fails.writeFileString?.(path) === true
          ? refused("writeFileString")
          : fileSystem.writeFileString(path, data, options)
      ),
    rename: (from, to) =>
      Effect.suspend(() => fails.rename?.(to) === true ? refused("rename") : fileSystem.rename(from, to))
  }
}

/** `options`' `autoUpdate`, which the test fails without. */
const autoUpdateOf = (options: Engine.EngineOptions) =>
  options.releaseCheck?.autoUpdate ?? assert.fail("no autoUpdate was given to the release check")

/**
 * A state directory of the test's own, private, as the Engine's Storage opens
 * one: of mode `0700`, or on Windows private by its access list from the call
 * that makes it, as Storage makes one there (`AccessList.makePrivateFolder`).
 */
const stateFolder = Effect.fn("AutoUpdate.test.stateFolder")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = join(yield* fileSystem.makeTempDirectoryScoped(), "state")
  if (onWindows) assert.isTrue(yield* AccessList.makePrivateFolder(folder))
  else yield* fileSystem.makeDirectory(folder, { mode: 0o700 })
  return folder
})

/** `options`' `autoUpdate` given `stateDirectory`, as the release check gives it the Engine's. */
const autoUpdateIn = (options: Engine.EngineOptions, stateDirectory: string) => (update: ReleaseCheck.Update) =>
  autoUpdateOf(options)(update).pipe(Effect.provideService(Storage.StateDirectory, { path: stateDirectory }))

/** The build identifier the list at `list` gives `version`'s download for this platform. */
const buildOf = (list: string, version: string) =>
  Effect.map(ReleaseList.read(urlOf(list)).pipe(trusting()), ({ list: read }) => {
    const usable = ReleaseList.downloadOf(read, new URL(list), version, platform, releaseRuns.personaSchema)
    return usable._tag === "Success" ? usable.success.download.build : assert.fail(usable.failure)
  })

/**
 * The bytes of every file of a build's folder, by its path there, its
 * Persona library's among them, to tell whether anything in it changed.
 */
const filesOf = (folder: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const names = (yield* fileSystem.readDirectory(folder, { recursive: true })).toSorted()
    return names.filter((name) => statSync(`${folder}/${name}`).isFile()).map((name) => [
      name,
      readFileSync(`${folder}/${name}`).toString("base64")
    ])
  })

/** A browser directory named `name`, whose default is `version`, installed from a list on 127.0.0.1, with its folder. */
const withDefault = (version: string, name: string = "browsers") =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = `${yield* fileSystem.makeTempDirectoryScoped()}/${name}`
    const served = yield* releases([{ version, archive: yield* archiveOf(version) }])
    const listUrl = new URL(served.list)
    const { list } = yield* ReleaseList.read(urlOf(served.list)).pipe(trusting())
    const usable = ReleaseList.downloadOf(list, listUrl, version, platform, releaseRuns.personaSchema)
    if (usable._tag !== "Success") return assert.fail(usable.failure)
    const done = yield* BrowserBuilds.install(directory, version, usable.success, listUrl, releaseRuns, {
      keeps: () => false
    })
    return { directory, folder: `${directory}/${version}`, executablePath: done.executablePath }
  })

/**
 * A runner of `xrio` in this process against the browser directory
 * `directory`, whose default is a stand-in browser, and the list at `list`,
 * served on 127.0.0.1: with the release check and `autoUpdate` on, a state
 * directory, `state`, which is given, a location database and a home folder
 * of the test's own, so that no developer's file is read, and the running
 * Engine reached as `xrio` reaches it. The runner takes the command line
 * and, if given, what standard error says once the run is to be interrupted.
 */
const serving = (directory: string, list: string, state?: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const env = {
      XRIO_BROWSER_PATH: undefined,
      XRIO_STATE_DIRECTORY: state ?? `${folder}/state`,
      XRIO_BROWSER_DIRECTORY: directory,
      XRIO_LOCATION_DATABASE: yield* temporaryFile(maxMindDb([])),
      XRIO_RELEASE_CHECK: "true",
      XRIO_RELEASE_LIST: list,
      XRIO_AUTO_UPDATE: "true"
    }
    const place = { workingDirectory: folder, platform: process.platform, home: folder }
    // The connection a command reaches the running Engine by, as `xrio` makes it, which a test gives itself.
    return (args: ReadonlyArray<string>, until?: string) =>
      xrio(args, { env, place, connection, ...(until === undefined ? {} : { interruptedAtStderr: until }) })
  })

/** A location database built at `epoch`, and the file a list serves of it, compressed with gzip. */
const databaseOf = (epoch = buildEpoch) => {
  const bytes = Buffer.from(maxMindDb([], { buildEpoch: epoch }))
  return { bytes, packed: gzipSync(bytes) }
}

/** A database's build time, in whole seconds since 1970 UTC, as the day a line names it by. */
const dayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10)

/** What autoUpdate says where a close stops it once the library's build is the default, before its database. */
const stoppedLine = `autoUpdate was stopped once Xrio Browser ${library} was the default, before its location `
  + "database's step ended: xrio browser update fetches the database where the one there is not as new"

/**
 * The location database's default place in a folder of the test's own, with
 * no file there yet: on Windows a folder made private from the call that
 * makes it, as `xrio` makes its own folders there, since the database's step
 * refuses a folder that was already there and is not private.
 */
const databaseFolder = Effect.fn("AutoUpdate.test.databaseFolder")(function*() {
  const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  if (!onWindows) return `${folder}/dbip-city-lite.mmdb`
  const own = join(folder, "database")
  assert.isTrue(yield* AccessList.makePrivateFolder(own))
  return join(own, "dbip-city-lite.mmdb")
})

/** Waits, on the live clock, until `holds` gives true, looking every 50 ms for 30 s, naming `what` it waited for. */
const until = <E, R>(holds: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.flatMap(holds, (held) => held ? Effect.void : Effect.fail(`${what} has not happened`)).pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 }),
    Effect.catch((error) => Effect.sync(() => assert.fail(String(error))))
  )

describe("autoUpdate", () => {
  // Each case that installs a build runs on the live clock. On Windows, an install waits out a rename the system
  // refuses while another program holds a file in the build's folder (`BrowserBuilds.renameWhenFree`), as a scanner
  // can just after the build has run, and its pauses would never end on the test clock `it.effect` gives.
  // Windows' builds, made once: the library's, the older and the later build's. The library's rebuilt is made by the
  // first case that serves it (`archiveOf`).
  beforeAll(async () => {
    if (!onWindows) return
    for (const version of [library, older, later]) {
      windowsBuilds.set(
        version,
        await Effect.runPromise(windowsArchiveOf(version).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
      )
    }
  }, 600_000)

  beforeEach(({ onTestFinished }) => {
    // A shared root can make launch cleanup wait for another test's launcher.
    // Keep the root short enough for browser sockets. Windows has no /tmp, and reads its temporary folder from
    // TEMP and TMP; there LOCALAPPDATA is the root too, whose Temp folder is the temporary folder, as a launch makes
    // its directory, and sweeps abandoned ones, in LOCALAPPDATA's Temp folder, never then in the user's own.
    const names = onWindows ? ["TMPDIR", "TEMP", "TMP", "LOCALAPPDATA"] : ["TMPDIR"]
    const previous = names.map((name) => process.env[name])
    const temporaryRoot = mkdtempDisposableSync(onWindows ? join(tmpdir(), "xrio-") : "/tmp/xrio-")
    // Vitest discards a setup hook's return value when the hook times out.
    onTestFinished(() => {
      names.forEach((name, index) => {
        const value = previous[index]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      })
      temporaryRoot.remove()
    })
    const temporary = onWindows ? join(temporaryRoot.path, "Temp") : temporaryRoot.path
    if (onWindows) mkdirSync(temporary)
    for (const name of names) process.env[name] = name === "LOCALAPPDATA" ? temporaryRoot.path : temporary
  })

  // On the live clock, so that the time the default file says is compared with when the archive was asked for.
  it.live("installs the build it is handed beside the one xrio ran, makes it the default, and logs it", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory, folder } = yield* withDefault(older)
      const before = yield* filesOf(folder)
      // The time the archive is asked for: the switch, and the time it says, come after it.
      let archiveAsked = DateTime.makeUnsafe(0)
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        asked: () => {
          archiveAsked = DateTime.nowUnsafe()
        }
      }])
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
      const state = yield* stateFolder()
      // The attempt of this build under an earlier claim, as an Engine killed while it installed leaves: the next
      // claim installs all the same, and its begin removes that file.
      yield* (yield* FileSystem.FileSystem).writeFileString(`${state}/${attemptOf(list, 0, library)}`, "")
      assert.strictEqual(yield* autoUpdateIn(options, state)(yield* updateOf(list, library)), library)
      assert.deepStrictEqual(yield* attemptsIn(state), [attemptOf(list, 1, library)])
      // Said by the default file, by its version, its build's identifier and when it was made the default.
      const made = Option.getOrUndefined(yield* lastInstall(directory))
      assert.strictEqual(made?.version, library)
      assert.strictEqual(made?.build, yield* buildOf(list, library))
      assert.isTrue(made !== undefined && DateTime.isGreaterThanOrEqualTo(made.installedAt, archiveAsked))
      const now = yield* BrowserBuilds.current(directory, releaseRuns)
      assert.strictEqual(Option.getOrUndefined(now)?.version, library)
      const executablePath = Option.getOrUndefined(now)?.executablePath ?? ""
      assert.deepStrictEqual(logged, [
        `autoUpdate installed Xrio Browser ${library}, which replaces ${older}, at ${
          printableLine(executablePath)
        }: xrio runs it `
        + "from the next Engine that starts"
      ])
      assert.deepStrictEqual(annotations[0], { version: library, replacedVersion: older })
      assert.include(asked, `/${library}.tar.gz`)
      // The build xrio ran, which an Engine may still run, is as it was.
      assert.deepStrictEqual(yield* filesOf(folder), before)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  // Windows alone reads a rename refused so as held by another program, which it waits out. On the live clock, as each
  // case that installs runs: on the test clock `it.effect` gives, the wait's first pause never ends.
  it.live.skipIf(!onWindows)(
    "waits out the first rename of the build's folder refused, as Windows refuses one another program holds, and installs it",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const state = yield* stateFolder()
        let renames = 0
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            failingWhere(yield* FileSystem.FileSystem, {
              // The rename of the install's folder into place, refused the first time, as a scanner's hold refuses it.
              rename: (to) => basename(to).startsWith(library) && ++renames === 1
            })
          )
        )
        assert.strictEqual(yield* autoUpdateIn(options, state)(yield* updateOf(list, library)), library)
        // Refused once, then tried again until done: Windows may refuse the next tries too, as a scanner's hold does.
        assert.isAtLeast(renames, 2)
        assert.strictEqual(
          Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
          library
        )
        // The install's own warning, once: another, as of an archive a scanner kept from being removed, may come too.
        assert.strictEqual(
          logged.filter((line) => line.startsWith(`autoUpdate installed Xrio Browser ${library}`)).length,
          1,
          String(logged)
        )
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live(
    "fetches the location database the list gives the build it installed, and logs it after the install",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const database = databaseOf()
        // Asked for after the archive: the database is the one of the build that install made the default.
        const order: Array<string> = []
        const { list } = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          asked: () => order.push("archive"),
          database: { packed: database.packed, asked: () => order.push("database") }
        }])
        const file = yield* databaseFolder()
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
        assert.strictEqual(yield* autoUpdateIn(options, yield* stateFolder())(yield* updateOf(list, library)), library)
        assert.deepStrictEqual(order, ["archive", "database"])
        assert.deepStrictEqual(readFileSync(file), database.bytes)
        const executablePath = Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))
          ?.executablePath ?? ""
        assert.deepStrictEqual(logged, [
          `autoUpdate installed Xrio Browser ${library}, which replaces ${older}, at ${
            printableLine(executablePath)
          }: xrio runs it `
          + "from the next Engine that starts",
          `autoUpdate installed the location database of Xrio Browser ${library}'s release, built ${
            dayOf(buildEpoch)
          }, at ${printableLine(file)}`
        ])
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live(
    "keeps the build it installed, and the database there, where the database fails its check, and says why",
    () => {
      const { annotations, layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        // What the server sends is of the length the list gives, with another SHA-256: one bit is changed.
        const { packed } = databaseOf()
        const altered = Buffer.from(packed)
        altered[altered.length - 1] = (altered.at(-1) ?? 0) ^ 1
        const { asked, list } = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          database: { packed, sent: altered }
        }])
        // A database of a day before, there already.
        const before = databaseOf(buildEpoch - 24 * 60 * 60)
        const file = yield* databaseFolder()
        yield* (yield* FileSystem.FileSystem).writeFile(file, before.bytes)
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
        assert.strictEqual(yield* autoUpdateIn(options, yield* stateFolder())(yield* updateOf(list, library)), library)
        assert.include(asked, "/dbip-city-lite.mmdb.gz")
        // The build is installed and the default, as autoUpdate made it, whatever the database's step did.
        assert.strictEqual(
          Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
          library
        )
        assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.version, library)
        assert.deepStrictEqual(readFileSync(file), before.bytes)
        assert.strictEqual(logged.length, 2)
        assert.strictEqual(
          logged[1],
          `autoUpdate fetched no location database, and ${printableLine(file)} is as it was`
        )
        assert.strictEqual(annotations[1]?.["version"], library)
        assert.strictEqual(annotations[1]?.["reason"], "its SHA-256 is not the one the list gives")
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live(
    "downloads no location database where the one there is newer than the build's, and logs that it kept it",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const { asked, list } = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          database: { packed: databaseOf().packed }
        }])
        const file = yield* databaseFolder()
        // A file no fetch put there, as one the user put in the default place, is kept where it is built later.
        const builtLater = buildEpoch + 24 * 60 * 60
        yield* (yield* FileSystem.FileSystem).writeFile(file, databaseOf(builtLater).bytes)
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
        assert.strictEqual(yield* autoUpdateIn(options, yield* stateFolder())(yield* updateOf(list, library)), library)
        assert.notInclude(asked, "/dbip-city-lite.mmdb.gz")
        assert.strictEqual(
          logged[1],
          `autoUpdate kept the location database at ${printableLine(file)}, built ${
            dayOf(builtLater)
          }, as new as the one of Xrio `
            + `Browser ${library}'s release`
        )
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live("fetches no location database where a setting names one, a file of the user's own", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed: databaseOf().packed }
      }])
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
      assert.strictEqual(yield* autoUpdateIn(options, yield* stateFolder())(yield* updateOf(list, library)), library)
      assert.include(asked, `/${library}.tar.gz`)
      assert.notInclude(asked, "/dbip-city-lite.mmdb.gz")
      assert.strictEqual(logged.length, 1)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live("fetches no location database where another install made another build the default meanwhile", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const fileSystem = yield* FileSystem.FileSystem
      // The default file as it names the older build, which another install writes again.
      const olderDefault = yield* fileSystem.readFileString(`${directory}/${defaultName}`)
      // The list gives each build a database of its own.
      const { asked, list } = yield* releases([
        {
          version: older,
          archive: yield* archiveOf(older),
          database: {
            packed: databaseOf(buildEpoch - 24 * 60 * 60).packed,
            buildEpoch: buildEpoch - 24 * 60 * 60,
            file: "older.mmdb.gz"
          }
        },
        { version: library, archive: yield* archiveOf(library), database: { packed: databaseOf().packed } }
      ])
      // Once the install has made its build the default, another makes the older one the default again, before the
      // database's step reads which build is.
      const meanwhile: FileSystem.FileSystem = {
        ...fileSystem,
        rename: (from, to) =>
          basename(to) === defaultName
            ? Effect.andThen(fileSystem.rename(from, to), fileSystem.writeFileString(to, olderDefault))
            : fileSystem.rename(from, to)
      }
      const file = yield* databaseFolder()
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file)).pipe(
        Effect.provideService(FileSystem.FileSystem, meanwhile)
      )
      assert.strictEqual(yield* autoUpdateIn(options, yield* stateFolder())(yield* updateOf(list, library)), library)
      assert.include(asked, `/${library}.tar.gz`)
      // Neither build's database: the older build's is that other install's to fetch.
      assert.deepStrictEqual(asked.filter((path) => path.endsWith(".mmdb.gz")), [])
      assert.isFalse(yield* fileSystem.exists(file))
      assert.strictEqual(
        logged[1],
        `autoUpdate fetched no location database: another install made Xrio Browser ${older} the default meanwhile, `
          + "in place of the build this update installed"
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live(
    "says so where a close stops the database's step, naming the command that fetches it, the build installed",
    () => {
      const { annotations, layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const fileSystem = yield* FileSystem.FileSystem
        // The database's answer is held open once asked for, so that the close comes while the step downloads it.
        const databaseAsked = yield* Deferred.make<void>()
        const { list } = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          database: {
            packed: databaseOf().packed,
            stalls: true,
            asked: () => Effect.runSync(Deferred.succeed(databaseAsked, undefined))
          }
        }])
        const file = yield* databaseFolder()
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
        const state = yield* stateFolder()
        const installing = yield* Effect.forkChild(
          Effect.flatMap(updateOf(list, library), autoUpdateIn(options, state))
        )
        yield* Deferred.await(databaseAsked)
        // As the release check's close interrupts the install it handed.
        yield* Fiber.interrupt(installing)
        // The build is installed and the default; the database is not there.
        assert.strictEqual(
          Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
          library
        )
        assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.version, library)
        assert.isFalse(yield* fileSystem.exists(file))
        assert.deepStrictEqual(logged.slice(1), [stoppedLine])
        assert.strictEqual(annotations[1]?.["version"], library)
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live("says so where a close stops the install once its switch is made, though it never logged the install", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const fileSystem = yield* FileSystem.FileSystem
      const { list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed: databaseOf().packed }
      }])
      // The default file's rename is held once it is made, inside the switch a stop does not cut, so that the close
      // comes while the install still holds the browser directory.
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const holding: FileSystem.FileSystem = {
        ...fileSystem,
        rename: (from, to) =>
          basename(to) === defaultName
            ? Effect.andThen(
              fileSystem.rename(from, to),
              Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release))
            )
            : fileSystem.rename(from, to)
      }
      const file = yield* databaseFolder()
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file)).pipe(
        Effect.provideService(FileSystem.FileSystem, holding)
      )
      const state = yield* stateFolder()
      const installing = yield* Effect.forkChild(Effect.flatMap(updateOf(list, library), autoUpdateIn(options, state)))
      yield* Deferred.await(reached)
      // As the release check's close interrupts the install it handed, which ends once the switch is made.
      const closing = yield* Effect.forkChild(Fiber.interrupt(installing))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(closing)
      assert.strictEqual(Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version, library)
      assert.isFalse(yield* fileSystem.exists(file))
      assert.deepStrictEqual(logged, [stoppedLine])
      assert.strictEqual(annotations[0]?.["version"], library)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live(
    "says nothing where a close stops it before its switch, though xrio browser update made the build the default",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const fileSystem = yield* FileSystem.FileSystem
        // autoUpdate's list holds its archive's answer open once asked for, so that the update by hand comes while
        // it downloads.
        const archiveAsked = yield* Deferred.make<void>()
        const { list } = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          stalls: true,
          asked: () => Effect.runSync(Deferred.succeed(archiveAsked, undefined)),
          database: { packed: databaseOf().packed }
        }])
        // The update's list gives the same build, by its version and its identifier, with its database.
        const byHand = yield* releases([{
          version: library,
          archive: yield* archiveOf(library),
          database: { packed: databaseOf().packed }
        }])
        const home = yield* fileSystem.makeTempDirectoryScoped()
        // On Windows the default is in LOCALAPPDATA, given below as the profile's own AppData\Local in `home`.
        const local = join(home, "AppData", "Local")
        const file = onWindows ? join(local, "xrio", "Cache", "dbip-city-lite.mmdb") : defaultDatabaseIn(home)
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
        const state = yield* stateFolder()
        const installing = yield* Effect.forkChild(
          Effect.flatMap(updateOf(list, library), autoUpdateIn(options, state))
        )
        yield* Deferred.await(archiveAsked)
        const ran = yield* xrio(
          ["browser", "update", "--release-list", byHand.list, "--browser-directory", directory],
          {
            env: {
              XRIO_BROWSER_PATH: undefined,
              XRIO_LOCATION_DATABASE: undefined,
              XDG_CACHE_HOME: undefined,
              LOCALAPPDATA: onWindows ? local : undefined
            },
            place: { workingDirectory: home, platform: process.platform, home }
          }
        )
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.isTrue(yield* fileSystem.exists(file))
        // As the release check's close interrupts the install it handed, which never made its switch.
        yield* Fiber.interrupt(installing)
        assert.strictEqual(
          Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
          library
        )
        assert.deepStrictEqual(logged, [])
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live("says nothing of the database where a close stops the install before its switch", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      // The archive's answer is held open once asked for, so that the close comes while it downloads.
      const archiveAsked = yield* Deferred.make<void>()
      const { list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        stalls: true,
        asked: () => Effect.runSync(Deferred.succeed(archiveAsked, undefined)),
        database: { packed: databaseOf().packed }
      }])
      const file = yield* databaseFolder()
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory, false, file))
      const state = yield* stateFolder()
      const installing = yield* Effect.forkChild(Effect.flatMap(updateOf(list, library), autoUpdateIn(options, state)))
      yield* Deferred.await(archiveAsked)
      yield* Fiber.interrupt(installing)
      assert.strictEqual(Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version, older)
      assert.deepStrictEqual(logged, [])
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live("downloads nothing where the default stands for the build already, as another install made it", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      // The default stands for the build handed: the library's own, as another install made it.
      const { directory } = yield* withDefault(library)
      const { asked, list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const state = yield* stateFolder()
      // The default stands for it, which the next Engine that starts runs.
      assert.strictEqual(
        yield* autoUpdateIn(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)), state)(
          yield* updateOf(list, library)
        ),
        library
      )
      assert.deepStrictEqual(asked.filter((path) => path.endsWith(".tar.gz")), [])
      assert.deepStrictEqual(logged, [])
      // autoUpdate installed nothing, so nothing records it: the build there was installed by another.
      assert.isTrue(Option.isNone(yield* lastInstall(directory)))
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live("installs a rebuild of the default's version, which the default does not stand for, beside it", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      // The default, the build of `library` the list gives second, installed before.
      const { directory, executablePath: before, folder } = yield* withDefault(library)
      const kept = yield* filesOf(folder)
      const rebuilt = "2".repeat(16)
      // The list's writer puts a rebuild of a version before the build it replaces; its bytes differ.
      const { asked, list } = yield* releases([
        {
          version: library,
          archive: yield* archiveOf(library, { rebuilt: true }),
          build: rebuilt,
          file: "rebuilt.tar.gz"
        },
        { version: library, archive: yield* archiveOf(library) }
      ])
      // As the check hands a rebuild of the build the Engine runs, the default.
      const update = { ...(yield* updateOf(list, library, library)), replacesBuild: listedBuild }
      assert.strictEqual(update.build, rebuilt)
      const state = yield* stateFolder()
      assert.strictEqual(
        yield* autoUpdateIn(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)), state)(update),
        library
      )
      assert.include(asked, "/rebuilt.tar.gz")
      assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.build, rebuilt)
      const executablePath = Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))
        ?.executablePath
      // In a folder of its own beside the default's, which an Engine may still run, and which is as it was: both
      // paths as the install resolves them.
      assert.isDefined(executablePath)
      assert.notStrictEqual(executablePath, before)
      assert.deepStrictEqual(yield* filesOf(folder), kept)
      assert.deepStrictEqual(logged, [
        `autoUpdate installed Xrio Browser ${library}, its build ${rebuilt}, a rebuild of the one it replaces, at `
        + `${printableLine(executablePath)}: xrio runs it from the next Engine that starts`
      ])
      // The build it replaces named by its identifier, as its version is the rebuild's.
      assert.deepStrictEqual(annotations[0], { version: library, build: rebuilt, replacedBuild: listedBuild })
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: rebuildCaseLimit })

  it.live("tries a rebuild of a version under a claim it tried another build of that version under already", () => {
    const { layer } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const [first, second] = ["2".repeat(16), "3".repeat(16)]
      // The first rebuild's download fails its check, so its attempt stays under the claim.
      const failing = yield* releases([
        { version: library, archive: yield* archiveOf(library), build: first, sent: yield* archiveOf(older) }
      ])
      const state = yield* stateFolder()
      const autoUpdate = autoUpdateIn(yield* withAutoUpdate(optionsOf(failing.list), readsOf(true, directory)), state)
      const tried = yield* updateOf(failing.list, library)
      assert.strictEqual(tried.build, first)
      assert.isUndefined(yield* autoUpdate(tried))
      // A later read of the same list names another rebuild, handed under the same claim.
      const fresh = yield* releases([
        {
          version: library,
          archive: yield* archiveOf(library, { rebuilt: true }),
          build: second,
          file: "second.tar.gz"
        }
      ])
      const handed = { ...(yield* updateOf(fresh.list, library)), listKey: tried.listKey, claim: tried.claim }
      assert.strictEqual(handed.build, second)
      assert.strictEqual(yield* autoUpdate(handed), library)
      assert.include(fresh.asked, "/second.tar.gz")
      assert.deepStrictEqual(
        yield* attemptsIn(state),
        [attemptOf(failing.list, tried.claim, library, first), attemptOf(failing.list, tried.claim, library, second)]
          .toSorted()
      )
      assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.build, second)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: rebuildCaseLimit })

  it.live(
    "keeps a later rebuild made the default meanwhile in place of an earlier one, and installs a later over an earlier",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const [laterBuild, earlierBuild] = ["2".repeat(16), listedBuild]
        // The list's writer puts the later rebuild first.
        const served = yield* releases([
          {
            version: library,
            archive: yield* archiveOf(library, { rebuilt: true }),
            build: laterBuild,
            file: "rebuilt.tar.gz"
          },
          { version: library, archive: yield* archiveOf(library) }
        ])
        const listUrl = new URL(served.list)
        const { list } = yield* ReleaseList.read(urlOf(served.list)).pipe(trusting())
        const order = ReleaseList.foundIn(list, listUrl, platform, releaseRuns.personaSchema).builds.get(library)
          ?.inOrder
        assert.deepStrictEqual(order, [laterBuild, earlierBuild])
        const usableOf = (identifier: string) => {
          const usable = ReleaseList.downloadOfBuild(list, listUrl, library, identifier, platform)
          return usable._tag === "Success" ? usable.success : assert.fail(usable.failure)
        }
        for (const [first, second] of [[laterBuild, earlierBuild], [earlierBuild, laterBuild]] as const) {
          const directory = `${yield* fileSystem.makeTempDirectoryScoped()}/browsers`
          // As another install made `first` the default while this one downloaded `second`.
          yield* BrowserBuilds.install(directory, library, usableOf(first), listUrl, releaseRuns, {
            keeps: () => false
          })
          const done = yield* BrowserBuilds.install(directory, library, usableOf(second), listUrl, releaseRuns, {
            order
          })
          assert.strictEqual(done.madeCurrentByAnother, first === laterBuild, first)
          assert.strictEqual(
            Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.build,
            laterBuild,
            first
          )
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: rebuildCaseLimit }
  )

  it.live("installs nothing, and keeps the default, where the download fails its check, and says why", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory, folder } = yield* withDefault(older)
      const archive = yield* archiveOf(library)
      // The list's SHA-256 is the archive's; what the server sends is another build's.
      const { list } = yield* releases([{ version: library, archive, sent: yield* archiveOf(older) }])
      const state = yield* stateFolder()
      assert.isUndefined(
        yield* autoUpdateIn(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)), state)(
          yield* updateOf(list, library)
        )
      )
      // An install that failed records nothing.
      assert.isTrue(Option.isNone(yield* lastInstall(directory)))
      assert.deepStrictEqual(logged, ["autoUpdate installed nothing, and the build xrio ran is kept"])
      assert.strictEqual(annotations[0]?.["version"], library)
      assert.match(
        String(annotations[0]?.["reason"]),
        new RegExp(`^Xrio Browser ${library.replaceAll(".", "\\.")} was not installed`)
      )
      const now = yield* BrowserBuilds.current(directory, releaseRuns)
      assert.strictEqual(Option.getOrUndefined(now)?.version, older)
      assert.deepStrictEqual(
        (yield* (yield* FileSystem.FileSystem).readDirectory(directory)).filter((name) =>
          !name.startsWith(".") && !name.startsWith("current-")
        ),
        [older]
      )
      assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(folder))
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  // Where Sessions present Personas, as the Engine needs the build's library only there.
  it.live.skipIf(!SessionPool.presentsPersonasOn(process.platform))(
    "logs why a build's Persona library was refused without what the decoder quoted of the file",
    () => {
      const { annotations, layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        // A key this release does not know, as the library of a build made for a later release may have.
        const archive = yield* archiveOf(library, { library: (entry) => ({ ...entry, laterField: "laterValue" }) })
        const { list } = yield* releases([{ version: library, archive }])
        assert.isUndefined(
          yield* autoUpdateIn(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)), yield* stateFolder())(
            yield* updateOf(list, library)
          )
        )
        assert.deepStrictEqual(logged, ["autoUpdate installed nothing, and the build xrio ran is kept"])
        const reason = String(annotations[0]?.["reason"])
        assert.match(reason, /its Persona library is not one this release of xrio can use: [^ ]+\.json: /)
        assert.match(reason, /this release cannot read it$/)
        assert.notInclude(reason, "laterField")
        assert.notInclude(reason, "laterValue")
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // Where Sessions present Personas, as the Engine needs the build's library only there.
  it.live.skipIf(!SessionPool.presentsPersonasOn(process.platform))(
    "exports the install's span without what the decoder quoted of a refused build's Persona library",
    () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector()
        const { directory } = yield* withDefault(older)
        const archive = yield* archiveOf(library, { library: (entry) => ({ ...entry, [unknownKey]: "laterValue" }) })
        const { list } = yield* releases([{ version: library, archive }])
        const autoUpdate = autoUpdateIn(
          yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)),
          yield* stateFolder()
        )
        const update = yield* updateOf(list, library)
        // Inside the Engine's telemetry, closed before the export is read, which sends what is left.
        yield* Effect.scoped(Effect.gen(function*() {
          const telemetry = yield* Layer.build(
            Telemetry.layer({ collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint) })
          )
          assert.isUndefined(yield* autoUpdate(update).pipe(Effect.provide(telemetry)))
        }))
        const [install, ...others] = exportedSpans(collector.received).filter((span) =>
          span.name === "BrowserBuilds.install"
        )
        assert.isEmpty(others)
        // The build not installed, and why, to the entry and the Engine's reason, and no further.
        const cut = new RegExp(
          `^Xrio Browser ${library.replaceAll(".", "\\.")} was not installed, and the build xrio ran is kept: its `
            + "Persona library is not one this release of xrio can use: [^ ]+\\.json: this release cannot read it$"
        )
        assert.strictEqual(install?.status?.code, 2)
        assert.match(install?.status?.message ?? "", cut)
        const exception = install?.events?.find((event) => event.name === "exception")
        assert.match(
          exception?.attributes?.find((attribute) => attribute.key === "exception.message")?.value.stringValue ?? "",
          cut
        )
        const everything = collector.received.map((sent) => sent.body).join("\n")
        assert.notInclude(everything, unknownKey)
        assert.notInclude(everything, "laterValue")
      }).pipe(Effect.scoped, isolated, Effect.provide(NodeServices.layer)),
    { timeout: caseLimit }
  )

  it.live(
    "logs which entry of this release's own Persona library it cannot read, and why, without the decoder's words",
    () => {
      const { annotations, layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const autoUpdate = autoUpdateIn(
          yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)),
          yield* stateFolder()
        )
        const update = yield* updateOf(list, library)
        const { folder, refused: entry } = yield* unreadableOwnLibrary
        assert.isUndefined(yield* autoUpdate(update).pipe(Effect.provideService(SessionPool.OwnLibraryFolder, folder)))
        assert.deepStrictEqual(logged, ["autoUpdate installed nothing, and the build xrio ran is kept"])
        assert.strictEqual(
          annotations[0]?.["reason"],
          `The Persona library this release of xrio carries cannot be read: ${entry}: this release cannot read it`
        )
        assert.strictEqual(Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version, older)
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  it.live("reports no install while its switch is pending, and leaves no folder and no record where it fails", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const { asked, list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const state = yield* stateFolder()
      const fileSystem = yield* FileSystem.FileSystem
      // The default file's rename is held once the build's folder is placed, then fails, as a scanner holding the
      // file fails one.
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const holding: FileSystem.FileSystem = {
        ...fileSystem,
        rename: (from, to) =>
          to.endsWith(".json") && to.includes("current-")
            ? Effect.andThen(
              Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)),
              refused("rename")
            )
            : fileSystem.rename(from, to)
      }
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)).pipe(
        Effect.provideService(FileSystem.FileSystem, holding)
      )
      const installing = yield* Effect.forkChild(
        Effect.flatMap(updateOf(list, library), autoUpdateIn(options, state))
      )
      yield* Deferred.await(reached)
      // The build's folder is in place, and its switch pending: nothing reports an install.
      assert.isTrue(yield* fileSystem.exists(`${directory}/${library}`))
      assert.isTrue(Option.isNone(yield* lastInstall(directory)))
      yield* Deferred.succeed(release, undefined)
      assert.isUndefined(yield* Fiber.join(installing))
      // Downloaded and checked, so that what failed is the switch.
      assert.include(asked, `/${library}.tar.gz`)
      assert.strictEqual(Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version, older)
      assert.isTrue(Option.isNone(yield* lastInstall(directory)))
      assert.deepStrictEqual(
        (yield* (yield* FileSystem.FileSystem).readDirectory(directory)).filter((name) =>
          !name.startsWith(".") && !name.startsWith("current-")
        ),
        [older]
      )
      assert.deepStrictEqual(logged, ["autoUpdate installed nothing, and the build xrio ran is kept"])
      assert.match(String(annotations[0]?.["reason"]), /was not installed/u)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live("keeps each list's attempts apart, so that another list's claim between asks for no archive again", () => {
    const { layer } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      // Two lists on one state directory, each naming the build, whose archive fails its check.
      const sent = yield* archiveOf(older)
      const first = yield* releases([{ version: library, archive: yield* archiveOf(library), sent }])
      const second = yield* releases([{ version: library, archive: yield* archiveOf(library), sent }])
      const state = yield* stateFolder()
      const install = (list: string, claim: number) =>
        Effect.flatMap(
          withAutoUpdate(optionsOf(list), readsOf(true, directory)),
          (options) => Effect.flatMap(updateOf(list, library, older, claim), autoUpdateIn(options, state))
        )
      // The first list's claim, then the second's, a later one, then the first's again, as Engines switching lists.
      assert.isUndefined(yield* install(first.list, 7))
      assert.isUndefined(yield* install(second.list, 9))
      assert.isUndefined(yield* install(first.list, 7))
      assert.strictEqual(first.asked.filter((path) => path.endsWith(".tar.gz")).length, 1)
      assert.strictEqual(second.asked.filter((path) => path.endsWith(".tar.gz")).length, 1)
      assert.deepStrictEqual(
        yield* attemptsIn(state),
        [attemptOf(first.list, 7, library), attemptOf(second.list, 9, library)].toSorted()
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live("downloads nothing, and says why, where the state directory cannot record the attempt", () => {
    const { annotations, layer, logged } = warnings()
    return Effect.gen(function*() {
      const { directory } = yield* withDefault(older)
      const { asked, list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const state = yield* stateFolder()
      const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          failingWhere(yield* FileSystem.FileSystem, {
            writeFileString: (path) => path.startsWith(join(state, ".auto-update-attempt-"))
          })
        )
      )
      assert.isUndefined(yield* autoUpdateIn(options, state)(yield* updateOf(list, library)))
      assert.deepStrictEqual(asked.filter((path) => path.endsWith(".tar.gz")), [])
      assert.strictEqual(Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version, older)
      assert.deepStrictEqual(logged, ["autoUpdate installed nothing, and the build xrio ran is kept"])
      assert.match(String(annotations[0]?.["reason"]), /the state directory cannot record its attempt/u)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: caseLimit })

  it.live(
    "tries each build once under one claim, whichever builds are tried between, and two begins at once once",
    () => {
      const { layer } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        // Each served as another build's archive, so that each install fails its check.
        const sent = yield* archiveOf(older)
        const { asked, list } = yield* releases([
          { version: library, archive: yield* archiveOf(library), sent },
          { version: later, archive: yield* archiveOf(later), sent }
        ])
        const archivesOf = (version: string) => asked.filter((path) => path === `/${version}.tar.gz`).length
        const state = yield* stateFolder()
        // A, then B, then A under one claim, each by an installer of its own, as three Engines one after the other.
        for (const version of [library, later, library]) {
          const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
          assert.isUndefined(yield* autoUpdateIn(options, state)(yield* updateOf(list, version, older, 7)))
        }
        assert.strictEqual(archivesOf(library), 1)
        assert.strictEqual(archivesOf(later), 1)
        // Two installers handed one build under another claim at the same moment: one goes on.
        const [first, second] = yield* Effect.all(
          [0, 1].map(() =>
            Effect.flatMap(
              withAutoUpdate(optionsOf(list), readsOf(true, directory)),
              (options) => Effect.flatMap(updateOf(list, library, older, 8), autoUpdateIn(options, state))
            )
          ),
          { concurrency: 2 }
        )
        assert.isUndefined(first)
        assert.isUndefined(second)
        assert.strictEqual(archivesOf(library), 2)
        // The earlier claim's attempts are gone.
        assert.deepStrictEqual(yield* attemptsIn(state), [attemptOf(list, 8, library)])
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // On the live clock, two release checks one after the other on one state directory, as two Engines run them.
  it.live(
    "downloads a build that fails once for each claim, however many Engines are handed it under that claim",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        // The list's SHA-256 is the archive's; what the server sends is another build's, so that each install fails.
        const { asked, list } = yield* releases([
          { version: library, archive: yield* archiveOf(library), sent: yield* archiveOf(older) }
        ])
        const archives = () => asked.filter((path) => path.endsWith(".tar.gz")).length
        const state = yield* stateFolder()
        const storage = Storage.layer(state)
        const handed: Array<number> = []
        const ended: Array<string | undefined> = []
        const checked = (options: Engine.EngineOptions) =>
          ReleaseCheck.run(
            {
              list: urlOf(list),
              autoUpdate: (update) =>
                Effect.andThen(Effect.sync(() => handed.push(update.claim)), autoUpdateIn(options, state)(update)).pipe(
                  Effect.tap((result) => Effect.sync(() => ended.push(result)))
                )
            },
            { xrioBrowser: true, version: older, build: undefined, runnable: releaseRuns },
            platform
          ).pipe(Effect.provide(storage), trusting())
        const failed = "autoUpdate installed nothing, and the build xrio ran is kept"
        const first = yield* Effect.forkChild(checked(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))))
        yield* until(Effect.sync(() => logged.includes(failed)), "the first Engine's install")
        yield* Fiber.interrupt(first)
        assert.strictEqual(archives(), 1)
        // Another Engine, started under the same claim, is handed the build and asks for no archive.
        const second = yield* Effect.forkChild(
          checked(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)))
        )
        yield* until(Effect.sync(() => ended.length === 2), "the second Engine's install")
        yield* Fiber.interrupt(second)
        assert.strictEqual(handed[0], handed[1])
        assert.strictEqual(archives(), 1)
        assert.lengthOf(logged.filter((line) => line === failed), 1)
        // The next day's claim tries it again.
        const claim = handed[0] ?? assert.fail("no claim handed")
        const next = yield* updateOf(list, library, older, claim + Duration.toMillis(ReleaseCheck.interval))
        assert.isUndefined(
          yield* autoUpdateIn(yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)), state)(next)
        )
        assert.strictEqual(archives(), 2)
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // On the live clock, with a whole Engine whose browser is a stand-in for the default build. The build installed
  // is the library's own, the one build an Engine can open a Session on wherever Sessions present Personas, so the
  // install is handed a later build directly, which the release check hands only where this release runs it.
  it.live(
    "installs while a Session is open on the Engine's build, which the Engine and the Session keep running",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, executablePath, folder } = yield* withDefault(library)
        const before = yield* filesOf(folder)
        const { list } = yield* releases([{ version: later, archive: yield* archiveOf(later) }])
        // Xrio Browser of the build installed, which reads the IP echo endpoint's page as it reads `ip=1.1.1.1`.
        const browser = yield* makeStandInBrowser(
          (command, standIn) =>
            command.method === "Xrio.createSessionContext"
              ? Effect.succeed({ browserContextId: "persona" })
              : echoing("ip=1.1.1.1")(command, standIn),
          { product: `HeadlessChrome/${library}` }
        )
        const options = yield* withAutoUpdate({
          ...optionsOf(list, executablePath),
          launch: browser.launch,
          locationDatabase: yield* temporaryFile(maxMindDb([])),
          // A folder not there yet, which the Engine makes private, as on Windows it refuses one that was there and
          // is not.
          stateDirectory: join(yield* fileSystem.makeTempDirectoryScoped(), "state"),
          allow: [],
          jobs: { concurrency: 0 },
          echoEndpoint: "https://1.1.1.1/cdn-cgi/trace",
          // Never checked while the test runs, so that the stand-in's health is no part of it.
          browserLimits: { checkIntervalMs: 3_600_000 }
        }, readsOf(true, directory))
        const { releaseCheck: _handedDirectly, ...engine } = options
        const built = yield* Layer.build(Engine.layer(engine))
        const pool = Context.get(built, SessionPool.SessionPool)
        const { path: state } = Context.get(built, Storage.StateDirectory)
        const session = yield* pool.fresh()
        assert.strictEqual(yield* autoUpdateIn(options, state)(yield* updateOf(list, later, library)), later)
        assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.version, later)
        assert.isTrue(
          logged.some((line) => line.startsWith(`autoUpdate installed Xrio Browser ${later}`)),
          String(logged)
        )
        // The default is the new build, for the next Engine that starts.
        assert.strictEqual(
          Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
          later
        )
        // This Engine still runs its own build, which it launched once and never closed, and its Session still
        // opens a page.
        assert.strictEqual(pool.browserVersion, library)
        assert.notInclude(browser.received().map(({ method }) => method), "Browser.close")
        yield* session.openPage
        // The build the Session runs on is as it was.
        assert.deepStrictEqual(yield* filesOf(folder), before)
      }).pipe(Effect.scoped, trusting(), Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // On the live clock, the release check of a browser older than the build this release is made for, as an Engine
  // runs it, whose own read hands the build to the installer `xrio serve` gives it.
  it.live(
    "installs the build its release check hands from a signed list, and asks nothing of a list unsigned or signed by a key it does not trust",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        // Served signed by the tests' key, which the release trusts; by another; and with no signature, the list alone.
        const servings: ReadonlyArray<readonly [boolean, (text: string) => string]> = [
          [true, signedList],
          [false, (text) => signedList(text, [makeTestKey()])],
          [false, (text) => text]
        ]
        for (const [trusted, signing] of servings) {
          const { directory, folder } = yield* withDefault(older)
          const before = yield* filesOf(folder)
          const { asked, list } = yield* releases(
            [{ version: library, archive: yield* archiveOf(library) }],
            signing
          )
          const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
          const state = yield* stateFolder()
          const releaseCheck = { list: urlOf(list), autoUpdate: autoUpdateIn(options, state) }
          const checked = yield* Effect.forkChild(
            ReleaseCheck.run(releaseCheck, {
              xrioBrowser: true,
              version: older,
              build: undefined,
              runnable: releaseRuns
            }, platform).pipe(
              Effect.provide(Storage.layerMemory),
              trusting()
            )
          )
          yield* until(Effect.sync(() => asked.includes("/releases.json")), "the list's read")
          if (trusted) {
            yield* until(
              Effect.map(
                BrowserBuilds.current(directory, releaseRuns),
                (now) => Option.getOrUndefined(now)?.version === library
              ),
              "the install"
            )
            const made = `Xrio Browser ${library} was made the default for the Engines that start after it: xrio `
              + "browser path names the default now"
            yield* until(Effect.sync(() => logged.some((line) => line.endsWith(made))), "the warning")
            assert.include(asked, `/${library}.tar.gz`)
            assert.isTrue(logged.some((line) => line.startsWith(`autoUpdate installed Xrio Browser ${library}`)))
            assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.version, library)
            // The build xrio ran made the default again by hand: what the warning says stays true, and the default
            // is the user's own doing, of which autoUpdate says nothing.
            const found = yield* BrowserBuilds.findInstalled(directory, ({ version }) => version === older)
            yield* BrowserBuilds.select(directory, Option.getOrThrow(found), releaseRuns, { keeps: () => false })
            assert.strictEqual(
              Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
              older
            )
            assert.isFalse(logged.some((line) => line.includes("is now the default")), String(logged))
            assert.isTrue(Option.isNone(yield* lastInstall(directory)))
          } else {
            yield* until(
              Effect.sync(() => logged.includes("The release check could not read the release list")),
              "the refusal"
            )
            // A moment for anything it would still ask for.
            yield* Effect.sleep("200 millis")
            assert.deepStrictEqual(asked, ["/releases.json"])
            assert.strictEqual(
              Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
              older
            )
            assert.isTrue(Option.isNone(yield* lastInstall(directory)))
          }
          assert.deepStrictEqual(yield* filesOf(folder), before)
          yield* Fiber.interrupt(checked)
          logged.length = 0
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // On the live clock, as the release check runs in an Engine. A build newer than this release's own library is
  // for, whose own library the Engine loads on Linux; the test reads the stand-in build's library on Linux and
  // macOS, whose stand-ins carry one.
  it.live(
    "installs a newer build of its major version than its own library is for, which its release check hands",
    () => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { directory } = yield* withDefault(library)
        const { asked, list } = yield* releases([{ version: later, archive: yield* archiveOf(later) }])
        // The install held once the default file names the new build, until the test lets it go: the default is read
        // then, before the install returns and its warning is told.
        const fileSystem = yield* FileSystem.FileSystem
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holding: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            basename(to) === defaultName
              ? Effect.andThen(
                fileSystem.rename(from, to),
                Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release))
              )
              : fileSystem.rename(from, to)
        }
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory)).pipe(
          Effect.provideService(FileSystem.FileSystem, holding)
        )
        const releaseCheck = { list: urlOf(list), autoUpdate: autoUpdateIn(options, yield* stateFolder()) }
        const checked = yield* Effect.forkChild(
          ReleaseCheck.run(releaseCheck, {
            xrioBrowser: true,
            version: library,
            build: undefined,
            runnable: releaseRuns
          }, platform).pipe(
            Effect.provide(Storage.layerMemory),
            trusting()
          )
        )
        const installed = (line: string) => line.startsWith(`autoUpdate installed Xrio Browser ${later}`)
        // The install let go however this ends, a failed read or check among it, so that it can finish its switch,
        // which a stop does not cut, and let the browser directory go.
        yield* Effect.gen(function*() {
          yield* Deferred.await(reached)
          assert.strictEqual(
            Option.getOrUndefined(yield* BrowserBuilds.current(directory, releaseRuns))?.version,
            later
          )
          // The build is the default, and the install has not returned: nothing is told of it yet.
          assert.isFalse(logged.some(installed), String(logged))
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        // Told once the install has returned, which is after it makes the build the default: waited for.
        yield* until(
          Effect.sync(() => logged.some(installed)),
          "the install's warning"
        )
        assert.include(asked, `/${later}.tar.gz`)
        assert.strictEqual(Option.getOrUndefined(yield* lastInstall(directory))?.version, later)
        // The build made the default carries a library for its own version, which an Engine of this release loads on
        // Linux, and the test reads on Linux and macOS; the tests' Windows stand-in builds carry none.
        if (!onWindows) {
          const now = Option.getOrThrow(yield* BrowserBuilds.current(directory, releaseRuns))
          const entries = yield* SessionPool.buildLibrary(now.executablePath, later)
          assert.isAbove(entries.length, 0)
        }
        yield* Fiber.interrupt(checked)
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
    },
    { timeout: caseLimit }
  )

  // On the live clock, as `xrio` runs: `xrio serve` in this process, on a stand-in browser.
  it.live(
    "has xrio serve, with autoUpdate on and a setting naming its browser, say at its start that it installs nothing",
    () =>
      Effect.gen(function*() {
        const { directory, executablePath } = yield* withDefault(library)
        const run = yield* serving(directory, (yield* releases([])).list)
        const said =
          "autoUpdate installs nothing for this Engine: --browser names the browser it runs, which wins over the "
          + "build xrio installs"
        // Bounded, so that an Engine that never says it is stopped.
        const served = yield* run(["serve", "--port", "0", "--browser", executablePath], said).pipe(
          Effect.timeoutOption("30 seconds")
        )
        assert.include(Option.getOrUndefined(served)?.stderr ?? "it said nothing within 30 seconds", said)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: caseLimit }
  )

  it.live(
    "keeps a command using the running Engine once another build is the default, which the next Engine runs",
    () =>
      Effect.gen(function*() {
        // A browser directory whose name starts with a `u`, so that on Windows its path holds a backslash before a
        // `u`, which `xrio browser path` writes doubled.
        const { directory } = yield* withDefault(library, "updates")
        const run = yield* serving(directory, (yield* releases([])).list)
        const engine = yield* Effect.forkChild(run(["serve", "--port", "0"]))
        yield* until(Effect.map(run(["status"]), ({ code }) => code === 0), "the Engine's start")
        // Another build made the default, as autoUpdate or xrio browser update makes one while the Engine runs.
        const { list } = yield* releases([{ version: later, archive: yield* archiveOf(later) }])
        const { list: read } = yield* ReleaseList.read(urlOf(list)).pipe(trusting())
        const usable = ReleaseList.downloadOf(read, new URL(list), later, platform, releaseRuns.personaSchema)
        if (usable._tag !== "Success") assert.fail(usable.failure)
        const made = yield* BrowserBuilds.install(directory, later, usable.success, new URL(list), releaseRuns)
        // A command with the same settings still uses the Engine: the browser is still the default for both.
        const shown = yield* run(["job", "show", randomUUID()])
        assert.notInclude(shown.stderr, "settings", shown.stderr)
        assert.include(shown.stderr, "not_found", shown.stderr)
        // The next Engine that starts runs the new build.
        const path = yield* run(["browser", "path"])
        // As `xrio browser path` writes it (`printableLine`): on Windows the backslash before `updates` is doubled.
        assert.strictEqual(path.stdout.trim(), printableLine(made.executablePath))
        // Stopped as the process stops it: `xrio stop` would wait for this process, the Engine's, to end.
        yield* Fiber.interrupt(engine)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: caseLimit }
  )

  it.live(
    "has GET /v1/engine and xrio status give the last install autoUpdate made, after the check has turned current",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const state = yield* stateFolder()
        const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
        assert.strictEqual(yield* autoUpdateIn(options, state)(yield* updateOf(list, library)), library)
        const made = Option.getOrThrow(yield* lastInstall(directory))
        // A later Engine on that state directory, whose release check reads a list that names nothing newer.
        const run = yield* serving(directory, (yield* releases([])).list, state)
        const engine = yield* Effect.forkChild(run(["serve", "--port", "0"]))
        const current = "the release check finds no newer security build"
        yield* until(Effect.map(run(["status"]), ({ stdout }) => stdout.includes(current)), "the check's read")
        const { stdout } = yield* run(["status"])
        assert.include(
          stdout,
          `${current}; autoUpdate made Xrio Browser ${library}, build ${made.build}, the default at `
            + DateTime.formatIso(made.installedAt),
          stdout
        )
        yield* Fiber.interrupt(engine)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: caseLimit }
  )

  it.live(
    "has GET /v1/engine and xrio status give no install of autoUpdate's where a setting names the browser the Engine runs",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* withDefault(older)
        const state = yield* stateFolder()
        const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const options = yield* withAutoUpdate(optionsOf(list), readsOf(true, directory))
        assert.strictEqual(yield* autoUpdateIn(options, state)(yield* updateOf(list, library)), library)
        assert.isTrue(Option.isSome(yield* lastInstall(directory)))
        // A build of the same version in a folder of its own, which a setting names: what autoUpdate made the default
        // in the browser directory is not what this Engine runs.
        const named = yield* withDefault(library)
        const run = yield* serving(directory, (yield* releases([])).list, state)
        const engine = yield* Effect.forkChild(run(["serve", "--port", "0", "--browser", named.executablePath]))
        const current = "the release check finds no newer security build"
        yield* until(Effect.map(run(["status"]), ({ stdout }) => stdout.includes(current)), "the check's read")
        const { stdout } = yield* run(["status"])
        assert.notInclude(stdout, "autoUpdate", stdout)
        yield* Fiber.interrupt(engine)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: caseLimit }
  )

  it.effect("is given only with the setting on, the release check on, and no setting naming the browser", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const list = "http://127.0.0.1:9/releases.json"
      const options = optionsOf(list)
      // Off: the options as they were.
      assert.strictEqual(yield* withAutoUpdate(options, readsOf(false, "/nonexistent/browsers")), options)
      const { releaseCheck: _off, ...unchecked } = options
      assert.strictEqual(yield* withAutoUpdate(unchecked, readsOf(true, "/nonexistent/browsers")), unchecked)
      assert.deepStrictEqual(logged, [])
      // A browser a setting names wins over the build installed, so this Engine installs nothing, and says so.
      assert.strictEqual(yield* withAutoUpdate(options, readsOf(true, "/nonexistent/browsers", true)), options)
      assert.deepStrictEqual(logged, [
        "autoUpdate installs nothing for this Engine: --browser names the browser it runs, which wins over the build "
        + "xrio installs"
      ])
      // No setting names the browser and no default build was found, as `xrio serve` refuses to start with: nothing
      // to install over, and no setting to name.
      const { defaultFile: _none, ...unfound } = readsOf(true, "/nonexistent/browsers").browser
      const notFound = { ...readsOf(true, "/nonexistent/browsers"), browser: { ...unfound, value: Option.none() } }
      assert.strictEqual(yield* withAutoUpdate(options, notFound), options)
      assert.strictEqual(logged.length, 1)
      // On, with the default build: given.
      assert.isFunction(
        (yield* withAutoUpdate(options, readsOf(true, "/nonexistent/browsers"))).releaseCheck?.autoUpdate
      )
    }).pipe(Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })
})
