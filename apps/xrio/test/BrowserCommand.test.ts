// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { afterAll, assert, beforeEach, describe, it } from "@effect/vitest"
import { AccessList, ReleaseList, SessionPool, Storage } from "@xrio-ai/engine"
import { Machine } from "@xrio-ai/engine/Machine"
import {
  type EntryJson,
  executableOfBuildCarrying,
  forVersion,
  libraryInto,
  unknownKey,
  unreadableOwnLibrary
} from "@xrio-ai/engine/test/BuildFolder"
import { icacls } from "@xrio-ai/engine/test/Icacls"
import { buildEpoch, maxMindDb } from "@xrio-ai/engine/test/MaxMindDb"
import { migrateAsNewer, refusal } from "@xrio-ai/engine/test/NewerEngine"
import { systemPath } from "@xrio-ai/engine/test/Paths"
import { macExecutable } from "@xrio-ai/engine/test/ReleaseFiles"
import { makeTestKey, signedList, testKey, trusting } from "@xrio-ai/engine/test/ReleaseSigning"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  PlatformError,
  Result,
  Schedule,
  Schema,
  Sink,
  Stdio
} from "effect"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, win32 } from "node:path"
import { gzipSync } from "node:zlib"
import { ErrorBody } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { atExecutable, installLines, sayDatabaseStep, updateLines } from "../src/BrowserCommand.ts"
import { EngineConnection } from "../src/EngineConnection.ts"
import { storageLine } from "../src/EngineLines.ts"
import { databaseNotFetched, notInstalled, notUpdated, usageError } from "../src/ExitCode.ts"
import * as LocationDatabaseFetch from "../src/LocationDatabaseFetch.ts"
import * as LocationDatabaseStep from "../src/LocationDatabaseStep.ts"
import { machineWarningWait } from "../src/MachineWarning.ts"
import { type OwnLine, printableLine, warn, writeOwnOutput } from "../src/Output.ts"
import * as OwnFiles from "../src/OwnFiles.ts"
import type * as PinnedBuild from "../src/PinnedBuild.ts"
import { nameTheBrowser } from "../src/Settings.ts"
import { handClock } from "./LateClock.ts"
import { logged } from "./Logged.ts"
import { ownLocalAppData } from "./OwnLocalAppData.ts"
import { withVariable } from "./ProcessVariable.ts"
import {
  archiveOf,
  browserScript,
  type Hold,
  listedBuild,
  listText,
  platform,
  releases,
  sha256,
  windowsArchiveOf,
  windowsBrowserScript,
  windowsProgram
} from "./ServedBuilds.ts"
import { defaultDatabaseIn, xrio } from "./Xrio.ts"

/**
 * The version of Xrio Browser the Engine's own Persona library is for, whose
 * major version this release runs; the tests' builds are made around it, so
 * that they hold whatever version the library moves to.
 */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)

/** A build older than the library's version, of its major version: the browser the tests start from. */
const older = `${major}.${minor}.${build - 1}.${patch}`

/** A newer build than the library's version, of its major version, which carries a library of its own. */
const later = `${major}.${minor}.${build}.${patch + 1}`

/** A build newer still, of the same major version. */
const newest = `${major}.${minor}.${build}.${patch + 2}`

/** A build of the next major version, which this release does not run. */
const beyond = `${major + 1}.0.${build}.0`

/** Whether Sessions present Personas here, as on Linux, so that an update checks a build's library. */
const presentsPersonas = SessionPool.presentsPersonasOn(process.platform)

/** The builds this release runs here, as the update asks them. */
const releaseRuns = await Effect.runPromise(
  SessionPool.runnableBuilds().pipe(Effect.provide(NodeServices.layer))
)

/** Where this process's ids are looked for, as a lock's marker gives it, if that can be told here (on Linux). */
const place = Option.getOrUndefined(
  await Effect.runPromise(OwnFiles.lockPlace.pipe(Effect.provide(NodeServices.layer)))
)

/** What `value` gives, or none where it throws, as reading a file a sandbox keeps from the tests does. */
const readOrNone = <A>(value: () => A): A | undefined => {
  try {
    return value()
  } catch {
    return undefined
  }
}

/** The file in the browser directory that names the build this release runs by default. */
const defaultFile = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")

/** A stand-in for a browser that says it is `version` when asked, as Chromium does, and starts no further. */
const versionScript = (version: string) => `#!/bin/sh\necho "Chromium ${version}"\n`

/**
 * Gives `folder`, a build's folder in the browser directory written by hand,
 * the Persona library an install of a build of `version` leaves there: the
 * Engine's own, made for that version, each entry passed through `change`.
 */
const libraryIn = (folder: string, version: string, change: (entry: EntryJson) => EntryJson = (entry) => entry) =>
  libraryInto(folder, (entry) => change(forVersion(version)(entry)))

/**
 * Installs a build of `version`, by default `beyond`, which this release does
 * not run, in a folder of `directory` this user's alone, with its library,
 * each entry passed through `change`, and makes it this release's default,
 * as one written by hand or by another release. On Windows its executable
 * is `handBuild`'s, which nothing here starts.
 */
const installAsDefault = (
  directory: string,
  version: string = beyond,
  change: (entry: EntryJson) => EntryJson = (entry) => entry
) => {
  mkdirSync(join(directory, version), { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, version, executableName), handBuild(version), { mode: 0o755 })
  libraryIn(join(directory, version), version, change)
  writeFileSync(join(directory, defaultFile), JSON.stringify({ version, executable: executableName }))
}

/**
 * The executable of a build of `version` written by hand, which a case
 * reads as a default and never starts: the stand-in script, or on Windows
 * a file no program, as a copy of Node per build would cost seconds.
 */
const handBuild = (version: string) => onWindows ? `a build of ${version} written by hand\n` : browserScript(version)

/** The identifier of a build a test's update passes over, its own as each build's is. */
const passedOverBuild = "3".repeat(16)

/**
 * A location database a setting names, so that `xrio browser update` leaves
 * the database alone, as for a user's own file: the tests of its database's
 * step name none.
 */
const ownDatabase = {
  // In full on Windows, where a path without a drive is refused as one Windows reads from the current folder.
  XRIO_LOCATION_DATABASE: process.platform === "win32"
    ? "C:\\nonexistent\\xrio\\own.mmdb"
    : "/nonexistent/xrio/own.mmdb"
}

/**
 * A browser directory and a stand-in browser of `older` for a test, and
 * `xrio browser update` run against `list` with them, with a location
 * database of the user's own (`ownDatabase`).
 */
const setUp = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  // As the system resolves it, as xrio gives a browser's path, wherever the system's temporary folder is a link.
  const scratch = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
  const browser = join(scratch, `chrome-${older}${onWindows ? ".exe" : ""}`)
  yield* writeStandIn(browser, older)
  const directory = join(scratch, "browsers")
  const update = (list: string, ...extra: ReadonlyArray<string>) =>
    xrio(["browser", "update", "--release-list", list, "--browser-directory", directory, ...extra], {
      env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
    })
  // What is in the browser directory, beside the builds, after an update: nothing of a download's left.
  const contents = () =>
    fileSystem.exists(directory).pipe(
      Effect.flatMap((there) => there ? fileSystem.readDirectory(directory) : Effect.succeed([])),
      Effect.map((names) => names.toSorted())
    )
  const currentFile = () => fileSystem.readFileString(`${directory}/${defaultFile}`)
  return { browser, directory, update, contents, currentFile }
})

/** Whether `path` names an install's archive or unpacked folder as it downloads and checks a build. */
const isScratch = (path: string) => /^\.(?:download|installing)-[0-9a-f]{12}$/u.test(basename(path))

/** The failure of a file system that does not answer for `path`, as a share that stopped answering. */
const unreachable = (path: string) =>
  PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "remove", pathOrDescriptor: path })

/** Where a test's list would be, which a run that stops before reading it never asks. */
const unreadList = "http://127.0.0.1:9/releases.json"

/** Whether this is Windows, whose builds hold `chrome.exe`, a program, where Linux's and macOS's hold `chrome`, a script. */
const onWindows = process.platform === "win32"

/** The executable at the top of a build's archive here, as a list and a default file name it. */
const executableName = onWindows ? "chrome.exe" : "chrome"

/**
 * The time a case that installs a build has: 60 s, or 300 s on Windows,
 * where each install unpacks a build of about 100 MB and each stand-in is
 * a copy of Node: about 5 times the slowest green time measured for such a
 * case on a hosted runner, 56.7 s, as a slow runner takes up to twice a
 * quick one's time for the whole job, and a case once took 4.8 times its
 * slowest green time.
 */
const caseLimit = onWindows ? 300_000 : 60_000

/**
 * The folder Windows' stand-ins and archives are made in, once each
 * (`windowsStandIn`, `buildOf`): each is a Node program of about 100 MB,
 * which takes seconds to make. Made on Windows alone, and removed after the
 * file's cases (`afterAll` in `xrio browser update`).
 */
let windowsMade: string | undefined

/** The stand-in programs made in `windowsMade`, by version. */
const windowsStandIns = new Map<string, string>()

/** The Windows archives made, by version and what they differ by. */
const windowsArchives = new Map<string, Buffer>()

/** `windowsMade`, made where it is not yet. */
const windowsFolder = () => windowsMade ??= mkdtempSync(join(tmpdir(), "xrio-builds-"))

/** The stand-in browser of `version` as a Windows program (`windowsBrowserScript`), made once. */
const windowsStandIn = Effect.fn("BrowserCommand.test.windowsStandIn")(function*(version: string) {
  const made = windowsStandIns.get(version)
  if (made !== undefined) return made
  const program = join(windowsFolder(), `chrome-${version}.exe`)
  yield* Effect.scoped(windowsProgram(program, windowsBrowserScript(version)))
  windowsStandIns.set(version, program)
  return program
})

/**
 * Writes the stand-in browser of `version` at `path`, as this system starts
 * one: a Windows program, copied from the one made once (`windowsStandIn`),
 * or elsewhere the script `browserScript` gives, of mode 0755.
 */
const writeStandIn = Effect.fn("BrowserCommand.test.writeStandIn")(function*(path: string, version: string) {
  if (onWindows) copyFileSync(yield* windowsStandIn(version), path)
  else writeFileSync(path, browserScript(version), { mode: 0o755 })
})

/** What a test's build differs by: a rebuild of its version, or license files at its top. */
interface Variant {
  readonly rebuilt?: true
  readonly licenses?: Readonly<Record<string, string>>
}

/**
 * A build's archive of `version` for this system: on Linux and macOS as
 * `archiveOf` makes it, or a rebuild's (`rebuildOf`); on Windows a Windows
 * build (`windowsArchiveOf`), made once for each version and variant, whose
 * rebuild holds other resources than its build, as a rebuild's bytes differ.
 * The Windows stand-in build carries no Persona library, though a release's
 * Windows archive carries one: the update checks a build's library only
 * where Sessions present Personas, which they do not on Windows.
 */
const buildOf = Effect.fn("BrowserCommand.test.buildOf")(function*(version: string, variant: Variant = {}) {
  if (!onWindows) {
    if (variant.rebuilt === true) return yield* rebuildOf(version)
    return yield* archiveOf(version, variant.licenses === undefined ? {} : { licenses: variant.licenses })
  }
  const key = JSON.stringify([version, variant.rebuilt === true, variant.licenses ?? {}])
  const made = windowsArchives.get(key)
  if (made !== undefined) return made
  const archive = yield* Effect.scoped(
    windowsArchiveOf(
      version,
      "answers",
      undefined,
      variant.rebuilt === true ? "y".repeat(4_096) : undefined,
      variant.licenses === undefined ? {} : { files: variant.licenses }
    )
  )
  windowsArchives.set(key, archive)
  return archive
})

/** The list's builds served on 127.0.0.1, as `releases` serves them, each with this system's executable. */
const releasesHere = (builds: Parameters<typeof releases>[0], signed?: Parameters<typeof releases>[1]) =>
  releases(builds.map((each) => ({ executable: executableName, ...each })), signed)

/** Where `directory`'s folder `folder` holds the build's `executable`, as the install gives it, the folder resolved. */
const installedAt = (directory: string, folder: string, executable: string = executableName) =>
  join(realpathSync.native(directory), folder, executable)

/** `text` as a regular expression matches it, each character the syntax reads escaped. */
const asPattern = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")

/** The row `xrio config show` writes for a browser of `path` it runs by default, its value JSON. */
const defaultBrowserRow = (path: string) => new RegExp(`^browser +default +${asPattern(JSON.stringify(path))}$`, "mu")

afterAll(() => {
  if (windowsMade !== undefined) rmSync(windowsMade, { recursive: true, force: true })
})

/**
 * Makes `folder` a folder of this user's alone, as the browser directory
 * is made: of mode 0700, or on Windows private by its access list from the
 * call that makes it (`AccessList.makePrivateFolder`), as a folder only
 * made there is not, which the browser directory's door refuses.
 */
const privateFolder = Effect.fn("BrowserCommand.test.privateFolder")(function*(folder: string) {
  if (onWindows) assert.isTrue(yield* AccessList.makePrivateFolder(folder))
  else mkdirSync(folder, { mode: 0o700 })
})

// On the live clock: `xrio()` runs its command on the live clock already, but the Windows programs and archives a case
// makes (`windowsProgram`, `windowsArchiveOf`) have time limits read on the test's clock, which `it.effect` gives and
// nothing moves.
describe("xrio browser update", { timeout: caseLimit }, () => {
  beforeEach(ownLocalAppData)

  it.live("says which entry of this release's own Persona library it cannot read, and why, in the decoder's words", () =>
    Effect.gen(function*() {
      const { folder, refused } = yield* unreadableOwnLibrary
      const { browser, contents, update } = yield* setUp
      const ran = yield* update(unreadList, "--browser", browser).pipe(
        Effect.provideService(SessionPool.OwnLibraryFolder, folder)
      )
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.include(
        ran.stderr,
        `xrio: The Persona library this release of xrio carries cannot be read: ${refused}: this release cannot read `
          + "it: "
      )
      // The installer's own output about the installer's own files: what the decoder said stays in.
      assert.include(ran.stderr, unknownKey)
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows: its first file is one that cannot run by its mode, which Windows does not keep. A Windows form of
  // the case, a file there that is no program, is a change of its own.
  it.live.skipIf(onWindows)(
    "reads the version of the first file PATH holds of a browser named alone, as the Engine launches it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
        const { browser, directory } = yield* setUp
        // The first folder holds a file of the name that cannot run; the second, the stand-in browser by that name.
        const first = yield* fileSystem.makeTempDirectoryScoped()
        const second = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.writeFileString(`${first}/xrio-update-browser`, "not a program\n", { mode: 0o644 })
        yield* fileSystem.symlink(browser, `${second}/xrio-update-browser`)
        // The command runs in this process, whose own PATH the browser's look reads, so it is set here and put back.
        const args = ["browser", "update", "--release-list", list, "--browser-directory", directory]
        const ran = yield* withVariable(
          "PATH",
          `${first}:${second}:${process.env["PATH"] ?? ""}`,
          xrio([...args, "--browser", "xrio-update-browser"], { env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase } })
        )
        // Refused for the first file, which the Engine would fail to start on too, not run past to the second.
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.include(ran.stderr, `${first}/xrio-update-browser`)
        assert.notInclude(ran.stdout, "Installed")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs a newer security build this release runs, whose archive matches the list, beside the one it ran", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const licenses = {
        LICENSE: "Fixture license\n",
        NOTICE: "Fixture notice\n",
        "THIRD_PARTY_NOTICES.html": "<p>Fixture credits</p>\n",
        "xrio-browser.spdx.json": "{\"spdxVersion\":\"SPDX-2.2\"}\n"
      }
      const archive = yield* buildOf(library, { licenses })
      const { list } = yield* releasesHere([{ version: library, archive }])
      const { browser, contents, currentFile, directory, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      // As the system resolves it, as the install gives it: on macOS the temporary folder is behind a link.
      const installed = installedAt(directory, library)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library}, which replaces ${older}, at ${printableLine(installed)}; --browser still `
          + "names the browser xrio runs, which wins over it\n"
      )
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        build: listedBuild,
        sha256: sha256(archive),
        executable: executableName
      })
      // On Windows the executable is a copy of Node, which holds the stand-in's script.
      if (!onWindows) assert.strictEqual(yield* fileSystem.readFileString(installed), browserScript(library))
      for (const [name, text] of Object.entries(licenses)) {
        assert.strictEqual(yield* fileSystem.readFileString(join(dirname(installed), name)), text)
      }
      // Private to this user, as the state directory is: on Windows by its access list, which no mode shows.
      if (!onWindows) assert.strictEqual((yield* fileSystem.stat(directory)).mode & 0o777, 0o700)
      // With no setting naming a browser, xrio runs the one installed, and a second update finds it current.
      const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
        env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
      })
      assert.match(shown.stdout, defaultBrowserRow(installed))
      const again = yield* update(list)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.strictEqual(
        again.stdout,
        `Xrio Browser ${library} is up to date: the release list names no newer security build for ${platform} that `
          + "this release runs\n"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, whose stand-in build here carries no Persona library, though a release's Windows archive does.
  it.live.skipIf(onWindows)(
    "installs a newer build of its major version than its own library is for, with the library it carries",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const archive = yield* buildOf(later)
        const { list } = yield* releasesHere([{ version: later, archive }])
        const { browser, contents, directory, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Installed Xrio Browser ${later}, which replaces ${older}`)
        assert.deepStrictEqual(yield* contents(), [later, defaultFile])
        // Its own library, for its own version, which the Engine loads as it starts it.
        const installed = `${directory}/${later}/chrome`
        const entries = yield* SessionPool.buildLibrary(installed, later)
        assert.isAbove(entries.length, 0)
        assert.isTrue(entries.every((entry) => entry.device.browserVersion === later))
        assert.isTrue((yield* fileSystem.readDirectory(`${directory}/${later}/personas`)).length > 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs a newer build whose library this release reads, passing over one in another Persona schema", () =>
    Effect.gen(function*() {
      const laterSchema = yield* buildOf(newest)
      {
        const { asked, close, list } = yield* releasesHere([
          { version: newest, archive: laterSchema, personaSchema: 2 },
          { version: later, archive: yield* buildOf(later) }
        ])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Installed Xrio Browser ${later}, which replaces ${older}`)
        assert.deepStrictEqual(asked, ["/releases.json", `/${later}.tar.gz`])
        assert.deepStrictEqual(yield* contents(), [later, defaultFile])
        close()
      }
      // With that one alone, refused before downloading anything, naming the release it needs.
      const { asked, list } = yield* releasesHere([{ version: newest, archive: laterSchema, personaSchema: 2 }])
      const { browser, contents, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        `xrio: Xrio Browser ${newest} needs a newer release of xrio: its Persona library is in Persona schema 2, and `
          + "this release reads schema 1\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas, as the update reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "passes over a newer build whose library it cannot use though the list gives its schema, for an older one",
    () =>
      Effect.gen(function*() {
        const unusable = yield* archiveOf(newest, { library: (entry) => ({ ...entry, laterField: true }) })
        {
          const { asked, close, list } = yield* releasesHere([
            { version: newest, archive: unusable, build: passedOverBuild },
            { version: later, archive: yield* buildOf(later) }
          ])
          const { browser, contents, update } = yield* setUp
          const ran = yield* update(list, "--browser", browser)
          assert.strictEqual(ran.code, 0, ran.stderr)
          // Said, and passed over.
          assert.include(
            ran.stderr,
            `xrio: Xrio Browser ${newest} was passed over: its Persona library is not one this release of xrio can use: `
          )
          assert.include(ran.stderr, "laterField")
          assert.include(ran.stdout, `Installed Xrio Browser ${later}, which replaces ${older}`)
          assert.deepStrictEqual(asked, ["/releases.json", `/${newest}.tar.gz`, `/${later}.tar.gz`])
          assert.deepStrictEqual(yield* contents(), [later, defaultFile])
          close()
        }
        // With no other, it fails, having installed nothing.
        const { list } = yield* releasesHere([{ version: newest, archive: unusable }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(
          ran.stderr,
          `xrio: No other security build for ${platform} that this release of xrio runs is on the release list in place `
            + `of Xrio Browser ${older}`
        )
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Where Sessions present Personas, as the update reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "installs the next archive of a version in its own Persona schema past a rebuild of it whose library it cannot use",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(later)
        // A rebuild of the version in this release's schema, listed first, whose library holds a field it does not know.
        const { asked, list } = yield* releasesHere([
          {
            version: later,
            archive: yield* archiveOf(later, { library: (entry) => ({ ...entry, laterField: true }) }),
            build: rebuiltBuild,
            file: "rebuilt.tar.gz"
          },
          { version: later, archive }
        ])
        const { browser, currentFile, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stderr, `xrio: Xrio Browser ${later} was passed over: `)
        assert.include(ran.stdout, `Installed Xrio Browser ${later}, which replaces ${older}`)
        assert.deepStrictEqual(asked, ["/releases.json", "/rebuilt.tar.gz", `/${later}.tar.gz`])
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: later,
          build: listedBuild,
          sha256: sha256(archive),
          executable: "chrome"
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs the archive of a version in its own Persona schema where a rebuild in another is listed first", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(later)
      // A rebuild of the version in a later schema, listed first, as the list's writer puts a new build.
      const { asked, list } = yield* releasesHere([
        {
          version: later,
          archive: yield* buildOf(later, { rebuilt: true }),
          build: rebuiltBuild,
          file: "rebuilt.tar.gz",
          personaSchema: 2
        },
        { version: later, archive }
      ])
      const { browser, currentFile, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed Xrio Browser ${later}, which replaces ${older}`)
      assert.deepStrictEqual(asked, ["/releases.json", `/${later}.tar.gz`])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: later,
        build: listedBuild,
        sha256: sha256(archive),
        executable: executableName
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("installs a rebuild of the version installed, listed before its build, and keeps the rebuild once installed", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(later)
      const rebuilt = yield* buildOf(later, { rebuilt: true })
      // The list's writer puts a rebuild of a version before the build it replaces.
      const { asked, list } = yield* releasesHere([
        { version: later, archive: rebuilt, build: rebuiltBuild, file: "rebuilt.tar.gz" },
        { version: later, archive }
      ])
      const { contents, currentFile, directory, update } = yield* setUp
      yield* privateFolder(directory)
      installedBefore(directory, later, { build: listedBuild, sha256: sha256(archive) })
      const ran = yield* update(list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stdout,
        `Installed Xrio Browser ${later}, its build ${rebuiltBuild}, which replaces its build ${listedBuild}, at `
      )
      assert.deepStrictEqual(asked, ["/releases.json", "/rebuilt.tar.gz"])
      const current = JSON.parse(yield* currentFile())
      assert.strictEqual(current.build, rebuiltBuild)
      assert.strictEqual(current.sha256, sha256(rebuilt))
      // The build it replaces is kept, the rebuild beside it.
      assert.lengthOf(yield* contents(), 3)
      // Once the rebuild is the default, the build listed after it replaces nothing.
      const again = yield* update(list)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.include(again.stdout, `Xrio Browser ${later} is up to date`)
      assert.deepStrictEqual(asked, ["/releases.json", "/rebuilt.tar.gz", "/releases.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("reads a named browser's identifier from its archive's file, and installs the rebuild that replaces it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* buildOf(later)
      const rebuilt = yield* buildOf(later, { rebuilt: true })
      const { list } = yield* releasesHere([
        { version: later, archive: rebuilt, build: rebuiltBuild, file: "rebuilt.tar.gz" },
        { version: later, archive }
      ])
      for (const [named, expected] of [[listedBuild, "installed"], [rebuiltBuild, "up to date"]] as const) {
        // A build of `later` unpacked where a setting names it, with its library and the file that names its build.
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        yield* writeStandIn(join(folder, executableName), later)
        libraryIn(folder, later)
        yield* fileSystem.writeFileString(
          join(folder, "xrio-build.json"),
          JSON.stringify({ version: later, build: named })
        )
        const { update } = yield* setUp
        const ran = yield* update(list, "--browser", join(folder, executableName))
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(
          ran.stdout,
          expected === "installed"
            ? `Installed Xrio Browser ${later}, its build ${rebuiltBuild}, which replaces its build ${listedBuild}, at `
            : `Xrio Browser ${later} is up to date`,
          named
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a rebuild of the version installed in a Persona schema this release does not read, and keeps it", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(later)
      // A rebuild in a later schema, listed first, as the list's writer puts a new build.
      const { asked, list } = yield* releasesHere([
        {
          version: later,
          archive: yield* buildOf(later, { rebuilt: true }),
          build: rebuiltBuild,
          file: "rebuilt.tar.gz",
          personaSchema: 2
        },
        { version: later, archive }
      ])
      const { currentFile, directory, update } = yield* setUp
      yield* privateFolder(directory)
      installedBefore(directory, later, { build: listedBuild, sha256: sha256(archive) })
      const before = yield* currentFile()
      const ran = yield* update(list)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        `xrio: Xrio Browser ${later}, its build ${rebuiltBuild}, needs a newer release of xrio: its Persona library is `
          + "in Persona schema 2, and this release reads schema 1\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.strictEqual(yield* currentFile(), before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("compares by version alone a build whose identifier is not known or not listed, as one packed by hand", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(later)
      const { asked, list } = yield* releasesHere([
        {
          version: later,
          archive: yield* buildOf(later, { rebuilt: true }),
          build: rebuiltBuild,
          file: "rebuilt.tar.gz"
        },
        { version: later, archive }
      ])
      for (const identity of [{}, { build: passedOverBuild, sha256: sha256(archive) }]) {
        const { directory, update } = yield* setUp
        yield* privateFolder(directory)
        installedBefore(directory, later, identity)
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Xrio Browser ${later} is up to date`, JSON.stringify(identity))
      }
      assert.deepStrictEqual(asked, ["/releases.json", "/releases.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas, as the Engine reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "installs a build it runs in place of a named build whose own library it cannot use, though that one is newer",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (
          const carried of [
            // A field this release does not know, as the library of a build made for a later release may have.
            "unreadable",
            // None, though its archive's `xrio-build.json` says it is a build of Xrio Browser.
            "removed"
          ] as const
        ) {
          // A newer build, unpacked where a setting names it.
          const folder = yield* fileSystem.makeTempDirectoryScoped()
          yield* fileSystem.writeFileString(`${folder}/chrome`, browserScript(newest), { mode: 0o755 })
          yield* fileSystem.writeFileString(`${folder}/xrio-build.json`, JSON.stringify({ version: newest }))
          if (carried === "unreadable") libraryIn(folder, newest, (entry) => ({ ...entry, laterField: true }))
          const { close, list } = yield* releasesHere([{ version: later, archive: yield* buildOf(later) }])
          const { contents, update } = yield* setUp
          const ran = yield* update(list, "--browser", `${folder}/chrome`)
          assert.strictEqual(ran.code, 0, `${carried}: ${ran.stderr}`)
          assert.include(ran.stdout, `Installed Xrio Browser ${later} at `, carried)
          assert.deepStrictEqual(yield* contents(), [later, defaultFile], carried)
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("judges a named browser with neither a Persona library nor a build's file by its version, as Chrome", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // As Chrome, or a build run from its output directory, which the update does not start to tell apart.
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      yield* writeStandIn(join(folder, executableName), newest)
      const { asked, list } = yield* releasesHere([{ version: later, archive: yield* buildOf(later) }])
      const { contents, update } = yield* setUp
      const ran = yield* update(list, "--browser", join(folder, executableName))
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Xrio Browser ${newest} is up to date`)
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas, as the Engine reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "replaces a default of its major version whose Persona library this release cannot use, there before or meanwhile",
    () =>
      Effect.gen(function*() {
        for (const when of ["before", "meanwhile"] as const) {
          const { contents, currentFile, directory, update } = yield* setUp
          // As another release of this major version installs it: a newer build whose library holds a field this
          // release does not know, which the default file both releases read names.
          const installTheirs = () => installAsDefault(directory, newest, (entry) => ({ ...entry, laterField: true }))
          if (when === "before") {
            mkdirSync(directory, { mode: 0o700 })
            installTheirs()
          }
          const archive = yield* buildOf(later)
          const { close, list } = yield* releasesHere([
            { version: later, archive, ...(when === "meanwhile" ? { asked: installTheirs } : {}) }
          ])
          // Neither up to date with it nor keeping it under the lock: a build its Engine would refuse.
          const ran = yield* update(list)
          assert.strictEqual(ran.code, 0, `${when}: ${ran.stderr}`)
          assert.include(ran.stdout, `Installed Xrio Browser ${later}`, when)
          assert.strictEqual(JSON.parse(yield* currentFile()).version, later, when)
          // Its folder is kept, as an Engine of the release that installed it may run it.
          assert.deepStrictEqual(yield* contents(), [later, newest, defaultFile].toSorted(), when)
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Where Sessions present Personas, as the Engine needs the build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "refuses, before installing anything, a build whose Persona library this release cannot use",
    () =>
      Effect.gen(function*() {
        // The version this release's own library is for, and a newer one of its major version.
        for (const [version, other] of [[library, later], [later, library]] as const) {
          for (
            const [archive, why] of [
              [yield* archiveOf(version, { library: "none" }), "personas: there is no such folder"],
              // An empty one, with which its Sessions would present no Persona.
              [yield* archiveOf(version, { library: "empty" }), "personas: it holds no entries"],
              // A field this release does not know, as the library of a build made for a later release may have.
              [yield* archiveOf(version, { library: (entry) => ({ ...entry, laterField: true }) }), "laterField"],
              // A library for another version than the build's.
              [
                yield* archiveOf(version, { library: forVersion(other) }),
                `the device is for Chrome ${other}, not ${version}`
              ]
            ] as const
          ) {
            const { asked, close, list } = yield* releasesHere([{ version, archive }])
            const { browser, contents, update } = yield* setUp
            const ran = yield* update(list, "--browser", browser)
            assert.strictEqual(ran.code, notUpdated, `${version}: ${ran.stderr}`)
            assert.include(
              ran.stderr,
              `xrio: Xrio Browser ${version} was passed over: its Persona library is not one this release of xrio can `
                + "use: "
            )
            assert.include(ran.stderr, why)
            assert.include(ran.stderr, `xrio: No other security build for ${platform} that this release of xrio runs `)
            assert.deepStrictEqual(asked, ["/releases.json", `/${version}.tar.gz`])
            // Nothing of it is left: no folder, no default, no scratch.
            assert.deepStrictEqual(yield* contents(), [])
            close()
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "refuses, before downloading anything, a list unsigned, signed by another key, or changed after it was signed",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        // Another archive of the version, as one put in the place of the build signed for: its list's SHA-256 is its
        // own, and its signature the one made for the build's list.
        const changed = onWindows
          ? yield* buildOf(library, { rebuilt: true })
          : yield* archiveOf(library, { script: "#!/bin/sh\necho changed\n" })
        // Signed with the executable it is served with, so that only the archive differs from what was signed.
        const original = listText([{ version: library, archive, executable: executableName }])
        for (
          const [served, signed, why] of [
            [archive, (text: string) => text, "it is no signed release list: "],
            [
              archive,
              (text: string) => signedList(text, [makeTestKey()]),
              "its signature is refused: it is signed by no key this release of xrio trusts"
            ],
            [
              changed,
              (text: string) => ReleaseList.servedText(text, [testKey.sign(original)]),
              "its signature is refused: its signature does not verify"
            ]
          ] as const
        ) {
          const { asked, list } = yield* releasesHere([{ version: library, archive: served }], signed)
          const { browser, contents, update } = yield* setUp
          const ran = yield* update(list, "--browser", browser)
          assert.strictEqual(ran.code, notUpdated, ran.stderr)
          assert.include(ran.stderr, `xrio: The release list cannot be read: ${why}`)
          assert.deepStrictEqual(asked, ["/releases.json"])
          assert.deepStrictEqual(yield* contents(), [])
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("deletes an altered, a truncated or a longer download and keeps the build it ran", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const altered = Buffer.from(archive)
      altered[altered.length - 10] = (altered[altered.length - 10] ?? 0) ^ 0xff
      const longer = Buffer.concat([archive, Buffer.from("more")])
      for (
        const [sent, why] of [
          [altered, "its SHA-256 is not the one the list gives"],
          [
            archive.subarray(0, archive.length / 2),
            `it is ${Math.floor(archive.length / 2)} bytes long, where the list gives ${archive.length}`
          ],
          [longer, `it is longer than the ${archive.length} bytes the list gives`]
        ] as const
      ) {
        const { list, close } = yield* releasesHere([{ version: library, archive, sent }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, why)
        assert.strictEqual(
          ran.stderr,
          `xrio: Xrio Browser ${library} was not installed, and the build xrio ran is kept: ${why}\n`
        )
        assert.strictEqual(ran.stdout, "")
        // Nothing of the download is left, and no build was made current.
        assert.deepStrictEqual(yield* contents(), [])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("keeps the build it installed before when a later one fails verification", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { contents, currentFile, directory, update } = yield* setUp
      // As an update installed `older` before, in a folder of this user's alone.
      yield* privateFolder(directory)
      yield* fileSystem.makeDirectory(join(directory, older), { mode: 0o700 })
      yield* writeStandIn(join(directory, older, executableName), older)
      libraryIn(join(directory, older), older)
      yield* fileSystem.writeFileString(
        join(directory, defaultFile),
        JSON.stringify({ version: older, executable: executableName })
      )
      const archive = yield* buildOf(library)
      const { list } = yield* releasesHere([{ version: library, archive, sent: yield* buildOf(older) }])
      const ran = yield* update(list)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.include(ran.stderr, `Xrio Browser ${library} was not installed, and the build xrio ran is kept`)
      assert.deepStrictEqual(yield* contents(), [older, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), { version: older, executable: executableName })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses an archive whose executable is not where the list says, or outside its folder", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      for (
        const [executable, why] of [
          [`bin/${executableName}`, "its archive holds no executable where the list says"],
          [`../../${executableName}`, "its executable is not a path inside its archive"],
          ["./", "its executable is not a path inside its archive"]
        ] as const
      ) {
        const { list, close } = yield* releasesHere([{ version: library, archive, executable }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, executable)
        assert.include(ran.stderr, why)
        assert.notInclude((yield* contents()).join(","), defaultFile)
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("names the archive and unpacked folder it cannot show deleted, where their removal and a look both fail", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = join(yield* fileSystem.makeTempDirectoryScoped(), "browsers")
      // A build that fails once unpacked, whose executable is not where the list says.
      const archive = yield* buildOf(library)
      const { list } = yield* releasesHere([{ version: library, archive, executable: "bin/chrome" }])
      const { listUrl, runnable, usable } = yield* usableOf(list, library)
      // As on a share that stops answering while the install cleans up: each of its scratch entries, removed or looked
      // for, fails.
      const { result, lines } = yield* logged(
        BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(
          Effect.updateService(FileSystem.FileSystem, (real) =>
            FileSystem.FileSystem.of({
              ...real,
              remove: (path, options) => isScratch(path) ? Effect.fail(unreachable(path)) : real.remove(path, options),
              exists: (path) => isScratch(path) ? Effect.fail(unreachable(path)) : real.exists(path)
            })),
          Effect.provide(NodeServices.layer)
        )
      )
      assert.isTrue(Result.isFailure(result), "the build was installed")
      const warned = lines.map(({ message }) => message).filter((message) =>
        message.includes("could not be shown deleted")
      )
      assert.lengthOf(warned, 1)
      assert.match(
        warned[0] ?? "",
        /\.download-[0-9a-f]{12} and .+\.installing-[0-9a-f]{12} could not be shown deleted/u
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, which starts no script, as the bundle's executable is here.
  it.live.skipIf(onWindows)(
    "installs a macOS build's archive, running the executable the list gives inside its app bundle",
    () =>
      Effect.gen(function*() {
        // As the packing tool lays one out: the app bundle at the top, its library beside it, outside the bundle.
        const archive = yield* archiveOf(library, { macOS: true })
        const { list } = yield* releasesHere([{ version: library, archive, executable: macExecutable }])
        const { contents, currentFile, directory, update } = yield* setUp
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        const installed = `${realpathSync(directory)}/${library}/${macExecutable}`
        assert.include(ran.stdout, `Installed Xrio Browser ${library}`)
        assert.include(ran.stdout, `at ${installed}`)
        assert.deepStrictEqual(yield* contents(), [library, defaultFile])
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: library,
          build: listedBuild,
          sha256: sha256(archive),
          executable: macExecutable
        })
        // The browser xrio then starts, with no setting naming one.
        const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
          env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
        })
        assert.match(shown.stdout, new RegExp(`^browser +default +"${installed}"$`, "mu"))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs this release's first build when none is installed or named", () =>
    Effect.gen(function*() {
      const { contents, currentFile, directory, update } = yield* setUp
      const archive = yield* buildOf(library)
      const { list } = yield* releasesHere([{ version: library, archive }])
      const ran = yield* update(list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library} at ${printableLine(installedAt(directory, library))}; xrio runs it from the `
          + "next Engine that starts\n"
      )
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        build: listedBuild,
        sha256: sha256(archive),
        executable: executableName
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a list issued before one an update read on the same state directory, downloading nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // Private, as Storage makes one, since on Windows it refuses one that is not.
      const [stateDirectory, otherState] = [
        join(yield* fileSystem.makeTempDirectoryScoped(), "state"),
        join(yield* fileSystem.makeTempDirectoryScoped(), "state")
      ]
      yield* privateFolder(stateDirectory)
      yield* privateFolder(otherState)
      // Issued at 2 at first, then at 1, as an earlier list served again.
      let issuedAt = 2
      const { asked, list } = yield* releasesHere(
        [{ version: library, archive: yield* buildOf(library) }],
        (text) => signedList({ ...JSON.parse(text), issuedAt })
      )
      const { update } = yield* setUp
      const installed = yield* update(list, "--state-directory", stateDirectory)
      assert.strictEqual(installed.code, 0, installed.stderr)
      issuedAt = 1
      const refused = yield* update(list, "--state-directory", stateDirectory)
      assert.strictEqual(refused.code, notUpdated, refused.stderr)
      assert.strictEqual(
        refused.stderr,
        "xrio: The release list cannot be read: it was issued at 1970-01-01T00:00:00.001Z, before the list issued at "
          + "1970-01-01T00:00:00.002Z that was read here earlier\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`, "/releases.json"])
      // A state directory that kept no list takes it, and finds the build it names installed.
      const elsewhere = yield* update(list, "--state-directory", otherState)
      assert.strictEqual(elsewhere.code, 0, elsewhere.stderr)
      assert.include(elsewhere.stdout, `Xrio Browser ${library} is up to date`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses, downloading nothing, to update when its state directory cannot keep the lists it read", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A file where the state directory would be, in a folder as the system resolves it, as xrio names it: on Windows
      // its long name, not the short one, as `RUNNER~1`, the temporary folder's path may hold.
      const stateFile = join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "state")
      yield* fileSystem.writeFileString(stateFile, "")
      const { asked, list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const { contents, update } = yield* setUp
      const ran = yield* update(list, "--state-directory", stateFile)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      // Its path as a line writes it, a backslash before a `u` doubled, as a Windows folder's random name can give one.
      assert.strictEqual(
        ran.stderr,
        `xrio: The release lists read before cannot be read at ${printableLine(stateFile)}: it is not a folder; `
          + "--state-directory names where they are kept\n"
      )
      // In the words every command reads for its state directory's refusals.
      const reason = "it is not a folder"
      const line = storageLine(new Storage.StorageUnavailable({ path: stateFile, reason }), "ReadReleaseLists")
      assert.strictEqual(ran.stderr, `xrio: ${printableLine(line)}\n`)
      assert.deepStrictEqual(asked, [])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses, downloading nothing, to update on a state directory a newer Engine's database is on", () =>
    Effect.gen(function*() {
      // Private, as Storage makes one, since on Windows it refuses one that is not.
      const stateDirectory = join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "state")
      yield* privateFolder(stateDirectory)
      yield* migrateAsNewer(stateDirectory)
      const { asked, list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const { contents, update } = yield* setUp
      const ran = yield* update(list, "--state-directory", stateDirectory)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        `xrio: The state directory's database cannot be used: it is at version ${refusal.found}, from a newer Engine; `
          + `this one knows ${refusal.known}\n`
      )
      const reason = `it is at version ${refusal.found}, from a newer Engine; this one knows ${refusal.known}`
      const line = storageLine(new Storage.MigrationFailed({ reason }), "ReadReleaseLists")
      assert.strictEqual(ran.stderr, `xrio: ${line}\n`)
      assert.deepStrictEqual(asked, [])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses, before downloading anything, a newer build of a later major version, naming the release it needs", () =>
    Effect.gen(function*() {
      const next = `${major + 1}.0.${build}.0`
      const { asked, list } = yield* releasesHere([{ version: next, archive: yield* buildOf(next) }])
      const { browser, contents, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.include(
        ran.stderr,
        `Xrio Browser ${next} needs a newer release of xrio: it is of a later major version than this release, made for `
          + `Xrio Browser ${library}, runs`
      )
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.notInclude((yield* contents()).join(","), defaultFile)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("installs a build from its record for this platform where the list gives one for each platform", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      // Each record at a file of its own, so that the one asked for tells which record the update took.
      const { asked, list } = yield* releasesHere([
        { version: library, archive, platform: "elsewhere-x64", file: "elsewhere.tar.gz" },
        { version: library, archive }
      ])
      const { browser, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed Xrio Browser ${library}`)
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a build whose browser says another version, may not be run, or leads outside its folder", () =>
    Effect.gen(function*() {
      // On Windows the version is the one the browser says as it starts, which the line says.
      const says = [
        yield* buildOf(older),
        `its browser${onWindows ? ", started," : ""} says it is ${older}, where the list gives ${library}`
      ] as const
      for (
        const [archive, why] of onWindows
          // On Windows, which has no execute bit to take away, and where no archive here holds a link.
          ? [says]
          : [
            says,
            [yield* archiveOf(library, { mode: 0o644 }), "its executable may not be run"],
            [yield* archiveOf(library, { link: "/bin/sh" }), "its executable leads outside its folder"]
          ] as const
      ) {
        const { close, list } = yield* releasesHere([{ version: library, archive }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(
          ran.stderr,
          `Xrio Browser ${library} was not installed, and the build xrio ran is kept: ${why}`,
          ran.stderr
        )
        assert.deepStrictEqual(yield* contents(), [])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("keeps a build this release runs that another update made current meanwhile, and leaves its own", () =>
    Effect.gen(function*() {
      const { browser, contents, currentFile, directory, update } = yield* setUp
      // As another `xrio browser update` installs the same build while this one downloads.
      const meanwhile = () => {
        mkdirSync(join(directory, library), { mode: 0o700 })
        writeFileSync(join(directory, library, executableName), handBuild(library), { mode: 0o755 })
        libraryIn(join(directory, library), library)
        writeFileSync(join(directory, defaultFile), JSON.stringify({ version: library, executable: executableName }))
      }
      const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library), asked: meanwhile }])
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stdout,
        `Xrio Browser ${library}, which another install installed meanwhile`
      )
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), { version: library, executable: executableName })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "installs over a newer build this release does not run, made current meanwhile or before, and keeps its folder",
    () =>
      Effect.gen(function*() {
        for (const when of ["before", "meanwhile"] as const) {
          const { browser, contents, currentFile, directory, update } = yield* setUp
          // This release's default naming `beyond`, which this release does not run, as one written by hand.
          if (when === "before") {
            yield* privateFolder(directory)
            installAsDefault(directory)
          }
          const archive = yield* buildOf(library)
          const { close, list } = yield* releasesHere([
            {
              version: library,
              archive,
              ...(when === "meanwhile"
                ? { asked: () => installAsDefault(directory) }
                : {})
            }
          ])
          const ran = yield* update(list, "--browser", browser)
          assert.strictEqual(ran.code, 0, `${when}: ${ran.stderr}`)
          assert.include(ran.stdout, `Installed Xrio Browser ${library}`, when)
          assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
            version: library,
            build: listedBuild,
            sha256: sha256(archive),
            executable: executableName
          }, when)
          assert.deepStrictEqual(yield* contents(), [library, beyond, defaultFile].toSorted(), when)
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs this release's default beside another release's or another platform's, leaving each as it was", () =>
    Effect.gen(function*() {
      // Another release, made for a build of a later major version, which this release runs on no platform; and this
      // release on another platform, as a machine of another processor, whose download is another build of `library`.
      const others = [
        { runs: { madeFor: beyond, personaSchema: 1 }, platform, version: beyond },
        { runs: releaseRuns, platform: platform === "linux-x64" ? "linux-arm64" : "linux-x64", version: library }
      ]
      for (const other of others) {
        const { contents, currentFile, directory, update } = yield* setUp
        const otherFile = BrowserBuilds.currentName(other.runs, other.platform) ?? assert.fail("no file for the other")
        // Its build, in a folder of its own, and its default, as its own update installed them.
        const folder = `${other.version}-other`
        const otherDefault = JSON.stringify({ version: other.version, folder, executable: executableName })
        yield* privateFolder(directory)
        mkdirSync(join(directory, folder), { mode: 0o700 })
        writeFileSync(join(directory, folder, executableName), handBuild(other.version), { mode: 0o755 })
        libraryIn(join(directory, folder), other.version)
        writeFileSync(join(directory, otherFile), otherDefault)
        const archive = yield* buildOf(library)
        const { close, list } = yield* releasesHere([{ version: library, archive }])
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Installed Xrio Browser ${library} at`)
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: library,
          build: listedBuild,
          sha256: sha256(archive),
          executable: executableName
        })
        assert.deepStrictEqual(yield* contents(), [library, folder, defaultFile, otherFile].toSorted())
        // Each still runs its own build by default.
        assert.strictEqual(readFileSync(join(directory, otherFile), "utf8"), otherDefault)
        const own = yield* BrowserBuilds.current(directory, releaseRuns)
        const its = yield* BrowserBuilds.current(directory, other.runs, other.platform)
        assert.strictEqual(Option.getOrThrow(own).executablePath, installedAt(directory, library))
        assert.strictEqual(Option.getOrThrow(its).executablePath, installedAt(directory, folder))
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // On Linux alone, where tar unpacks an xz archive with the xz command.
  it.live.skipIf(process.platform !== "linux")(
    "stops before downloading where xz cannot run, and says it kept the browser a setting names",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { asked, list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* withVariable(
          "PATH",
          yield* fileSystem.makeTempDirectoryScoped(),
          update(list, "--browser", browser)
        )
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.strictEqual(
          ran.stderr,
          `xrio: Xrio Browser ${library} was not installed, and the build xrio ran is kept: ${BrowserBuilds.xzMissing}\n`
        )
        assert.deepStrictEqual(asked, ["/releases.json"])
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("refuses, with code 2, a named browser that does not say its version, before asking for anything", () =>
    Effect.gen(function*() {
      const { contents, directory, update } = yield* setUp
      const { asked, list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const missing = join(`${directory}-missing`, executableName)
      const ran = yield* update(list, "--browser", missing)
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.strictEqual(ran.stderr, `xrio: The browser ${printableLine(missing)} does not say its version\n`)
      assert.deepStrictEqual(asked, [])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("replaces a default this release is not made for with a build it is, or says the list has none", () =>
    Effect.gen(function*() {
      // A build of a later major version that this release's own default names, as one written by hand, which this
      // release runs on no platform: with no browser named, the update compares the list with it.
      {
        const { contents, currentFile, directory, update } = yield* setUp
        yield* privateFolder(directory)
        installAsDefault(directory)
        const archive = yield* buildOf(library)
        const { close, list } = yield* releasesHere([{ version: library, archive }])
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Installed Xrio Browser ${library}, which replaces ${beyond}`)
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: library,
          build: listedBuild,
          sha256: sha256(archive),
          executable: executableName
        })
        assert.deepStrictEqual(yield* contents(), [library, beyond, defaultFile].toSorted())
        close()
      }
      for (const installed of [true, false]) {
        const { contents, directory, update } = yield* setUp
        if (installed) {
          yield* privateFolder(directory)
          installAsDefault(directory)
        }
        // With none installed, a list with no build for this platform, since one this release is not made for would
        // be refused as needing its own release.
        const { asked, close, list } = yield* releasesHere(
          installed ? [{ version: beyond, archive: yield* buildOf(beyond) }] : []
        )
        const ran = yield* update(list)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.strictEqual(
          ran.stderr,
          `xrio: ${
            installed
              ? `Xrio Browser ${beyond} is not a build this release of xrio is made for`
              : "No build of Xrio Browser is installed for this release of xrio"
          }, and the release list names no security build for ${platform} that it is made for\n`
        )
        assert.deepStrictEqual(asked, ["/releases.json"])
        assert.deepStrictEqual(yield* contents(), installed ? [beyond, defaultFile].toSorted() : [])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a build of an earlier major version than this release runs, naming the release it needs", () =>
    Effect.gen(function*() {
      const { contents, directory, update } = yield* setUp
      const earliest = `${major - 2}.0.${build}.0`
      const earlier = `${major - 1}.0.${build}.0`
      const browser = `${directory}-earliest-${executableName}`
      yield* writeStandIn(browser, earliest)
      const { asked, list } = yield* releasesHere([{ version: earlier, archive: yield* buildOf(earlier) }])
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        `xrio: Xrio Browser ${earlier} needs an earlier release of xrio: it is of an earlier major version than this `
          + `release, made for Xrio Browser ${library}, runs\n`
      )
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("deletes the build's folder when the switch to it fails, and keeps what xrio ran", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, contents, directory, update } = yield* setUp
      // A folder where the default file would be, which no rename can replace.
      yield* privateFolder(directory)
      yield* fileSystem.makeDirectory(join(directory, defaultFile, "held"), { recursive: true })
      const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.include(ran.stderr, `Xrio Browser ${library} was not installed, and the build xrio ran is kept`)
      assert.deepStrictEqual(yield* contents(), [defaultFile])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it("marks a lock with where its process id can be looked for: this kernel's boot and PID namespace, on Linux alone", () => {
    if (process.platform !== "linux") {
      assert.isUndefined(place)
      return
    }
    // Neither alone: every host's first PID namespace has one inode, and every container on a kernel its boot.
    // Where a sandbox's /proc gives either not, lockPlace gives none, as it does off Linux.
    const boot = readOrNone(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim())
    const namespace = readOrNone(() => readlinkSync("/proc/self/ns/pid"))
    if (boot === undefined || boot === "" || namespace === undefined || namespace === "") {
      assert.isUndefined(place)
      return
    }
    assert.strictEqual(place, `${boot} ${namespace}`)
  })

  // Only where a lock's process can be looked for, as on Linux; elsewhere no lock is taken over.
  it.live.skipIf(place === undefined)(
    "takes over the lock of an update whose process has ended, and lets it go",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { browser, contents, directory, update } = yield* setUp
        const ended = spawnSync("true").pid
        yield* fileSystem.makeDirectory(directory, { mode: 0o700 })
        yield* fileSystem.writeFileString(`${directory}/.lock`, `${ended}\n${place}\n`)
        const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs through a browser directory given by a link, into the folder it leads to, and on Windows refuses one", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, contents, directory, update } = yield* setUp
      // On Windows a junction, the link to a folder any user may make, to a folder private by its access list.
      const real = join(yield* fileSystem.makeTempDirectoryScoped(), "real")
      yield* privateFolder(real)
      if (onWindows) symlinkSync(real, directory, "junction")
      else yield* fileSystem.symlink(real, directory)
      const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const ran = yield* update(list, "--browser", browser)
      if (onWindows) {
        // Refused there, as every path setting's door refuses a link or a junction where a folder of xrio's own is.
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.include(ran.stderr, "--browser-directory cannot be used: it is a link or a junction")
        assert.deepStrictEqual(readdirSync(real), [])
        return
      }
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `at ${printableLine(installedAt(real, library))}`)
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, where a mode gives other users no write: a grant in the access list does, which the browser
  // directory's own files on Windows are refused by.
  it.live.skipIf(onWindows)(
    "refuses a browser directory other users may write in, and runs nothing from it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* setUp
        yield* fileSystem.makeDirectory(`${directory}/${library}`, { recursive: true })
        yield* fileSystem.writeFileString(`${directory}/${library}/chrome`, browserScript(library), { mode: 0o755 })
        libraryIn(`${directory}/${library}`, library)
        yield* fileSystem.writeFileString(
          `${directory}/${defaultFile}`,
          JSON.stringify({ version: library, executable: "chrome" })
        )
        yield* fileSystem.chmod(directory, 0o777)
        const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
          env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
        })
        assert.strictEqual(shown.code, usageError)
        assert.include(shown.stderr, "cannot be used: other users may write in it")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("refuses a download a list elsewhere names on this machine over plain http, before asking for it", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const { asked, list } = yield* releasesHere([{
        version: library,
        archive,
        url: "http://127.0.0.2:9/build.tar.gz"
      }])
      const { browser, update } = yield* setUp
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, notUpdated, ran.stderr)
      assert.include(ran.stderr, "Expected no URL of another host to lead to plain http on this machine")
      assert.deepStrictEqual(asked, ["/releases.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("gives the browser it asks and tar none of xrio's own environment", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // Made before the variables are set, with the test's own tar. On Windows the system's own `tar.exe`, libarchive's,
      // reads no `TAR_OPTIONS`, so there the case shows only the browser's environment.
      const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      // Set in this process's own environment, which a child inherits unless it is given one of its own.
      const before = { proxy: process.env["XRIO_PROXY"], tar: process.env["TAR_OPTIONS"] }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const [name, value] of [["XRIO_PROXY", before.proxy], ["TAR_OPTIONS", before.tar]] as const) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
          }
        })
      )
      process.env["XRIO_PROXY"] = "http://user-session-1:secret@proxy.test:8080"
      process.env["TAR_OPTIONS"] = "--no-such-option"
      const { browser, update } = yield* setUp
      // A stand-in that says its version only when it is not given the proxy's credentials: on Windows a program of
      // its own, which ends at once where it is given them.
      const stripped = join(dirname(browser), `stripped-${basename(browser)}`)
      if (onWindows) {
        yield* windowsProgram(stripped, `if (process.env.XRIO_PROXY) process.exit(1)\n${windowsBrowserScript(older)}`)
      } else {
        yield* fileSystem.writeFileString(
          stripped,
          `#!/bin/sh\n[ -z "$XRIO_PROXY" ] && echo "Chromium ${older}"\n`,
          { mode: 0o755 }
        )
      }
      const ran = yield* update(list, "--browser", stripped)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed Xrio Browser ${library}, which replaces ${older}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("installs a build this release runs over a browser of an earlier major version", () =>
    Effect.gen(function*() {
      const { contents, directory, update } = yield* setUp
      const earlier = `${major - 1}.0.${build}.0`
      const browser = `${directory}-earlier-${executableName}`
      yield* writeStandIn(browser, earlier)
      const { list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed Xrio Browser ${library}, which replaces ${earlier}`)
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("compares the list with the browser a setting names, and downloads nothing it has installed already", () =>
    Effect.gen(function*() {
      const { browser, directory, update } = yield* setUp
      const archive = yield* buildOf(library)
      // Installed first, with no browser named.
      const first = yield* releasesHere([{ version: library, archive }])
      assert.strictEqual((yield* update(first.list, "--browser", browser)).code, 0)
      const { asked, list } = yield* releasesHere([{ version: library, archive }])
      const ran = yield* update(list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library} is installed already, at ${printableLine(installedAt(directory, library))}; --browser `
          + "still names the browser xrio runs, which wins over it\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, whose file names may hold no `:` or `?`.
  it.live.skipIf(onWindows)(
    "names a config file whose path holds a URL without its secrets, in what it says it installed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { browser, update } = yield* setUp
        const archive = yield* buildOf(library)
        const first = yield* releasesHere([{ version: library, archive }])
        assert.strictEqual((yield* update(first.list, "--browser", browser)).code, 0)
        // The browser named by a config file in a folder whose name holds a URL with its user info and query.
        const folder = `${yield* fileSystem
          .makeTempDirectoryScoped()}/https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821`
        yield* fileSystem.makeDirectory(folder, { recursive: true })
        yield* fileSystem.writeFileString(`${folder}/xrio.yaml`, `browser: ${JSON.stringify(browser)}\n`)
        const { list } = yield* releasesHere([{ version: library, archive }])
        const ran = yield* update(list, "--config", `${folder}/xrio.yaml`)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Xrio Browser ${library} is installed already`)
        assert.include(ran.stdout, "https://shop.example/p")
        for (const secret of ["reader", "PASSWORDSECRET2207", "QUERYSECRET4821"]) assert.notInclude(ran.stdout, secret)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, whose file names may hold no `:`.
  it.live.skipIf(onWindows)(
    "names a browser directory whose path holds a URL without its user info, in what it says it installed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { browser } = yield* setUp
        const archive = yield* buildOf(library)
        const scratch = yield* fileSystem.makeTempDirectoryScoped()
        // The system resolves the folder as `https:/reader:…@shop.example/p`, one slash after the scheme, and an
        // `sftp://` one as `sftp:/`.
        for (const scheme of ["https", "sftp"]) {
          const directory = `${scratch}/${scheme}://reader:PASSWORDSECRET2207@shop.example/p`
          // Once to install the build over the older browser named, once to find it installed already.
          for (const expected of ["Installed Xrio Browser", "is installed already"]) {
            const { list } = yield* releasesHere([{ version: library, archive }])
            const ran = yield* xrio(
              ["browser", "update", "--release-list", list, "--browser-directory", directory, "--browser", browser],
              { env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase } }
            )
            assert.strictEqual(ran.code, 0, ran.stderr)
            assert.include(ran.stdout, expected, scheme)
            assert.include(ran.stdout, "shop.example/p", scheme)
            for (const secret of ["reader", "PASSWORDSECRET2207"]) {
              assert.notInclude(ran.stdout + ran.stderr, secret, scheme)
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, where a browser's version is the one it says as it starts: one that says it and stops there is the
  // one there that does not say it.
  it.live.skipIf(onWindows)(
    "refuses a build that says its version and does not start as the Engine starts it, and keeps none of it",
    () =>
      Effect.gen(function*() {
        const archive = yield* archiveOf(library, { script: versionScript(library) })
        const { list } = yield* releasesHere([{ version: library, archive }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(ran.stderr, "its browser does not start as the Engine starts it")
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // As root, who may remove a folder's entries whatever its mode, the case would pass without the cleanup it checks;
  // not on Windows, where a folder's mode keeps no entry from being removed.
  it.live.skipIf(process.getuid?.() === 0 || onWindows)(
    "keeps none of a build it refuses whose archive holds a folder its user may not write in",
    () =>
      Effect.gen(function*() {
        const archive = yield* archiveOf(library, { script: versionScript(library), readOnlyFolder: true })
        const { list } = yield* releasesHere([{ version: library, archive }])
        const { browser, contents, update } = yield* setUp
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(ran.stderr, "its browser does not start as the Engine starts it")
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, where a mode gives other users no write: a grant in the access list does.
  it.live.skipIf(onWindows)(
    "refuses, with a browser named, a browser directory other users may write in, and changes nothing of it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { browser, directory, update } = yield* setUp
        yield* fileSystem.makeDirectory(directory)
        yield* fileSystem.chmod(directory, 0o777)
        const { asked, list } = yield* releasesHere([{ version: library, archive: yield* buildOf(library) }])
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(ran.stderr, "cannot hold builds: other users may write in it")
        assert.strictEqual((yield* fileSystem.stat(directory)).mode & 0o777, 0o777)
        assert.deepStrictEqual(asked, ["/releases.json"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "refuses a build this release does not run over a browser of an earlier major version, by what this release runs",
    () =>
      Effect.gen(function*() {
        const { contents, directory, update } = yield* setUp
        const earlier = `${major - 1}.0.${build}.0`
        const browser = `${directory}-earlier-${executableName}`
        yield* writeStandIn(browser, earlier)
        // Only a build of a later major version, which this release does not run.
        const { asked, list } = yield* releasesHere([{ version: beyond, archive: yield* buildOf(beyond) }])
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(
          ran.stderr,
          `Xrio Browser ${beyond} needs a newer release of xrio: it is of a later major version than this release, `
            + `made for Xrio Browser ${library}, runs`
        )
        assert.deepStrictEqual(asked, ["/releases.json"])
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, which has no execute bit to take away.
  it.live.skipIf(onWindows)(
    "replaces an installed build that cannot be run rather than take it as installed already",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { browser, currentFile, directory, update } = yield* setUp
        const archive = yield* buildOf(library)
        const first = yield* releasesHere([{ version: library, archive }])
        assert.strictEqual((yield* update(first.list, "--browser", browser)).code, 0)
        // As though its executable lost the right to be run.
        yield* fileSystem.chmod(`${directory}/${library}/chrome`, 0o644)
        const { asked, list } = yield* releasesHere([{ version: library, archive }])
        const ran = yield* update(list, "--browser", browser)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.include(ran.stdout, `Installed Xrio Browser ${library}, which replaces ${older}`)
        assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
        // The folder it replaces is kept, as an Engine may still run from it; the new copy is a folder of its own.
        assert.strictEqual((yield* fileSystem.stat(`${directory}/${library}/chrome`)).mode & 0o777, 0o644)
        const named = JSON.parse(yield* currentFile())
        assert.strictEqual(named.version, library)
        assert.notStrictEqual(named.folder, library)
        assert.strictEqual((yield* fileSystem.stat(`${directory}/${named.folder}/chrome`)).mode & 0o100, 0o100)
        assert.include(ran.stdout, `${realpathSync(directory)}/${named.folder}/chrome`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

// On Windows alone, where a line names a path whole though it reads as a URL, as a `#` in it would end the URL's path
// (`heldPath`); off Windows the line is cleaned as one text. On the live clock, as the Windows programs the case makes
// have time limits.
describe.runIf(onWindows)("a browser directory holding a `#` on Windows", { timeout: caseLimit }, () => {
  beforeEach(ownLocalAppData)

  it.live("installs the pinned build and updates to a build, its executable in a folder, naming each path whole", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const scratch = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      // A line names a path whole only where it holds nothing else a URL could read, as an `@`, so the temporary
      // folder's own path must hold none for the case to show it.
      assert.notMatch(scratch, /[@?]/u, "the temporary folder's path holds an `@` or a `?`: run with another TEMP")
      // The executable in a folder of the archive, as the list gives it.
      const archive = yield* Effect.scoped(
        windowsArchiveOf(library, "answers", undefined, undefined, { folder: "bin" })
      )
      const { list } = yield* releases([{
        version: library,
        archive,
        executable: "bin/chrome.exe",
        build: pinnedBuild
      }])
      const nested = join("bin", "chrome.exe")
      // `xrio browser install`, in a browser directory within a folder whose name holds a `#`.
      const installs = join(scratch, "pinned#1", "browsers")
      mkdirSync(dirname(installs))
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      // With the cases' own location database, so that one the environment names is not read.
      const installed = yield* xrio(["browser", "install", "--release-list", list, "--browser-directory", installs], {
        env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase },
        pinFile: pin
      })
      assert.strictEqual(installed.code, 0, installed.stderr)
      assert.strictEqual(
        installed.stdout,
        `Installed Xrio Browser ${library}, the build this release pins, at ${
          printableLine(installedAt(installs, library, nested))
        }; xrio runs it from the next Engine that starts\n`
      )
      // `xrio browser update`, in another such directory.
      const updates = join(scratch, "update#2", "browsers")
      mkdirSync(dirname(updates))
      const updated = yield* xrio(["browser", "update", "--release-list", list, "--browser-directory", updates], {
        env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
      })
      assert.strictEqual(updated.code, 0, updated.stderr)
      assert.strictEqual(
        updated.stdout,
        `Installed Xrio Browser ${library} at ${
          printableLine(installedAt(updates, library, nested))
        }; xrio runs it from the next Engine that starts\n`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** A test's location database built at `epoch`, and the file a release gives of it, compressed with gzip. */
const databaseOf = (epoch = buildEpoch) => {
  const bytes = Buffer.from(maxMindDb([], { buildEpoch: epoch }))
  return { bytes, packed: gzipSync(bytes) }
}

/** A day of seconds, which a test's database is built earlier or later by. */
const day = 86_400

/**
 * A home folder of the test's own, with no location database named, and
 * `xrio browser update` run against `list` there, so that the database's
 * default place is in it (`defaultDatabaseIn`), as `file`; `files` gives
 * what that place's folder holds.
 */
const databaseSetUp = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
  const directory = `${home}/browsers`
  const file = defaultDatabaseIn(home)
  const update = (list: string, ...extra: ReadonlyArray<string>) =>
    xrio(["browser", "update", "--release-list", list, "--browser-directory", directory, ...extra], {
      env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: undefined, XDG_CACHE_HOME: undefined },
      place: { workingDirectory: home, platform: process.platform, home }
    })
  const files = () =>
    fileSystem.exists(dirname(file)).pipe(
      Effect.flatMap((there) => there ? fileSystem.readDirectory(dirname(file)) : Effect.succeed([])),
      Effect.map((names) => names.toSorted())
    )
  const writeOnDisk = (bytes: Uint8Array) =>
    Effect.andThen(
      fileSystem.makeDirectory(dirname(file), { recursive: true, mode: 0o700 }),
      fileSystem.writeFile(file, bytes)
    )
  return { home, directory, file, update, files, writeOnDisk }
})

/** The line `xrio browser update` says once it has installed `version` in `directory` for no older browser. */
const installedLine = (directory: string, version: string) =>
  `Installed Xrio Browser ${version} at ${directory}/${version}/chrome; xrio runs it from the next Engine that starts\n`

/** The requests among `asked` for the location database's file. */
const databaseAsks = (asked: ReadonlyArray<string>) => asked.filter((path) => path === "/dbip-city-lite.mmdb.gz")

describe.skipIf(process.platform === "win32")("xrio browser update's location database", () => {
  it.effect("fetches the release's database where none is, verified, and finds it as new the next time", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed }
      }])
      const { directory, file, files, update } = yield* databaseSetUp
      const ran = yield* update(list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        installedLine(directory, library)
          + `Installed the location database of Xrio Browser ${library}'s release, built 2025-10-04, at ${file}\n`
      )
      assert.strictEqual(ran.stderr, "")
      // Unpacked, with its record, and nothing of the download left beside it.
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.deepStrictEqual(yield* files(), [".dbip-city-lite.mmdb.json", "dbip-city-lite.mmdb"])
      const again = yield* update(list)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.strictEqual(
        again.stdout,
        `Xrio Browser ${library} is up to date: the release list names no newer security build for ${platform} that `
          + `this release runs\nThe location database at ${file}, built 2025-10-04, is as new as the one of Xrio `
          + `Browser ${library}'s release\n`
      )
      assert.strictEqual(databaseAsks(asked).length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // On Linux alone, where tar unpacks an xz archive with the xz command.
  it.effect.skipIf(process.platform !== "linux")(
    "fetches no database, not even the kept build's, where xz cannot run",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // The list gives each build a database of its own, the older one's among them, which none is here.
        const { asked, list } = yield* releases([
          {
            version: older,
            archive: yield* archiveOf(older),
            database: {
              packed: databaseOf(buildEpoch - day).packed,
              buildEpoch: buildEpoch - day,
              file: "older.mmdb.gz"
            }
          },
          { version: library, archive: yield* archiveOf(library), database: { packed: databaseOf().packed } }
        ])
        const { directory, file, update } = yield* databaseSetUp
        installedBefore(directory, older, { build: listedBuild, sha256: "a".repeat(64) })
        const ran = yield* withVariable("PATH", yield* fileSystem.makeTempDirectoryScoped(), update(list))
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.strictEqual(
          ran.stderr,
          `xrio: Xrio Browser ${library} was not installed, and the build xrio ran is kept: ${BrowserBuilds.xzMissing}\n`
        )
        assert.strictEqual(ran.stdout, "")
        assert.deepStrictEqual(asked, ["/releases.json"])
        assert.isFalse(yield* fileSystem.exists(file))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("fetches no database where another install made another build the default after this update's", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // The list gives each build a database of its own.
      const { asked, list } = yield* releases([
        {
          version: older,
          archive: yield* archiveOf(older),
          database: { packed: databaseOf(buildEpoch - day).packed, buildEpoch: buildEpoch - day, file: "older.mmdb.gz" }
        },
        { version: library, archive: yield* archiveOf(library), database: { packed: databaseOf().packed } }
      ])
      const { directory, file, home } = yield* databaseSetUp
      installedBefore(directory, older, { build: listedBuild, sha256: "a".repeat(64) })
      // The default file as it names the older build, which another install writes again.
      const olderDefault = yield* fileSystem.readFileString(`${directory}/${defaultFile}`)
      // Once the update has made its build the default, another install makes the older one the default again,
      // before the database's step reads which build is.
      const ran = yield* xrio(["browser", "update", "--release-list", list, "--browser-directory", directory], {
        env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: undefined, XDG_CACHE_HOME: undefined },
        place: { workingDirectory: home, platform: process.platform, home },
        fileSystem: (live) => ({
          rename: (from, to) =>
            to.endsWith(`/${defaultFile}`)
              ? Effect.andThen(live.rename(from, to), live.writeFileString(to, olderDefault))
              : live.rename(from, to)
        })
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library}, which replaces ${older}, at ${directory}/${library}/chrome; xrio runs it `
          + "from the next Engine that starts\n"
      )
      assert.strictEqual(
        ran.stderr,
        `xrio: The location database was not fetched: another install made Xrio Browser ${older} the default `
          + "meanwhile, in place of the build this update installed\n"
      )
      // Neither build's database: the older build's is that other install's to fetch.
      assert.deepStrictEqual(asked.filter((path) => path.endsWith(".mmdb.gz")), [])
      assert.isFalse(yield* fileSystem.exists(file))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("replaces an older database and one the Engine cannot open, and keeps a newer one, downloading nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const archive = yield* archiveOf(library)
      for (
        const [onDisk, replaced] of [
          [databaseOf(buildEpoch - day).bytes, true],
          [new TextEncoder().encode("not a database"), true],
          [databaseOf(buildEpoch + day).bytes, false]
        ] as const
      ) {
        const { asked, close, list } = yield* releases([{ version: library, archive, database: { packed } }])
        const { file, files, update, writeOnDisk } = yield* databaseSetUp
        yield* writeOnDisk(onDisk)
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        if (replaced) {
          assert.include(ran.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
          assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
          assert.strictEqual(databaseAsks(asked).length, 1)
        } else {
          assert.include(ran.stdout, `The location database at ${file}, built 2025-10-05, is as new as the one of`)
          assert.deepStrictEqual(yield* fileSystem.readFile(file), onDisk)
          assert.deepStrictEqual(databaseAsks(asked), [])
        }
        assert.deepStrictEqual(
          yield* files(),
          replaced ? [".dbip-city-lite.mmdb.json", "dbip-city-lite.mmdb"] : ["dbip-city-lite.mmdb"]
        )
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("replaces a link at the database's default place, and keeps the file it led to as it was", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed }
      }])
      const { file, home, update } = yield* databaseSetUp
      // An older database kept elsewhere, which the default place is a link to.
      const olderDatabase = databaseOf(buildEpoch - day).bytes
      const kept = `${home}/kept.mmdb`
      yield* fileSystem.writeFile(kept, olderDatabase)
      yield* fileSystem.makeDirectory(dirname(file), { recursive: true, mode: 0o700 })
      yield* fileSystem.symlink(kept, file)
      const ran = yield* update(list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
      assert.strictEqual(databaseAsks(asked).length, 1)
      // The default place holds the release's database as a file of its own, and the file the link led to is as
      // it was: the update writes the place the setting names, not what a link there leads to.
      assert.isTrue(Option.isNone(yield* fileSystem.readLink(file).pipe(Effect.option)))
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.deepStrictEqual(yield* fileSystem.readFile(kept), olderDatabase)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the database there when a download fails its checks, or holds another than the list says", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const altered = Buffer.from(packed)
      altered[altered.length - 10] = (altered[altered.length - 10] ?? 0) ^ 0xff
      const notGzip = Buffer.from("not gzip")
      const notDatabase = gzipSync("not a database")
      const archive = yield* archiveOf(library)
      const old = databaseOf(buildEpoch - day).bytes
      for (
        const [database, why] of [
          [{ packed, sent: altered }, "its SHA-256 is not the one the list gives"],
          [
            { packed, sent: packed.subarray(0, 10) },
            `it is 10 bytes long, where the list gives ${packed.length}`
          ],
          [{ packed: notGzip }, "it is no gzip file that can be unpacked: "],
          [{ packed: notDatabase }, "it holds no database the Engine opens: not a MaxMind DB file"],
          [
            { packed, buildEpoch: buildEpoch + 1 },
            `its metadata gives a build time of ${buildEpoch}, where the list gives ${buildEpoch + 1}`
          ]
        ] as const
      ) {
        const { close, list } = yield* releases([{ version: library, archive, database }])
        const { directory, file, files, update, writeOnDisk } = yield* databaseSetUp
        yield* writeOnDisk(old)
        const ran = yield* update(list)
        assert.strictEqual(ran.code, databaseNotFetched, why)
        // The browser's outcome stands, said before the database's.
        assert.strictEqual(ran.stdout, installedLine(directory, library))
        assert.include(ran.stderr, `xrio: The location database was not fetched, and ${file} is as it was: ${why}`)
        assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
        assert.deepStrictEqual(yield* files(), ["dbip-city-lite.mmdb"])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails, the browser installed, where the list gives the build no database it can use", () =>
    Effect.gen(function*() {
      const archive = yield* archiveOf(library)
      const { packed } = databaseOf()
      const entry = { url: "dbip-city-lite.mmdb.gz", sha256: sha256(packed), size: packed.length, buildEpoch }
      for (
        const [database, why] of [
          [undefined, "the release list gives its build no location database"],
          [{ packed, entry: { ...entry, size: "many" } }, "its location database cannot be read: "],
          [
            { packed, entry: { ...entry, url: "ftp://releases.test/dbip-city-lite.mmdb.gz" } },
            "its location database's URL cannot be used: Expected an https URL"
          ]
        ] as const
      ) {
        const { asked, close, list } = yield* releases([{
          version: library,
          archive,
          ...(database === undefined ? {} : { database })
        }])
        const { directory, files, update } = yield* databaseSetUp
        const ran = yield* update(list)
        assert.strictEqual(ran.code, databaseNotFetched, why)
        assert.strictEqual(ran.stdout, installedLine(directory, library))
        assert.include(ran.stderr, why)
        assert.deepStrictEqual(databaseAsks(asked), [])
        assert.deepStrictEqual(yield* files(), [])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("replaces a database of the release's build time that was cut short since it put it there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed }
      }])
      const { file, update } = yield* databaseSetUp
      assert.strictEqual((yield* update(list)).code, 0)
      // One byte short, its metadata still read, and its build time the release's.
      yield* fileSystem.writeFile(file, bytes.subarray(0, bytes.length - 1))
      const again = yield* update(list)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.include(again.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.strictEqual(databaseAsks(asked).length, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps a newer database another update put in place while it downloaded, and replaces an older one", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const archive = yield* archiveOf(library)
      for (
        const [meanwhile, kept] of [[databaseOf(buildEpoch + day).bytes, true], [
          databaseOf(buildEpoch - day).bytes,
          false
        ]] as const
      ) {
        const { file, files, update } = yield* databaseSetUp
        // Put in place as the database is asked for, after this update found none there.
        const asked = () => writeFileSync(file, meanwhile)
        const { close, list } = yield* releases([{ version: library, archive, database: { packed, asked } }])
        yield* fileSystem.makeDirectory(dirname(file), { recursive: true, mode: 0o700 })
        const ran = yield* update(list)
        assert.strictEqual(ran.code, 0, ran.stderr)
        if (kept) {
          assert.include(ran.stdout, `The location database at ${file}, built 2025-10-05, is as new as the one of`)
          assert.deepStrictEqual(yield* fileSystem.readFile(file), meanwhile)
        } else {
          assert.include(ran.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
          assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
        }
        // Nothing of this update's own is left, its lock among it.
        assert.deepStrictEqual(
          yield* files(),
          kept ? ["dbip-city-lite.mmdb"] : [".dbip-city-lite.mmdb.json", "dbip-city-lite.mmdb"]
        )
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("makes the database's folder private", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library), database: { packed } }])
      const { file, update } = yield* databaseSetUp
      yield* fileSystem.makeDirectory(dirname(file), { recursive: true })
      yield* fileSystem.chmod(dirname(file), 0o755)
      const ran = yield* update(list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual((yield* fileSystem.stat(dirname(file))).mode & 0o777, 0o700)
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a database's folder other users may write in, and changes nothing of it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      // Open to every account, and to its group, as a folder made under a umask of 002 is.
      for (const mode of [0o777, 0o775]) {
        const { asked, close, list } = yield* releases([{ version: library, archive, database: { packed } }])
        const { directory, file, files, update, writeOnDisk } = yield* databaseSetUp
        const old = databaseOf(buildEpoch - day).bytes
        yield* writeOnDisk(old)
        yield* fileSystem.chmod(dirname(file), mode)
        const ran = yield* update(list)
        assert.strictEqual(ran.code, databaseNotFetched, ran.stderr)
        assert.strictEqual(ran.stdout, installedLine(directory, library))
        assert.include(
          ran.stderr,
          `xrio: The location database was not fetched, and ${file} is as it was: its folder ${
            dirname(file)
          } cannot hold it: other users may write in it`
        )
        assert.deepStrictEqual(databaseAsks(asked), [])
        assert.strictEqual((yield* fileSystem.stat(dirname(file))).mode & 0o777, mode)
        assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
        assert.deepStrictEqual(yield* files(), ["dbip-city-lite.mmdb"])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("replaces a newer database it put there that was cut short since, whatever its build time", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* archiveOf(library)
      const newer = databaseOf(buildEpoch + day)
      const { bytes, packed } = databaseOf()
      const { file, update } = yield* databaseSetUp
      const first = yield* releases([{
        version: library,
        archive,
        database: { packed: newer.packed, buildEpoch: buildEpoch + day }
      }])
      assert.strictEqual((yield* update(first.list)).code, 0)
      yield* fileSystem.writeFile(file, newer.bytes.subarray(0, newer.bytes.length - 1))
      const second = yield* releases([{ version: library, archive, database: { packed } }])
      const ran = yield* update(second.list)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stdout,
        `Installed the location database of Xrio Browser ${library}'s release, built 2025-10-04`
      )
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the database there, as it says, when its record cannot be put in place", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library), database: { packed } }])
      const { file, update, writeOnDisk } = yield* databaseSetUp
      const old = databaseOf(buildEpoch - day).bytes
      yield* writeOnDisk(old)
      // A folder holding a file where the record goes, which no rename of a file replaces.
      yield* fileSystem.makeDirectory(`${dirname(file)}/.dbip-city-lite.mmdb.json`)
      yield* fileSystem.writeFileString(`${dirname(file)}/.dbip-city-lite.mmdb.json/kept`, "")
      const ran = yield* update(list)
      assert.strictEqual(ran.code, databaseNotFetched, ran.stderr)
      assert.include(ran.stderr, `xrio: The location database was not fetched, and ${file} is as it was: `)
      assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fetches the database of the default build a setting names as the browser", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library), database: { packed } }])
      const { directory, file, update } = yield* databaseSetUp
      assert.strictEqual((yield* update(list)).code, 0)
      yield* fileSystem.remove(file)
      // The default build's executable, named, which this update finds up to date and installs nothing for.
      const ran = yield* update(list, "--browser", `${directory}/${library}/chrome`)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "fetches the kept build's database where the newest build needs a newer release of xrio",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { bytes, packed } = databaseOf()
        const archive = yield* archiveOf(library)
        const { file, update } = yield* databaseSetUp
        const first = yield* releases([{ version: library, archive, database: { packed } }])
        assert.strictEqual((yield* update(first.list)).code, 0)
        yield* fileSystem.remove(file)
        const second = yield* releases([
          { version: library, archive, database: { packed } },
          { version: beyond, archive: yield* archiveOf(beyond) }
        ])
        const ran = yield* update(second.list)
        // The browser's step fails as before, and the build it keeps gets its database.
        assert.strictEqual(ran.code, notUpdated, ran.stderr)
        assert.include(ran.stderr, `xrio: Xrio Browser ${beyond} needs a newer release of xrio`)
        assert.include(ran.stdout, `Installed the location database of Xrio Browser ${library}'s release`)
        assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("leaves a database a setting names alone, fetching nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        database: { packed }
      }])
      const { directory, files, home, update } = yield* databaseSetUp
      const ran = yield* update(list, "--location-database", `${home}/own.mmdb`)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, installedLine(directory, library))
      assert.strictEqual(ran.stderr, "")
      assert.deepStrictEqual(databaseAsks(asked), [])
      assert.isFalse(yield* fileSystem.exists(`${home}/own.mmdb`))
      assert.deepStrictEqual(yield* files(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fetches nothing, saying why, where no installed build stands for the browser xrio runs", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      // A browser a setting names, as new as the list's build, so that the update installs none.
      const named = yield* databaseSetUp
      const browser = `${named.home}/chrome-${library}`
      yield* fileSystem.writeFileString(browser, browserScript(library), { mode: 0o755 })
      const first = yield* releases([{ version: library, archive, database: { packed } }])
      const ran = yield* named.update(first.list, "--browser", browser)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        "xrio: The location database was not fetched: --browser names the browser xrio runs, which is not the build "
          + "this release runs by default, and this update installed none, so no build's database stands for it\n"
      )
      assert.deepStrictEqual(databaseAsks(first.asked), [])
      // A default build whose identifier is not known, as one installed before identifiers were recorded.
      const unknown = yield* databaseSetUp
      yield* fileSystem.makeDirectory(`${unknown.directory}/${library}`, { recursive: true, mode: 0o700 })
      yield* fileSystem.chmod(unknown.directory, 0o700)
      yield* fileSystem.writeFileString(`${unknown.directory}/${library}/chrome`, browserScript(library), {
        mode: 0o755
      })
      libraryIn(`${unknown.directory}/${library}`, library)
      yield* fileSystem.writeFileString(
        `${unknown.directory}/${defaultFile}`,
        JSON.stringify({ version: library, executable: "chrome" })
      )
      const second = yield* releases([{ version: library, archive, database: { packed } }])
      const again = yield* unknown.update(second.list)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.strictEqual(
        again.stderr,
        `xrio: The location database was not fetched: the identifier of Xrio Browser ${library}, installed, is not `
          + "known, as its default file or its folder's record does not give it\n"
      )
      assert.deepStrictEqual(databaseAsks(second.asked), [])
      assert.deepStrictEqual(yield* unknown.files(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** The download the list at `list` gives of `version` for this platform, as `xrio browser update` uses it. */
const usableOf = (list: string, version: string) =>
  Effect.gen(function*() {
    const listUrl = new URL(list)
    const { list: read } = yield* ReleaseList.read(Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(list)).pipe(
      trusting()
    )
    const usable = ReleaseList.downloadOf(read, listUrl, version, platform, 1)
    assert.isTrue(Result.isSuccess(usable))
    const runnable = yield* SessionPool.runnableBuilds()
    return { listUrl, usable: Result.getOrThrow(usable), runnable }
  })

describe.skipIf(process.platform === "win32")("BrowserBuilds.install", () => {
  // On the live clock, as the install that finds the other's lock pauses on it.
  it.live("installs once where two installs of one build publish at once, and keeps its folder whole", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { contents, currentFile, directory } = yield* setUp
      const archive = yield* archiveOf(library)
      const { list } = yield* releases([{ version: library, archive }])
      const { listUrl, runnable, usable } = yield* usableOf(list, library)
      const done = yield* Effect.all(
        [0, 1].map(() => BrowserBuilds.install(directory, library, usable, listUrl, runnable)),
        { concurrency: 2 }
      )
      assert.deepStrictEqual(done.map(({ current }) => current), [library, library])
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        build: listedBuild,
        sha256: sha256(archive),
        executable: "chrome"
      })
      assert.strictEqual(yield* fileSystem.readFileString(`${directory}/${library}/chrome`), browserScript(library))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // On the live clock, as the wait for the lock pauses on it; only where a lock's process can be looked for.
  it.live.skipIf(place === undefined)(
    "takes over no ended install's lock while another install takes it over, and says what to remove",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { contents, directory } = yield* setUp
        const ended = spawnSync("true").pid
        yield* fileSystem.makeDirectory(directory, { mode: 0o700 })
        yield* fileSystem.writeFileString(`${directory}/.lock`, `${ended}\n${place}\n`)
        // Held by a process that runs, not this one, as though another install took the lock over.
        yield* fileSystem.writeFileString(`${directory}/.lock.takeover`, "1\n")
        const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const error = yield* Effect.flip(
          BrowserBuilds.install(directory, library, usable, listUrl, runnable, { lockWait: Duration.millis(300) })
        )
        assert.include(error.message, "another install is installing a build")
        assert.include(error.message, ".lock.takeover if none is")
        assert.strictEqual(yield* fileSystem.readFileString(`${directory}/.lock`), `${ended}\n${place}\n`)
        assert.deepStrictEqual(yield* contents(), [".lock", ".lock.takeover"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // On the live clock, as the wait for the lock pauses on it.
  it.live("takes over no lock written under another boot or PID namespace sharing the browser directory", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { contents, directory } = yield* setUp
      // A process id that runs nowhere here, written by another machine, or a container whose processes this one
      // cannot see, as the kernel's boot or the PID namespace in its marker shows; off Linux, any lock.
      const ended = spawnSync("true").pid
      const theirs = `${ended}\nanother ${place ?? ""}\n`
      yield* fileSystem.makeDirectory(directory, { mode: 0o700 })
      yield* fileSystem.writeFileString(`${directory}/.lock`, theirs)
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const { listUrl, runnable, usable } = yield* usableOf(list, library)
      const error = yield* Effect.flip(
        BrowserBuilds.install(directory, library, usable, listUrl, runnable, { lockWait: Duration.millis(300) })
      )
      assert.include(error.message, "another install is installing a build")
      assert.strictEqual(yield* fileSystem.readFileString(`${directory}/.lock`), theirs)
      assert.deepStrictEqual(yield* contents(), [".lock"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("gives up a download that sends nothing for its quiet limit, and keeps none of it", () =>
    Effect.gen(function*() {
      const { contents, directory } = yield* setUp
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library), stalls: true }])
      const { listUrl, runnable, usable } = yield* usableOf(list, library)
      const error = yield* Effect.flip(
        BrowserBuilds.install(directory, library, usable, listUrl, runnable, { quietLimit: Duration.millis(300) })
      )
      assert.include(error.message, "it sent nothing for")
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // On the live clock, as the build's start is waited for on it.
  it.live(
    "refuses a build that starts and does not answer as Xrio Browser, and keeps none of it",
    () =>
      Effect.gen(function*() {
        for (
          const [probe, why] of [
            ["is silent", "its browser does not start as the Engine starts it"],
            ["refuses", "its browser, started, is not Xrio Browser"]
          ] as const
        ) {
          const { contents, directory } = yield* setUp
          const archive = yield* archiveOf(library, { script: browserScript(library, probe) })
          const { close, list } = yield* releases([{ version: library, archive }])
          const { listUrl, runnable, usable } = yield* usableOf(list, library)
          const error = yield* Effect.flip(
            BrowserBuilds.install(directory, library, usable, listUrl, runnable, { startTimeout: Duration.seconds(1) })
          )
          assert.include(error.message, why)
          assert.deepStrictEqual(yield* contents(), [])
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 20_000 }
  )

  // On the live clock, as the wait for the lock pauses on it.
  it.live("takes no lock of another install in this process for its own, and leaves it as it was", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { contents, directory } = yield* setUp
      yield* fileSystem.makeDirectory(directory, { mode: 0o700 })
      // Held by another install in this process, here: this install's own marker without its token, which no
      // install of this code writes, so that a marker of the process's id and place alone would take it for its own.
      const held = `${process.pid}\n${place ?? ""}\n`
      yield* fileSystem.writeFileString(`${directory}/.lock`, held)
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const { listUrl, runnable, usable } = yield* usableOf(list, library)
      const error = yield* Effect.flip(
        BrowserBuilds.install(directory, library, usable, listUrl, runnable, { lockWait: Duration.millis(300) })
      )
      assert.include(error.message, "another install is installing a build")
      assert.strictEqual(yield* fileSystem.readFileString(`${directory}/.lock`), held)
      assert.deepStrictEqual(yield* contents(), [".lock"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe.skipIf(process.platform === "win32")("xrio browser path", () => {
  /** The envelope `xrio browser path --json` writes. */
  const readPath = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
    data: Schema.Struct({ path: Schema.String }),
    meta: Schema.Struct({ requestId: Schema.String })
  })))
  const readError = Schema.decodeUnknownSync(Schema.fromJsonString(ErrorBody))
  // A connection that fails the test if asked, so that each run shows it looks for no Engine.
  const connection = EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") })
  // The command run as on `system`, for the reading of a link to the browser that system's launch takes: on macOS
  // the file the link leads to, and elsewhere the link by its own name.
  const on = (system: NodeJS.Platform) => ({
    connection,
    place: { workingDirectory: process.cwd(), platform: system, home: homedir() }
  })

  it.effect("writes the browser a setting names, as a line and in the envelope, looking for no Engine", () =>
    Effect.gen(function*() {
      const { browser, directory } = yield* setUp
      const args = ["browser", "path", "--browser-directory", directory]
      const ran = yield* xrio([...args, "--browser", browser], { connection })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${browser}\n`)
      assert.strictEqual(ran.stderr, "")
      const json = yield* xrio([...args, "--browser", browser, "--json"], { connection })
      assert.strictEqual(json.code, 0, json.stderr)
      const written = readPath(json.stdout.trim())
      assert.strictEqual(written.data.path, browser)
      assert.isString(written.meta.requestId)
      // From the variable as from the flag.
      const fromVariable = yield* xrio(args, { connection, env: { XRIO_BROWSER_PATH: browser } })
      assert.strictEqual(fromVariable.stdout, `${browser}\n`, fromVariable.stderr)
      const fromVariableJson = yield* xrio([...args, "--json"], { connection, env: { XRIO_BROWSER_PATH: browser } })
      assert.strictEqual(readPath(fromVariableJson.stdout.trim()).data.path, browser, fromVariableJson.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes a path that reads as a URL's query, user info or scheme as it is, with nothing cut from it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, directory } = yield* setUp
      // Folders whose names a URL parser reads as a scheme and a query, and as user info with a password.
      const scratch = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const args = ["browser", "path", "--browser-directory", directory]
      for (const folder of ["chrome:stable?blue", "https:", "https://reader:PASSWORD4471@example.test"]) {
        yield* fileSystem.makeDirectory(`${scratch}/${folder}`, { recursive: true })
        const named = `${scratch}/${folder}/chrome`
        yield* fileSystem.symlink(browser, named)
        // On Linux, in its folder as the system resolves it, as the Engine launches it: `//` is one separator.
        const launched = `${yield* systemPath(`${scratch}/${folder}`)}/chrome`
        const ran = yield* xrio([...args, "--browser", named], on("linux"))
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stdout, `${launched}\n`)
        const json = yield* xrio([...args, "--browser", named, "--json"], on("linux"))
        assert.strictEqual(json.code, 0, json.stderr)
        assert.strictEqual(readPath(json.stdout.trim()).data.path, launched)
        // On macOS, the file the link leads to.
        const resolved = yield* xrio([...args, "--browser", named], on("darwin"))
        assert.strictEqual(resolved.code, 0, resolved.stderr)
        assert.strictEqual(resolved.stdout, `${browser}\n`)
      }
      // A tab, which a line would otherwise carry raw, written as its escape, and the path itself in JSON's text.
      const tabbed = `${scratch}/https\t:reader:PASSWORD4471@example.test`
      yield* fileSystem.makeDirectory(tabbed, { recursive: true })
      yield* fileSystem.symlink(browser, `${tabbed}/chrome`)
      const ran = yield* xrio([...args, "--browser", `${tabbed}/chrome`], on("linux"))
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${scratch}/https\\u0009:reader:PASSWORD4471@example.test/chrome\n`)
      const json = yield* xrio([...args, "--browser", `${tabbed}/chrome`, "--json"], on("linux"))
      assert.strictEqual(readPath(json.stdout.trim()).data.path, `${tabbed}/chrome`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes the first file PATH holds of a browser named alone, as the Engine launches it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, directory } = yield* setUp
      const first = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const second = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      // The second folder's link leads to another file, so that the reading of each system shows which folder won.
      const other = `${second}/other-chrome`
      yield* fileSystem.writeFileString(other, "", { mode: 0o755 })
      yield* fileSystem.symlink(browser, `${first}/xrio-path-browser`)
      yield* fileSystem.symlink(other, `${second}/xrio-path-browser`)
      const args = ["browser", "path", "--browser-directory", directory]
      // The command runs in this process, whose own PATH the browser's look reads, so it is set here and put back.
      const path = `${first}:${second}:${process.env["PATH"] ?? ""}`
      const ran = yield* withVariable("PATH", path, xrio([...args, "--browser", "xrio-path-browser"], on("linux")))
      assert.strictEqual(ran.code, 0, ran.stderr)
      // On Linux, the file joined as written, not resolved through its link.
      assert.strictEqual(ran.stdout, `${first}/xrio-path-browser\n`)
      // On macOS, the file the first folder's link leads to.
      const resolved = yield* withVariable(
        "PATH",
        path,
        xrio([...args, "--browser", "xrio-path-browser"], on("darwin"))
      )
      assert.strictEqual(resolved.code, 0, resolved.stderr)
      assert.strictEqual(resolved.stdout, `${browser}\n`)
      // A name no folder holds is refused, naming it, as xrio fetch refuses it.
      const missing = yield* withVariable(
        "PATH",
        first,
        xrio([...args, "--browser", "xrio-no-such-browser", "--json"], { connection })
      )
      assert.strictEqual(missing.code, usageError, missing.stderr)
      const body = readError(missing.stdout.trim())
      assert.strictEqual(body.error.type, "invalid_request")
      assert.include(body.error.message, "xrio-no-such-browser")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes the build xrio browser update installed where no setting names one, and code 2 with none", () =>
    Effect.gen(function*() {
      const { directory, update } = yield* setUp
      const args = ["browser", "path", "--browser-directory", directory]
      const none = yield* xrio(args, { connection, env: { XRIO_BROWSER_PATH: undefined } })
      assert.strictEqual(none.code, usageError, none.stderr)
      assert.strictEqual(none.stdout, "")
      assert.strictEqual(none.stderr, `xrio: invalid_request: ${nameTheBrowser}\n`)
      const noneJson = yield* xrio([...args, "--json"], { connection, env: { XRIO_BROWSER_PATH: undefined } })
      assert.strictEqual(noneJson.code, usageError, noneJson.stderr)
      assert.strictEqual(readError(noneJson.stdout.trim()).error.message, nameTheBrowser)

      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const installed = yield* update(list)
      assert.strictEqual(installed.code, 0, installed.stderr)
      const ran = yield* xrio(args, { connection, env: { XRIO_BROWSER_PATH: undefined } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${realpathSync(directory)}/${library}/chrome\n`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** The quoted path a profile `xrio browser apparmor-profile` wrote attaches to. */
const attachmentOf = (text: string) => /^profile xrio-browser-[0-9a-f]{12} (".*") flags=/mu.exec(text)?.[1]

describe.runIf(process.platform === "linux")("xrio browser apparmor-profile", () => {
  // A connection that fails the test if asked, so that each run shows it looks for no Engine.
  const connection = EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") })

  it.effect("names a browser a setting names by its file, its links followed, from a flag and a variable", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, directory } = yield* setUp
      const linked = `${yield* fileSystem.makeTempDirectoryScoped()}/chrome`
      yield* fileSystem.symlink(browser, linked)
      const args = ["browser", "apparmor-profile", "--browser-directory", directory]
      for (
        const ran of [
          yield* xrio([...args, "--browser", linked], { connection }),
          yield* xrio(args, { connection, env: { XRIO_BROWSER_PATH: linked } })
        ]
      ) {
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stderr, "")
        assert.strictEqual(attachmentOf(ran.stdout), `"${realpathSync(browser)}"`)
        assert.match(ran.stdout, /^sudo apparmor_parser -r \/etc\/apparmor\.d\/xrio-browser-[0-9a-f]{12}\n$/mu)
      }
      // It changes nothing: the browser directory, which no command made, is still not there.
      assert.isFalse(yield* fileSystem.exists(directory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names each build of the browser directory where no setting names a browser, one installed or none", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, update } = yield* setUp
      const args = ["browser", "apparmor-profile", "--browser-directory", directory]
      const env = { XRIO_BROWSER_PATH: undefined }
      // A directory not made yet, under the folder the system resolves: xrio resolves the part that exists with the
      // system's own call and keeps the missing name as written, which gives the same path on every Node. The folder
      // that exists is resolved here, not `browsers/..`: Node's own reading of a `..` through a missing folder was by
      // the path's text before 26.14.0, and from it is the system's, which refuses it.
      const builds = `"${realpathSync(dirname(directory))}/browsers/*/chrome"`
      const none = yield* xrio(args, { connection, env })
      assert.strictEqual(none.code, 0, none.stderr)
      assert.strictEqual(attachmentOf(none.stdout), builds)
      assert.isFalse(yield* fileSystem.exists(directory))
      // With a build installed, still every build's, so that the next update can start the build it installs.
      const { list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
      const installed = yield* update(list)
      assert.strictEqual(installed.code, 0, installed.stderr)
      const ran = yield* xrio(args, { connection, env })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(attachmentOf(ran.stdout), builds)
      // Its folder opened to its group, which a command that starts the browser refuses: no browser is started here,
      // so the profile is still written.
      chmodSync(`${directory}/${library}`, 0o770)
      const shared = yield* xrio(args, { connection, env })
      assert.strictEqual(shared.code, 0, shared.stderr)
      assert.strictEqual(attachmentOf(shared.stdout), builds)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("judges the build this release runs by its resolved browser, both ways, and names no other build", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const scratch = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
      const directory = `${scratch}/browsers`
      const env = { XRIO_BROWSER_PATH: undefined }
      const args = ["browser", "apparmor-profile", "--browser-directory", directory]
      // A build installed from a list that named its browser `bin/chrome`, current, as xrio browser update leaves it.
      yield* fileSystem.makeDirectory(`${directory}/${library}/bin`, { recursive: true, mode: 0o700 })
      yield* fileSystem.chmod(directory, 0o700)
      yield* fileSystem.writeFileString(`${directory}/${library}/bin/chrome`, browserScript(library), { mode: 0o755 })
      libraryIn(`${directory}/${library}/bin`, library)
      yield* fileSystem.writeFileString(
        `${directory}/${defaultFile}`,
        `${JSON.stringify({ version: library, executable: "bin/chrome" })}\n`
      )
      const elsewhere = yield* xrio(args, { connection, env })
      assert.strictEqual(elsewhere.code, 0, elsewhere.stderr)
      assert.include(
        elsewhere.stdout,
        `# The build this release of xrio runs, ${library}, is not covered, since its browser does not resolve to chrome `
          + `one folder down: run xrio browser apparmor-profile --browser '${directory}/${library}/bin/chrome' for a `
          + "profile of its own."
      )
      // Its browser at the top of its folder, as the packing tool lays it out: covered, so not named.
      yield* fileSystem.rename(`${directory}/${library}/bin/chrome`, `${directory}/${library}/chrome`)
      yield* fileSystem.writeFileString(
        `${directory}/${defaultFile}`,
        `${JSON.stringify({ version: library, executable: "chrome" })}\n`
      )
      const covered = yield* xrio(args, { connection, env })
      assert.strictEqual(covered.code, 0, covered.stderr)
      assert.notInclude(covered.stdout, "is not covered, since")
      assert.include(covered.stdout, "# This profile covers chrome one folder inside the browser directory.")
      // Earlier builds beside it, one with its browser at bin/chrome alone, one whose chrome links there: another
      // release's to judge, so neither is named.
      for (const [earlier, linked] of [[older, false], [`${older}-linked`, true]] as const) {
        yield* fileSystem.makeDirectory(`${directory}/${earlier}/bin`, { recursive: true, mode: 0o700 })
        yield* fileSystem.writeFileString(`${directory}/${earlier}/bin/chrome`, browserScript(older), { mode: 0o755 })
        if (linked) yield* fileSystem.symlink("bin/chrome", `${directory}/${earlier}/chrome`)
      }
      const beside = yield* xrio(args, { connection, env })
      assert.strictEqual(beside.code, 0, beside.stderr)
      assert.notInclude(beside.stdout, older)
      assert.notInclude(beside.stdout, "is not covered, since")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives two browser directories two profiles, each named in the file the output writes", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const scratch = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
      const env = { XRIO_BROWSER_PATH: undefined }
      const written = yield* Effect.forEach(
        ["first", "second"],
        (user) =>
          xrio(["browser", "apparmor-profile", "--browser-directory", `${scratch}/${user}/browsers`], {
            connection,
            env
          })
      )
      const names = written.map((ran) => {
        assert.strictEqual(ran.code, 0, ran.stderr)
        const name = /^profile (xrio-browser-[0-9a-f]{12}) /mu.exec(ran.stdout)?.[1] ?? ""
        assert.include(ran.stdout, `sudo tee /etc/apparmor.d/${name} > /dev/null`)
        assert.include(ran.stdout, `sudo apparmor_parser -r /etc/apparmor.d/${name}\n`)
        return name
      })
      assert.notStrictEqual(names[0], names[1])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a `..` after a link where the path has reached, as the system does, in both forms", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser } = yield* setUp
      const scratch = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
      // `link` is `a/b`, so `link/..` is `a`, where the text of the path would read the scratch folder.
      yield* fileSystem.makeDirectory(`${scratch}/a/b`, { recursive: true })
      yield* fileSystem.makeDirectory(`${scratch}/a/xrio`)
      yield* fileSystem.copyFile(browser, `${scratch}/a/xrio/chrome`)
      yield* fileSystem.symlink(`${scratch}/a/b`, `${scratch}/link`)
      const named = yield* xrio(["browser", "apparmor-profile", "--browser", `${scratch}/link/../xrio/chrome`], {
        connection
      })
      assert.strictEqual(named.code, 0, named.stderr)
      assert.strictEqual(attachmentOf(named.stdout), `"${scratch}/a/xrio/chrome"`)
      // A browser directory not made yet, under the folder the link's `..` reaches.
      const builds = yield* xrio(
        ["browser", "apparmor-profile", "--browser-directory", `${scratch}/link/../browsers`],
        {
          connection,
          env: { XRIO_BROWSER_PATH: undefined }
        }
      )
      assert.strictEqual(builds.code, 0, builds.stderr)
      assert.strictEqual(attachmentOf(builds.stdout), `"${scratch}/a/browsers/*/chrome"`)
      // A `..` after a folder not made yet leads nowhere the system can say: refused.
      const missing = yield* xrio(
        ["browser", "apparmor-profile", "--browser-directory", `${scratch}/none/../browsers`],
        {
          connection,
          env: { XRIO_BROWSER_PATH: undefined }
        }
      )
      assert.strictEqual(missing.code, usageError, missing.stderr)
      assert.include(missing.stderr, `it goes up from ${scratch}/none, which does not exist`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a link whose target does not exist yet, naming it, in both forms", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const scratch = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
      // `latest` names a release not unpacked yet: once it is, the browser runs from there, not from `latest`.
      yield* fileSystem.symlink(`${scratch}/release-2`, `${scratch}/latest`)
      const named = yield* xrio(["browser", "apparmor-profile", "--browser", `${scratch}/latest/chrome`], {
        connection
      })
      assert.strictEqual(named.code, usageError, named.stderr)
      assert.include(
        named.stderr,
        `${scratch}/latest is a link to ${scratch}/release-2, which leads to nothing that exists`
      )
      const builds = yield* xrio(["browser", "apparmor-profile", "--browser-directory", `${scratch}/latest/browsers`], {
        connection,
        env: { XRIO_BROWSER_PATH: undefined }
      })
      assert.strictEqual(builds.code, usageError, builds.stderr)
      assert.include(
        builds.stderr,
        `${scratch}/latest is a link to ${scratch}/release-2, which leads to nothing that exists`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a path holding a control character, for which it writes no profile, as an invalid request", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { browser, directory } = yield* setUp
      const tabbed = `${yield* fileSystem.makeTempDirectoryScoped()}/a\tb`
      // Only this user's, as a browser directory must be.
      yield* fileSystem.makeDirectory(tabbed, { mode: 0o700 })
      yield* fileSystem.symlink(browser, `${tabbed}/chrome`)
      // Resolved through the link, the file's own path holds no tab: a named browser is named as the system runs it.
      const linked = yield* xrio(["browser", "apparmor-profile", "--browser", `${tabbed}/chrome`], { connection })
      assert.strictEqual(linked.code, 0, linked.stderr)
      const ran = yield* xrio(["browser", "apparmor-profile", "--browser-directory", tabbed], {
        connection,
        env: { XRIO_BROWSER_PATH: undefined }
      })
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.include(ran.stderr, "The browser directory's path holds a control or format character")
      assert.isFalse(yield* fileSystem.exists(directory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** The identifier of the build a test's release pins, and of another build of the same version, a rebuild. */
const pinnedBuild = "1".repeat(16)
const rebuiltBuild = "2".repeat(16)

/**
 * A release's pin of `version`, with `downloads` for each platform, and the
 * location database `locationDatabase` where given, in a file of the test's
 * own, as the package's build writes it: its path.
 */
const pinOf = (
  version: string,
  downloads: Record<string, { readonly build: string; readonly sha256: string }>,
  locationDatabase?: PinnedBuild.PinnedDatabase
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const file = `${yield* fileSystem.makeTempDirectoryScoped()}/pinned-build.json`
    yield* fileSystem.writeFileString(
      file,
      JSON.stringify({ version, downloads, ...(locationDatabase === undefined ? {} : { locationDatabase }) })
    )
    return file
  })

/** What tells an installed build apart, as a default file records it: each field it gives. */
interface Identity {
  readonly build?: string
  readonly sha256?: string
}

/**
 * A build of `version` installed in `directory`'s folder `folder`, its
 * version's by default, as an install made it: with its folder's record
 * where `identity` gives both its fields, and named by this release's
 * default with what `identity` gives.
 */
const installedBefore = (directory: string, version: string, identity: Identity, folder = version) => {
  mkdirSync(join(directory, folder), { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, folder, executableName), handBuild(version), { mode: 0o755 })
  libraryIn(join(directory, folder), version)
  if (identity.build !== undefined && identity.sha256 !== undefined) {
    writeFileSync(
      join(directory, folder, ".xrio-installed.json"),
      JSON.stringify({ version, build: identity.build, sha256: identity.sha256, executable: executableName })
    )
  }
  writeFileSync(
    join(directory, defaultFile),
    JSON.stringify({ version, ...identity, ...(folder === version ? {} : { folder }), executable: executableName })
  )
}

/** `xrio browser install` run against `list` in `directory`, with the release's pin read from `pinFile`. */
const install = (directory: string, list: string, pinFile: string | undefined, ...extra: ReadonlyArray<string>) =>
  xrio(["browser", "install", "--release-list", list, "--browser-directory", directory, ...extra], {
    env: { XRIO_BROWSER_PATH: undefined },
    ...(pinFile === undefined ? {} : { pinFile })
  })

/** The archive of a rebuild of `version`, another build of it, whose bytes differ. */
const rebuildOf = (version: string) => archiveOf(version, { script: `${browserScript(version)}// rebuilt\n` })

// On the live clock, as `xrio browser update`'s cases are: the Windows builds a case makes have time limits.
describe("xrio browser install", { timeout: caseLimit }, () => {
  beforeEach(ownLocalAppData)

  it.live("says which entry of this release's own Persona library it cannot read, and why, in the decoder's words", () =>
    Effect.gen(function*() {
      const { folder, refused } = yield* unreadableOwnLibrary
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: "0".repeat(64) } })
      const { contents, directory } = yield* setUp
      const ran = yield* install(directory, unreadList, pin).pipe(
        Effect.provideService(SessionPool.OwnLibraryFolder, folder)
      )
      assert.strictEqual(ran.code, notInstalled, ran.stderr)
      assert.include(
        ran.stderr,
        `xrio: The Persona library this release of xrio carries cannot be read: ${refused}: this release cannot read `
          + "it: "
      )
      assert.include(ran.stderr, unknownKey)
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas, as the install reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "refuses the pinned build whose Persona library this release cannot use, in the decoder's words",
    () =>
      Effect.gen(function*() {
        // A key this release does not know, as the library of a build made for a later release may have.
        const archive = yield* archiveOf(library, { library: (entry) => ({ ...entry, [unknownKey]: true }) })
        const { list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        const { contents, directory } = yield* setUp
        const ran = yield* install(directory, list, pin)
        assert.strictEqual(ran.code, notInstalled, ran.stderr)
        assert.match(
          ran.stderr,
          new RegExp(
            // With no build installed before, none kept to name.
            `^xrio: Xrio Browser ${library.replaceAll(".", "\\.")} was not installed: `
              + "its Persona library is not one this release of xrio can use: [^ ]+\\.json: this release cannot read it: "
          )
        )
        // The installer's own output about the build's files: what the decoder said stays in.
        assert.include(ran.stderr, unknownKey)
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs the pinned build, found by its identifier past a rebuild listed first, and downloads it once", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      // A rebuild of the pinned version, listed first, as the list's writer puts a new build.
      const { asked, list } = yield* releasesHere([
        {
          version: library,
          archive: yield* buildOf(library, { rebuilt: true }),
          build: rebuiltBuild,
          file: "rebuilt.tar.gz"
        },
        { version: library, archive, build: pinnedBuild }
      ])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const { browser, contents, currentFile, directory } = yield* setUp
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      const installed = installedAt(directory, library)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library}, the build this release pins, at ${printableLine(installed)}; xrio runs it `
          + "from the next Engine that starts\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      const identity = { version: library, build: pinnedBuild, sha256: sha256(archive) }
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), { ...identity, executable: executableName })
      assert.deepStrictEqual(JSON.parse(readFileSync(`${directory}/${library}/.xrio-installed.json`, "utf8")), {
        ...identity,
        executable: executableName
      })
      // On Windows the executable is a copy of Node, which holds the stand-in's script.
      if (!onWindows) assert.strictEqual(readFileSync(installed, "utf8"), browserScript(library))
      // Installed already: neither the list nor the archive is asked for again, and a named browser still wins.
      const again = yield* install(directory, list, pin, "--browser", browser)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.strictEqual(
        again.stdout,
        `Xrio Browser ${library}, the build this release pins, is installed already, at ${printableLine(installed)}; `
          + "--browser still names the browser xrio runs, which wins over it\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Only on Linux does the browser present Personas, whose library a machine can be too small for.
  it.live.skipIf(process.platform !== "linux")(
    "warns after its line, and installs all the same, what Sessions present where the machine is too small for every Windows device",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const { list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        const { browser, directory } = yield* setUp
        // Too small for every Windows device of the build's library, which asks 8 threads at least.
        const small = Effect.provideService(Machine, { threads: 4, architecture: "x86", memory: 16 })
        const ran = yield* install(directory, list, pin).pipe(small)
        assert.strictEqual(ran.code, 0, ran.stderr)
        const installed = printableLine(installedAt(directory, library))
        assert.strictEqual(
          ran.stdout,
          `Installed Xrio Browser ${library}, the build this release pins, at ${installed}; xrio runs it from the next `
            + "Engine that starts\nSessions present Linux rather than Windows, the default: no Windows device in the "
            + "Persona library fits this machine's 4 CPU threads, and Windows needs at least 8 CPU threads and more than "
            + "6 GiB of memory.\n"
        )
        // A warning that cannot be written, as to an output closed after the line before it, ends nothing: the
        // database's step still runs, and says that the pin names no database.
        const refused = yield* xrio(["browser", "install", "--release-list", list, "--browser-directory", directory], {
          env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: undefined },
          pinFile: pin,
          failingStdoutWith: "Sessions present Linux"
        }).pipe(small)
        assert.strictEqual(refused.code, 0, refused.stderr)
        assert.notInclude(refused.stdout, "Sessions present Linux")
        assert.include(refused.stderr, `this release of xrio pins no location database for Xrio Browser ${library}`)
        // A browser a setting names whose library's folder never answers, as on a share that stalls, holds the
        // install no longer than the look's wait: it ends as it would, with nothing said of the machine.
        const stalling = yield* executableOfBuildCarrying()
        yield* (yield* FileSystem.FileSystem).writeFileString(stalling, "", { mode: 0o755 })
        const started = Date.now()
        const stalled = yield* xrio(
          ["browser", "install", "--release-list", list, "--browser-directory", directory, "--browser", stalling],
          {
            env: { XRIO_BROWSER_PATH: undefined },
            pinFile: pin,
            fileSystem: (live) => ({
              readDirectory: (path, options) =>
                path === join(dirname(stalling), "personas") ? Effect.never : live.readDirectory(path, options)
            })
          }
        ).pipe(small)
        assert.strictEqual(stalled.code, 0, stalled.stderr)
        assert.strictEqual(
          stalled.stdout,
          `Xrio Browser ${library}, the build this release pins, is installed already, at ${installed}; --browser `
            + "still names the browser xrio runs, which wins over it\n"
        )
        assert.isBelow(Date.now() - started, Duration.toMillis(machineWarningWait) + 5000)
        // A browser a setting names, which wins over the build installed, is the one told of: one with no Persona
        // library beside it, as Chrome, presents the machine, so nothing is said of the machine's size.
        const named = yield* install(directory, list, pin, "--browser", browser).pipe(small)
        assert.strictEqual(named.code, 0, named.stderr)
        assert.strictEqual(
          named.stdout,
          `Xrio Browser ${library}, the build this release pins, is installed already, at ${installed}; --browser `
            + "still names the browser xrio runs, which wins over it\n"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("installs the pinned build, then xrio browser update installs a newer one, which xrio runs where no setting names one", () =>
    Effect.gen(function*() {
      // Each build is listed for this platform alone, as Node names it: on Windows, as a release lists its archive.
      if (onWindows) assert.strictEqual(platform, "win32-x64")
      const pinned = yield* buildOf(library)
      const newer = yield* buildOf(later)
      const { asked, list } = yield* releasesHere([
        { version: later, archive: newer },
        { version: library, archive: pinned, build: pinnedBuild }
      ])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(pinned) } })
      const { directory, update } = yield* setUp
      const installed = yield* install(directory, list, pin)
      assert.strictEqual(installed.code, 0, installed.stderr)
      assert.include(installed.stdout, `at ${printableLine(installedAt(directory, library))};`)
      const updated = yield* update(list)
      assert.strictEqual(updated.code, 0, updated.stderr)
      assert.include(
        updated.stdout,
        `Installed Xrio Browser ${later}, which replaces ${library}, at ${
          printableLine(installedAt(directory, later))
        };`
      )
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`, "/releases.json", `/${later}.tar.gz`])
      // The browser every command that starts the Engine resolves where no setting names one.
      const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
        env: { XRIO_BROWSER_PATH: undefined, ...ownDatabase }
      })
      assert.match(shown.stdout, defaultBrowserRow(installedAt(directory, later)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas, as the Engine reads a build's library only there.
  it.live.skipIf(!presentsPersonas)(
    "installs the pinned build again where the one installed before has lost its Persona library",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const archive = yield* buildOf(library)
        const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        const { currentFile, directory } = yield* setUp
        assert.strictEqual((yield* install(directory, list, pin)).code, 0)
        // As though something removed it: its Engine would refuse the build, so neither the default nor the folder
        // stands for the pin.
        yield* fileSystem.remove(`${directory}/${library}/personas`, { recursive: true })
        const again = yield* install(directory, list, pin)
        assert.strictEqual(again.code, 0, again.stderr)
        assert.include(again.stdout, `Installed Xrio Browser ${library}, the build this release pins, at `)
        assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`, "/releases.json", `/${library}.tar.gz`])
        const named = JSON.parse(yield* currentFile())
        assert.notStrictEqual(named.folder, undefined)
        assert.isAbove((yield* fileSystem.readDirectory(`${directory}/${named.folder}/personas`)).length, 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // On Linux alone, where tar unpacks an xz archive with the xz command.
  it.live.skipIf(process.platform !== "linux")(
    "stops before downloading where xz cannot run, naming it and its package, and keeps no build it did not have",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const archive = yield* buildOf(library)
        const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        const { browser, contents, directory } = yield* setUp
        // A PATH that holds no xz, as on a minimal image such as Ubuntu's for containers.
        const noXz = yield* fileSystem.makeTempDirectoryScoped()
        const ran = yield* withVariable("PATH", noXz, install(directory, list, pin))
        assert.strictEqual(ran.code, notInstalled, ran.stderr)
        assert.strictEqual(ran.stderr, `xrio: Xrio Browser ${library} was not installed: ${BrowserBuilds.xzMissing}\n`)
        assert.include(ran.stderr, "xz-utils on Debian and Ubuntu, or xz on Fedora and Alpine")
        assert.deepStrictEqual(asked, ["/releases.json"])
        assert.deepStrictEqual(yield* contents(), [])
        // A browser a setting names whose file is gone is none xrio ran; one it could run is kept, and said so.
        // So is a folder, as an unpacked Chrome's named in place of its executable, and, but for root, who may run
        // any file with an execute bit, a file whose group may run it but not its owner, this user.
        const groupOnly = `${browser}-group-only`
        copyFileSync(browser, groupOnly)
        chmodSync(groupOnly, 0o070)
        const notRuns = process.getuid?.() === 0 ? [`${browser}-gone`, noXz] : [`${browser}-gone`, noXz, groupOnly]
        for (const notRun of notRuns) {
          const refused = yield* withVariable("PATH", noXz, install(directory, list, pin, "--browser", notRun))
          assert.strictEqual(
            refused.stderr,
            `xrio: Xrio Browser ${library} was not installed: ${BrowserBuilds.xzMissing}\n`
          )
        }
        const named = yield* withVariable("PATH", noXz, install(directory, list, pin, "--browser", browser))
        assert.strictEqual(
          named.stderr,
          `xrio: Xrio Browser ${library} was not installed, and the build xrio ran is kept: ${BrowserBuilds.xzMissing}\n`
        )
        assert.deepStrictEqual(asked, Array.from({ length: notRuns.length + 2 }, () => "/releases.json"))
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // On Linux alone, where the dynamic loader names a library it cannot load as glibc's does.
  it.live.skipIf(process.platform !== "linux")(
    "names each library a build cannot start without, the apt line and the image, and keeps no build it did not have",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // As glibc's loader ends a program it cannot load, naming the first library it found missing.
        const archive = yield* archiveOf(library, {
          script: "#!/bin/sh\necho \"$0: error while loading shared libraries: libnss3.so: cannot open shared object "
            + "file: No such file or directory\" >&2\nexit 127\n"
        })
        const { list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        const missing = (libraries: string) =>
          `xrio: Xrio Browser ${library} was not installed: its browser cannot start: this system lacks the shared `
          + `libraries it needs: ${libraries}. Desktop systems have them; on Ubuntu 24.04, install them as root with: `
          + `apt-get update && apt-get install -y --no-install-recommends ${
            BrowserBuilds.browserPackages.join(" ")
          }. Other systems may name some of these packages otherwise. On a server, the Docker image `
          + "ghcr.io/xrio-ai/xrio brings them\n"
        // The system's own ldd, which lists nothing of the stand-in, a script: the loader's library alone.
        {
          const { contents, directory } = yield* setUp
          const ran = yield* install(directory, list, pin)
          assert.strictEqual(ran.code, notInstalled, ran.stderr)
          assert.strictEqual(ran.stderr, missing("libnss3.so"))
          assert.deepStrictEqual(yield* contents(), [])
        }
        // An ldd that lists each library missing, as it does for Xrio Browser's executable: each named, once.
        const tools = yield* fileSystem.makeTempDirectoryScoped()
        writeFileSync(
          join(tools, "ldd"),
          "#!/bin/sh\nprintf '\\tlinux-vdso.so.1 (0x00007ffc)\\n\\tlibnss3.so => not found\\n"
            + "\\tlibatk-1.0.so.0 => not found\\n\\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f00)\\n'\n",
          { mode: 0o755 }
        )
        const { contents, directory } = yield* setUp
        const ran = yield* withVariable("PATH", `${tools}:${process.env["PATH"] ?? ""}`, install(directory, list, pin))
        assert.strictEqual(ran.code, notInstalled, ran.stderr)
        assert.strictEqual(ran.stderr, missing("libnss3.so, libatk-1.0.so.0"))
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("names what it needs, before asking for anything: a pin, one for this platform, one it can read", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* buildOf(library)
      const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
      const { contents, directory } = yield* setUp
      // The test helper's own pin file, which does not exist, as for xrio run from a checkout where no build was
      // given a release list.
      const noPin = yield* install(directory, list, undefined)
      assert.strictEqual(noPin.code, notInstalled)
      assert.strictEqual(
        noPin.stderr,
        "xrio: This release of xrio pins no build of Xrio Browser, as xrio run from a checkout where no build was "
          + "given a release list does not: install the newest build it runs with xrio browser update\n"
      )
      const elsewhere = platform === "linux-x64" ? "darwin-arm64" : "linux-x64"
      const otherPlatform = yield* install(
        directory,
        list,
        yield* pinOf(library, { [elsewhere]: { build: pinnedBuild, sha256: sha256(archive) } })
      )
      assert.strictEqual(otherPlatform.code, notInstalled)
      assert.strictEqual(
        otherPlatform.stderr,
        `xrio: This release of xrio pins Xrio Browser ${library} with no build for ${platform}\n`
      )
      const unreadable = `${yield* fileSystem.makeTempDirectoryScoped()}/pinned-build.json`
      for (const text of ["{", JSON.stringify({ version: library, downloads: { [platform]: { build: "x" } } })]) {
        writeFileSync(unreadable, text)
        const ran = yield* install(directory, list, unreadable)
        assert.strictEqual(ran.code, notInstalled, text)
        assert.include(ran.stderr, `xrio: ${unreadable} is no pin of a build: `, text)
      }
      assert.deepStrictEqual(asked, [])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "refuses, before asking for anything, a pin of a build this release does not run",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(beyond)
        const { asked, list } = yield* releasesHere([{ version: beyond, archive, build: pinnedBuild }])
        const { contents, directory } = yield* setUp
        const ran = yield* install(
          directory,
          list,
          yield* pinOf(beyond, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        )
        assert.strictEqual(ran.code, notInstalled)
        assert.strictEqual(
          ran.stderr,
          `xrio: This release of xrio pins Xrio Browser ${beyond}, which it is not made to run\n`
        )
        assert.deepStrictEqual(asked, [])
        assert.deepStrictEqual(yield* contents(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("refuses, before downloading, a list that gives the pinned build another SHA-256, or no download of it", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const other = yield* buildOf(library, { rebuilt: true })
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const cases = [
        // The list's download of the pinned build, served whole, as the list describes it.
        [
          { version: library, archive: other, build: pinnedBuild },
          `the release list gives its build ${pinnedBuild} a SHA-256 other than the one this release pins`
        ],
        // Only a rebuild of the pinned version, with the pinned archive's own SHA-256.
        [
          { version: library, archive, build: rebuiltBuild },
          `the release list gives no download of its build ${pinnedBuild} for ${platform}`
        ],
        // The pinned build, for another platform alone.
        [
          { version: library, archive, build: pinnedBuild, platform: `${platform}-other` },
          `the release list gives no download of its build ${pinnedBuild} for ${platform}`
        ]
      ] as const
      for (const [served, why] of cases) {
        const { asked, close, list } = yield* releasesHere([served])
        const { contents, directory } = yield* setUp
        const ran = yield* install(directory, list, pin)
        assert.strictEqual(ran.code, notInstalled, why)
        assert.strictEqual(ran.stderr, `xrio: Xrio Browser ${library} cannot be installed: ${why}\n`)
        assert.deepStrictEqual(asked, ["/releases.json"], why)
        assert.deepStrictEqual(yield* contents(), [], why)
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "refuses, before downloading anything, a list unsigned, signed by another key, or changed after it was signed",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        // Another archive of the pinned build, as one put in its place: its list's SHA-256 is its own, and its
        // signature the one made for the pinned build's list.
        const changed = yield* buildOf(library, { rebuilt: true })
        const original = listText([{ version: library, archive, build: pinnedBuild, executable: executableName }])
        for (
          const [served, signed, why] of [
            [archive, (text: string) => text, "it is no signed release list: "],
            [
              archive,
              (text: string) => signedList(text, [makeTestKey()]),
              "its signature is refused: it is signed by no key this release of xrio trusts"
            ],
            [
              changed,
              (text: string) => ReleaseList.servedText(text, [testKey.sign(original)]),
              "its signature is refused: its signature does not verify"
            ]
          ] as const
        ) {
          const { asked, close, list } = yield* releasesHere(
            [{ version: library, archive: served, build: pinnedBuild }],
            signed
          )
          const { contents, directory } = yield* setUp
          const ran = yield* install(directory, list, pin)
          assert.strictEqual(ran.code, notInstalled, ran.stderr)
          assert.include(ran.stderr, `xrio: The release list cannot be read: ${why}`)
          assert.deepStrictEqual(asked, ["/releases.json"])
          assert.deepStrictEqual(yield* contents(), [])
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("refuses a list issued before one an update read on the same state directory, downloading nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // One that is not there yet, which xrio makes private, as on Windows it refuses one already there that is not.
      const stateDirectory = join(yield* fileSystem.makeTempDirectoryScoped(), "state")
      const archive = yield* buildOf(library)
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      // Issued at 2 at first, then at 1, as an earlier list served again.
      let issuedAt = 2
      const { asked, list } = yield* releasesHere(
        [{ version: library, archive, build: pinnedBuild }],
        (text) => signedList({ ...JSON.parse(text), issuedAt })
      )
      const { update } = yield* setUp
      const updated = yield* update(list, "--state-directory", stateDirectory)
      assert.strictEqual(updated.code, 0, updated.stderr)
      issuedAt = 1
      // Another browser directory, where the pinned build is not installed.
      const { contents, directory } = yield* setUp
      const refused = yield* install(directory, list, pin, "--state-directory", stateDirectory)
      assert.strictEqual(refused.code, notInstalled, refused.stderr)
      assert.strictEqual(
        refused.stderr,
        "xrio: The release list cannot be read: it was issued at 1970-01-01T00:00:00.001Z, before the list issued at "
          + "1970-01-01T00:00:00.002Z that was read here earlier\n"
      )
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`, "/releases.json"])
      assert.deepStrictEqual(yield* contents(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("installs the pinned build where it is not a security build", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const { list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild, security: false }])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const { contents, directory } = yield* setUp
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("deletes an altered download of the pinned build and keeps every build and the default as they were", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* buildOf(library)
      const altered = Buffer.from(archive)
      altered[altered.length - 10] = (altered[altered.length - 10] ?? 0) ^ 0xff
      const { list } = yield* releasesHere([{ version: library, archive, sent: altered, build: pinnedBuild }])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const why = `xrio: Xrio Browser ${library} was not installed, and the build xrio ran is kept: its SHA-256 is not `
        + "the one the list gives\n"
      // Where no build was installed before, there is none kept to name.
      const noneKept = `xrio: Xrio Browser ${library} was not installed: its SHA-256 is not the one the list gives\n`
      // A directory with a build installed before, of the pinned version but another build, which stays the default.
      const { contents, currentFile, directory } = yield* setUp
      yield* privateFolder(directory)
      installedBefore(directory, library, { build: rebuiltBuild })
      const before = yield* currentFile()
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, notInstalled, ran.stderr)
      assert.strictEqual(ran.stderr, why)
      assert.strictEqual(ran.stdout, "")
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.strictEqual(yield* currentFile(), before)
      // A directory that was missing, under a missing folder, may be left made, empty; one others may read may be
      // left private; nothing of the download is left in either.
      const scratch = yield* fileSystem.makeTempDirectoryScoped()
      const missing = yield* install(`${scratch}/above/browsers`, list, pin)
      assert.strictEqual(missing.stderr, noneKept)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(`${scratch}/above/browsers`), [])
      // Others may read a folder by its mode off Windows, and by its access list on Windows, tested below.
      if (onWindows) return
      mkdirSync(`${scratch}/readable`, { mode: 0o755 })
      chmodSync(`${scratch}/readable`, 0o755)
      const readable = yield* install(`${scratch}/readable`, list, pin)
      assert.strictEqual(readable.stderr, noneKept)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(`${scratch}/readable`), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("installs the pinned build beside another build of its version or digest, installed before or meanwhile", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      // Another build of the version; one recorded before identifiers were; the pinned identifier, another archive.
      const others: ReadonlyArray<Identity> = [
        { build: rebuiltBuild, sha256: "f".repeat(64) },
        {},
        { build: pinnedBuild, sha256: "f".repeat(64) }
      ]
      for (const when of ["before", "meanwhile"] as const) {
        for (const other of others) {
          const { contents, currentFile, directory } = yield* setUp
          if (when === "before") {
            yield* privateFolder(directory)
            installedBefore(directory, library, other)
          }
          const { asked, close, list } = yield* releasesHere([{
            version: library,
            archive,
            build: pinnedBuild,
            ...(when === "meanwhile" ? { asked: () => installedBefore(directory, library, other) } : {})
          }])
          const ran = yield* install(directory, list, pin)
          const label = `${when}, ${JSON.stringify(other)}`
          assert.strictEqual(ran.code, 0, `${label}: ${ran.stderr}`)
          assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`], label)
          const now = JSON.parse(yield* currentFile())
          const folder = String(now.folder)
          assert.deepStrictEqual(
            now,
            { version: library, build: pinnedBuild, sha256: sha256(archive), folder, executable: executableName },
            label
          )
          assert.match(folder, new RegExp(`^${library.replaceAll(".", "\\.")}-[0-9a-f]{12}$`, "u"), label)
          assert.strictEqual(
            ran.stdout,
            `Installed Xrio Browser ${library}, the build this release pins, at ${
              printableLine(installedAt(directory, folder))
            }`
              + (when === "before" ? ", in place of another build of it" : "")
              + "; xrio runs it from the next Engine that starts\n",
            label
          )
          // The other build's folder is kept, as an Engine may still run it.
          assert.deepStrictEqual(yield* contents(), [library, folder, defaultFile].toSorted(), label)
          close()
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a retired nightly pin and skips an installed nightly build for a stable pin", () =>
    Effect.gen(function*() {
      const { asked, list } = yield* releasesHere([])
      const { currentFile, directory } = yield* setUp
      const pinned = { build: pinnedBuild, sha256: "a".repeat(64) }
      const retiredFile = yield* pinOf(library, { [platform]: pinned })
      const stableFile = yield* pinOf(library, { [platform]: pinned })
      writeFileSync(
        retiredFile,
        JSON.stringify({ version: library, downloads: { [platform]: pinned }, channel: "next" })
      )
      yield* privateFolder(directory)
      installedBefore(directory, library, pinned, "retired")
      writeFileSync(
        `${directory}/retired/.xrio-installed.json`,
        JSON.stringify({ version: library, ...pinned, executable: executableName, channel: "next" })
      )
      installedBefore(directory, library, { build: rebuiltBuild, sha256: "b".repeat(64) })
      const before = yield* currentFile()

      const old = yield* install(directory, list, retiredFile)
      assert.notStrictEqual(old.code, 0, old.stdout)
      assert.include(old.stderr, "is no pin of a build")
      assert.deepStrictEqual(asked, [])
      assert.strictEqual(yield* currentFile(), before)

      const stable = yield* install(directory, list, stableFile)
      assert.notStrictEqual(stable.code, 0, stable.stdout)
      assert.deepStrictEqual(asked, ["/releases.json"])
      assert.strictEqual(yield* currentFile(), before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("makes a pinned build installed before the default again, downloading nothing", () =>
    Effect.gen(function*() {
      const first = yield* buildOf(library)
      const second = yield* buildOf(library, { rebuilt: true })
      const { asked, list } = yield* releasesHere([
        { version: library, archive: second, build: rebuiltBuild, file: "second.tar.gz" },
        { version: library, archive: first, build: pinnedBuild, file: "first.tar.gz" }
      ])
      const pinFirst = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(first) } })
      const pinSecond = yield* pinOf(library, { [platform]: { build: rebuiltBuild, sha256: sha256(second) } })
      const { currentFile, directory } = yield* setUp
      // The first release installs its build, the second its own beside it, each downloaded once.
      assert.strictEqual((yield* install(directory, list, pinFirst)).code, 0)
      const ran = yield* install(directory, list, pinSecond)
      assert.strictEqual(ran.code, 0, ran.stderr)
      const secondFolder = String(JSON.parse(yield* currentFile()).folder)
      assert.deepStrictEqual(asked, ["/releases.json", "/first.tar.gz", "/releases.json", "/second.tar.gz"])
      // Then each again: its folder is made the default, and nothing is asked for.
      const back = yield* install(directory, list, pinFirst)
      assert.strictEqual(back.code, 0, back.stderr)
      assert.strictEqual(
        back.stdout,
        `Made Xrio Browser ${library}, the build this release pins, installed already at `
          + `${
            printableLine(installedAt(directory, library))
          }, the default, in place of another build of it; xrio runs `
          + "it from the next Engine that starts\n"
      )
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        build: pinnedBuild,
        sha256: sha256(first),
        executable: executableName
      })
      const forth = yield* install(directory, list, pinSecond)
      assert.strictEqual(forth.code, 0, forth.stderr)
      assert.include(
        forth.stdout,
        `installed already at ${printableLine(installedAt(directory, secondFolder))}, the default`
      )
      assert.strictEqual(asked.length, 4)
      // With no release list named: a build on disk is made the default, and found the default, all the same.
      const withNoList = (pinFile: string) =>
        xrio(["browser", "install", "--browser-directory", directory], {
          env: { XRIO_BROWSER_PATH: undefined, XRIO_RELEASE_LIST: undefined },
          pinFile
        })
      const backAgain = yield* withNoList(pinFirst)
      assert.strictEqual(backAgain.code, 0, backAgain.stderr)
      assert.strictEqual(backAgain.stdout, back.stdout)
      const already = yield* withNoList(pinFirst)
      assert.strictEqual(already.code, 0, already.stderr)
      assert.strictEqual(
        already.stdout,
        `Xrio Browser ${library}, the build this release pins, is installed already, at `
          + `${printableLine(installedAt(directory, library))}\n`
      )
      assert.strictEqual(asked.length, 4)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, where a folder other users may enter is made by its access list, not its mode: the browser
  // directory's own files on Windows are tested below, by access list.
  it.live.skipIf(onWindows)(
    "trusts no copy of the pinned build in a folder other users may enter, as the default or on disk",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const identity = { build: pinnedBuild, sha256: sha256(archive) }
        const pin = yield* pinOf(library, { [platform]: identity })
        for (const named of [true, false]) {
          const { contents, currentFile, directory } = yield* setUp
          const { asked, close, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
          // The pinned build, with its record, in a folder a group may write in, as the default or as no default.
          installedBefore(directory, library, identity)
          chmodSync(`${directory}/${library}`, 0o770)
          if (!named) rmSync(`${directory}/${defaultFile}`)
          const ran = yield* install(directory, list, pin)
          assert.strictEqual(ran.code, 0, ran.stderr)
          assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`], `named: ${named}`)
          const folder = String(JSON.parse(yield* currentFile()).folder)
          assert.strictEqual(
            ran.stdout,
            `Installed Xrio Browser ${library}, the build this release pins, at ${realpathSync(directory)}/${folder}/`
              + "chrome; xrio runs it from the next Engine that starts\n"
          )
          assert.strictEqual(statSync(`${directory}/${folder}`).mode & 0o777, 0o700)
          assert.deepStrictEqual(yield* contents(), [library, folder, defaultFile].toSorted())
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, where a folder other users may enter is made by its access list, not its mode: the browser
  // directory's own files on Windows are tested below, by access list.
  it.live.skipIf(onWindows)(
    "takes a default build as an install makes it, and refuses it by name, to a lookup and to the browser's resolution, once other users may enter it",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const identity = { build: pinnedBuild, sha256: sha256(archive) }
        const pin = yield* pinOf(library, { [platform]: identity })
        const { directory } = yield* setUp
        const { close, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        assert.strictEqual((yield* install(directory, list, pin)).code, 0)
        const folder = `${realpathSync(directory)}/${library}`
        // As the install made it, this user's and mode 0700: taken.
        assert.strictEqual(statSync(folder).mode & 0o777, 0o700)
        const taken = yield* BrowserBuilds.current(directory, releaseRuns)
        assert.strictEqual(Option.getOrUndefined(taken)?.executablePath, `${folder}/chrome`)
        // Opened to its group, so that another user may change what it holds: refused, naming it.
        chmodSync(folder, 0o770)
        const named =
          `${folder}, the build's folder, is not this user's alone: other users may read, enter or change it`
        assert.include((yield* Effect.flip(BrowserBuilds.current(directory, releaseRuns))).message, named)
        // The resolution of the browser no setting names, as every command that starts one makes it.
        const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
          env: { XRIO_BROWSER_PATH: undefined }
        })
        assert.notStrictEqual(shown.code, 0, shown.stdout)
        assert.include(shown.stderr, named)
        close()
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, where a folder other users may enter is made by its access list, not its mode: the browser
  // directory's own files on Windows are tested below, by access list.
  it.live.skipIf(onWindows)(
    "refuses a default build whose folder is not there, or no folder, at its look, using nothing put there after it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (const before of ["nothing", "a file"] as const) {
          const { directory } = yield* setUp
          mkdirSync(directory, { recursive: true, mode: 0o700 })
          writeFileSync(`${directory}/${defaultFile}`, JSON.stringify({ version: library, executable: executableName }))
          const folder = `${realpathSync(directory)}/${library}`
          if (before === "a file") writeFileSync(folder, "x")
          // Read as it is at the look; just after it, a folder open to its group, with its executable and its library,
          // put in its place, as by a restore at once.
          let made = false
          const appearing = FileSystem.make({
            ...fileSystem,
            stat: (path) =>
              path === folder && !made
                ? Effect.ensuring(
                  fileSystem.stat(path),
                  Effect.sync(() => {
                    made = true
                    rmSync(folder, { force: true })
                    mkdirSync(folder, { mode: 0o770 })
                    chmodSync(folder, 0o770)
                    writeFileSync(`${folder}/chrome`, browserScript(library), { mode: 0o755 })
                    libraryIn(folder, library)
                  })
                )
                : fileSystem.stat(path)
          })
          const refused = yield* Effect.flip(
            BrowserBuilds.current(directory, releaseRuns).pipe(Effect.provideService(FileSystem.FileSystem, appearing))
          )
          assert.isTrue(made, before)
          assert.include(
            refused.message,
            before === "nothing"
              ? `names a build that cannot be run, as its folder ${folder} is not there`
              : `names a build that cannot be run, as ${folder} is not a folder`,
            before
          )
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, which has no named pipe in a folder, and whose links need a right a standard account lacks.
  it.live.skipIf(onWindows)(
    "reads a pipe, a link, a folder or a long file in place of a build's record as none, and replaces the default",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const archive = yield* buildOf(library)
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        for (const kind of ["named pipe", "link", "folder", "long file"] as const) {
          const { asked, close, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
          const { contents, directory } = yield* setUp
          assert.strictEqual((yield* install(directory, list, pin)).code, 0)
          // The record of the pinned build, the default, replaced by a pipe no one writes to, a link to its copy, a
          // folder, or its own text with blanks after it past the 64 KiB a record is read to.
          const record = `${directory}/${library}/.xrio-installed.json`
          const copy = `${yield* fileSystem.makeTempDirectoryScoped()}/record.json`
          writeFileSync(copy, readFileSync(record))
          rmSync(record)
          if (kind === "named pipe") execFileSync("mkfifo", [record])
          else if (kind === "link") yield* fileSystem.symlink(copy, record)
          else if (kind === "folder") mkdirSync(record)
          else writeFileSync(record, `${readFileSync(copy, "utf8")}${" ".repeat(64 * 1024)}`)
          // The default is still read, waiting on nothing.
          const path = yield* xrio(["browser", "path", "--browser-directory", directory], {
            connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") }),
            env: { XRIO_BROWSER_PATH: undefined }
          })
          assert.strictEqual(path.code, 0, `${kind}: ${path.stderr}`)
          assert.strictEqual(path.stdout, `${realpathSync(directory)}/${library}/chrome\n`, kind)
          // Not taken as the pinned build: downloaded again, beside it.
          const ran = yield* install(directory, list, pin)
          assert.strictEqual(ran.code, 0, `${kind}: ${ran.stderr}`)
          assert.deepStrictEqual(
            asked,
            ["/releases.json", `/${library}.tar.gz`, "/releases.json", `/${library}.tar.gz`],
            kind
          )
          assert.include(ran.stdout, ", in place of another build of it; xrio runs it", kind)
          assert.strictEqual((yield* contents()).length, 3, kind)
          close()
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Not on Windows, where a folder other users may enter is made by its access list, not its mode: the browser
  // directory's own files on Windows are tested below, by access list.
  it.live.skipIf(onWindows)(
    "makes the pinned build on disk the default in place of a copy of it in a folder other users may enter",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const identity = { build: pinnedBuild, sha256: sha256(archive) }
        const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: identity })
        const { contents, currentFile, directory } = yield* setUp
        assert.strictEqual((yield* install(directory, list, pin)).code, 0)
        // A copy of the pinned build, with its record, in a folder a group may write in, named by the default.
        installedBefore(directory, library, identity, "copy")
        chmodSync(`${directory}/copy`, 0o770)
        const ran = yield* install(directory, list, pin)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(
          ran.stdout,
          `Made Xrio Browser ${library}, the build this release pins, installed already at ${realpathSync(directory)}/`
            + `${library}/chrome, the default; xrio runs it from the next Engine that starts\n`
        )
        assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: library,
          ...identity,
          executable: executableName
        })
        assert.deepStrictEqual(yield* contents(), ["copy", library, defaultFile].toSorted())
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("takes no default as the pinned build where its folder's record names another, before or meanwhile", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const identity = { build: pinnedBuild, sha256: sha256(archive) }
      const pin = yield* pinOf(library, { [platform]: identity })
      // Another build of the version, installed with its record, which a default file names as the pinned build.
      const misnamed = (directory: string) => {
        installedBefore(directory, library, { build: rebuiltBuild, sha256: "f".repeat(64) })
        writeFileSync(
          `${directory}/${defaultFile}`,
          JSON.stringify({ version: library, ...identity, executable: executableName })
        )
      }
      for (const when of ["before", "meanwhile"] as const) {
        const { contents, currentFile, directory } = yield* setUp
        if (when === "before") {
          yield* privateFolder(directory)
          misnamed(directory)
        }
        const { asked, close, list } = yield* releasesHere([{
          version: library,
          archive,
          build: pinnedBuild,
          ...(when === "meanwhile" ? { asked: () => misnamed(directory) } : {})
        }])
        const ran = yield* install(directory, list, pin)
        assert.strictEqual(ran.code, 0, `${when}: ${ran.stderr}`)
        assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`], when)
        const now = JSON.parse(yield* currentFile())
        const folder = String(now.folder)
        assert.deepStrictEqual(now, { version: library, ...identity, folder, executable: executableName }, when)
        assert.strictEqual(
          ran.stdout,
          `Installed Xrio Browser ${library}, the build this release pins, at ${
            printableLine(installedAt(directory, folder))
          }`
            + (when === "before" ? ", in place of another build of it" : "")
            + "; xrio runs it from the next Engine that starts\n",
          when
        )
        assert.deepStrictEqual(yield* contents(), [library, folder, defaultFile].toSorted(), when)
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Not on Windows, where a backslash separates folders, so that no folder's name holds one.
  it.live.skipIf(onWindows)(
    "makes no folder the default whose name the default file cannot give, and downloads the build",
    () =>
      Effect.gen(function*() {
        const archive = yield* buildOf(library)
        const identity = { build: pinnedBuild, sha256: sha256(archive) }
        const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
        const pin = yield* pinOf(library, { [platform]: identity })
        const { contents, currentFile, directory } = yield* setUp
        // The pinned build, with its record, in a private folder whose name holds a backslash, named by no default.
        const named = `${library}\\copy`
        installedBefore(directory, library, identity, named)
        rmSync(`${directory}/${defaultFile}`)
        const ran = yield* install(directory, list, pin)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`])
        assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
          version: library,
          ...identity,
          executable: executableName
        })
        assert.deepStrictEqual(yield* contents(), [library, named, defaultFile].toSorted())
        // The default it made is one `xrio browser path` reads.
        const path = yield* xrio(["browser", "path", "--browser-directory", directory], {
          connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") }),
          env: { XRIO_BROWSER_PATH: undefined }
        })
        assert.strictEqual(path.code, 0, path.stderr)
        assert.strictEqual(path.stdout, `${realpathSync(directory)}/${library}/chrome\n`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("replaces a default whose executable is gone, with no setting naming a browser", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const { asked, list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const { currentFile, directory } = yield* setUp
      assert.strictEqual((yield* install(directory, list, pin)).code, 0)
      rmSync(installedAt(directory, library))
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      const folder = String(JSON.parse(yield* currentFile()).folder)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library}, the build this release pins, at ${
          printableLine(installedAt(directory, folder))
        }; `
          + "xrio runs it from the next Engine that starts\n"
      )
      assert.strictEqual(asked.length, 4)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("keeps the pinned build that another install made the default meanwhile, and leaves its own", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const { contents, currentFile, directory } = yield* setUp
      const identity = { build: pinnedBuild, sha256: sha256(archive) }
      const { list } = yield* releasesHere([{
        version: library,
        archive,
        build: pinnedBuild,
        asked: () => installedBefore(directory, library, identity)
      }])
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library}, the build this release pins, which another install made the default meanwhile, is `
          + `at ${printableLine(installedAt(directory, library))}\n`
      )
      assert.deepStrictEqual(yield* contents(), [library, defaultFile])
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        ...identity,
        executable: executableName
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("replaces a newer build, as xrio browser update installs, and keeps its folder", () =>
    Effect.gen(function*() {
      const archive = yield* buildOf(library)
      const { list } = yield* releasesHere([{ version: library, archive, build: pinnedBuild }])
      const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const { contents, currentFile, directory } = yield* setUp
      yield* privateFolder(directory)
      installedBefore(directory, later, { build: rebuiltBuild, sha256: "f".repeat(64) })
      const ran = yield* install(directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Installed Xrio Browser ${library}, the build this release pins, at ${
          printableLine(installedAt(directory, library))
        }, in place of ${later}; xrio runs it from the next Engine that starts\n`
      )
      assert.deepStrictEqual(JSON.parse(yield* currentFile()), {
        version: library,
        build: pinnedBuild,
        sha256: sha256(archive),
        executable: executableName
      })
      assert.deepStrictEqual(yield* contents(), [library, later, defaultFile].toSorted())
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe.skipIf(process.platform === "win32")("BrowserBuilds.select", () => {
  it.effect("makes nothing the default where the found build's record changes before the lock, and keeps every build", () =>
    Effect.gen(function*() {
      const { contents, currentFile, directory } = yield* setUp
      const pinned = { build: pinnedBuild, sha256: "a".repeat(64) }
      // The pinned build in a folder of its own, then another build of the version, which the default names.
      installedBefore(directory, library, pinned, "pinned")
      installedBefore(directory, library, { build: rebuiltBuild, sha256: "f".repeat(64) })
      const found = Option.getOrThrow(
        yield* BrowserBuilds.findInstalled(directory, (record) => record.build === pinnedBuild)
      )
      assert.strictEqual(found.name, "pinned")
      // Changed after it was found: the folder now records another archive.
      const record = `${directory}/pinned/.xrio-installed.json`
      writeFileSync(
        record,
        JSON.stringify({ version: library, ...pinned, sha256: "b".repeat(64), executable: "chrome" })
      )
      const before = {
        current: yield* currentFile(),
        contents: yield* contents(),
        record: readFileSync(record, "utf8"),
        builds: [library, "pinned"].map((folder) => readFileSync(`${directory}/${folder}/chrome`, "utf8"))
      }
      const error = yield* Effect.flip(BrowserBuilds.select(directory, found, releaseRuns, { keeps: () => false }))
      assert.strictEqual(
        error.message,
        `Xrio Browser ${library} was not made the default, and the build xrio ran is kept: its folder no longer holds `
          + "it whole"
      )
      assert.deepStrictEqual({
        current: yield* currentFile(),
        contents: yield* contents(),
        record: readFileSync(record, "utf8"),
        builds: [library, "pinned"].map((folder) => readFileSync(`${directory}/${folder}/chrome`, "utf8"))
      }, before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** `xrio browser path` with `directory` as the browser directory and no browser named, looking for no Engine. */
const pathIn = (directory: string) =>
  xrio(["browser", "path", "--browser-directory", directory], {
    connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be looked for") }),
    env: { XRIO_BROWSER_PATH: undefined }
  })

describe.skipIf(process.platform === "win32")("the files xrio reads in the browser directory", () => {
  // Each file xrio reads in the browser directory, with a named pipe no one writes to put in its place in turn: the
  // default file, a build's record, `.lock` and `.lock.takeover`. The walk reaches no other read, as there is none:
  // an install's archive is a file the install makes new, under a name of its own, and hands to `tar`; a build's
  // executable is checked to be a file, and run, never read; the lock's place is read from `/proc`, outside it.
  // On the live clock, as an install that finds a lock pauses on it.
  // Six installs and two lookups, which under a whole run's load can take more than the default 5 seconds.
  it.live(
    "reads none of them through a named pipe in its place, so that no command waits on one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const archive = yield* archiveOf(library)
        const pin = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
        /** The pinned build installed in a browser directory of its own, with a pipe then put in place of `file`. */
        const installedWithPipe = (file: string) =>
          Effect.gen(function*() {
            const served = yield* releases([{ version: library, archive, build: pinnedBuild }])
            const { directory } = yield* setUp
            assert.strictEqual((yield* install(directory, served.list, pin)).code, 0)
            rmSync(`${directory}/${file}`)
            execFileSync("mkfifo", [`${directory}/${file}`])
            return { ...served, directory }
          })

        // The default file: refused as no regular file, with what to do; an install makes the pinned build on disk the
        // default in its place, downloading nothing.
        const pointer = yield* installedWithPipe(defaultFile)
        const unread = yield* pathIn(pointer.directory)
        assert.strictEqual(unread.code, usageError, unread.stderr)
        assert.include(unread.stderr, "cannot be read: it is not a regular file; remove it")
        const repaired = yield* install(pointer.directory, pointer.list, pin)
        assert.strictEqual(repaired.code, 0, repaired.stderr)
        assert.include(
          repaired.stdout,
          `Made Xrio Browser ${library}, the build this release pins, installed already at`
        )
        assert.deepStrictEqual(pointer.asked, ["/releases.json", `/${library}.tar.gz`])
        pointer.close()

        // A build's record: the default is still read, and the build is not taken as the pinned one.
        const record = yield* installedWithPipe(`${library}/.xrio-installed.json`)
        const read = yield* pathIn(record.directory)
        assert.strictEqual(read.code, 0, read.stderr)
        const again = yield* install(record.directory, record.list, pin)
        assert.strictEqual(again.code, 0, again.stderr)
        assert.strictEqual(record.asked.length, 4)
        record.close()

        // `.lock`: taken as another install's lock, which the install waits on and then gives up.
        const { close, list } = yield* releases([{ version: library, archive: yield* archiveOf(library) }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const locked = yield* setUp
        mkdirSync(locked.directory, { mode: 0o700 })
        execFileSync("mkfifo", [`${locked.directory}/.lock`])
        const error = yield* Effect.flip(
          BrowserBuilds.install(locked.directory, library, usable, listUrl, runnable, {
            lockWait: Duration.millis(300)
          })
        )
        assert.include(error.message, "another install is installing a build")

        // `.lock.takeover`: read as the install lets go of its locks, which it does, and the install ends.
        const takeover = yield* setUp
        mkdirSync(takeover.directory, { mode: 0o700 })
        execFileSync("mkfifo", [`${takeover.directory}/.lock.takeover`])
        const done = yield* BrowserBuilds.install(takeover.directory, library, usable, listUrl, runnable)
        assert.strictEqual(done.current, library)
        assert.isFalse(yield* fileSystem.exists(`${takeover.directory}/.lock`))
        close()
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  )
})

/** What a pin gives of the database `packed` is, compressed, built at `epoch`. */
const pinnedDatabaseOf = (packed: Buffer, epoch = buildEpoch): PinnedBuild.PinnedDatabase => ({
  sha256: sha256(packed),
  size: packed.length,
  buildEpoch: epoch
})

/**
 * `xrio browser install` run in `home` against `list`, or none, in
 * `directory`, with the release's pin read from `pinFile` and no location
 * database named, so that the database's default place is in `home`
 * (`defaultDatabaseIn`).
 */
const installAt = (
  home: string,
  directory: string,
  list: string | undefined,
  pinFile: string,
  ...extra: ReadonlyArray<string>
) =>
  xrio([
    "browser",
    "install",
    ...(list === undefined ? [] : ["--release-list", list]),
    "--browser-directory",
    directory,
    ...extra
  ], {
    env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: undefined, XDG_CACHE_HOME: undefined },
    place: { workingDirectory: home, platform: process.platform, home },
    pinFile
  })

/** The line `xrio browser install` says once it has installed the pinned build `version` in `directory`. */
const pinnedInstalledLine = (directory: string, version: string) =>
  `Installed Xrio Browser ${version}, the build this release pins, at ${directory}/${version}/chrome; xrio runs it `
  + "from the next Engine that starts\n"

/** The line `xrio browser install` says where the pinned build `version` is the default in `directory` already. */
const pinnedAlreadyLine = (directory: string, version: string) =>
  `Xrio Browser ${version}, the build this release pins, is installed already, at ${directory}/${version}/chrome\n`

// Not on Windows, as the install's own cases are not: the stand-in builds are scripts that start by their `#!` line, which
// Windows does not read, so none runs there as a browser.
describe.skipIf(process.platform === "win32")("xrio browser install's location database", () => {
  it.effect("fetches the database this release pins where none is, and finds it as new later with no list named", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const archive = yield* archiveOf(library)
      const { asked, list } = yield* releases([{ version: library, archive, build: pinnedBuild, database: { packed } }])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(packed)
      )
      const { directory, file, files, home } = yield* databaseSetUp
      const ran = yield* installAt(home, directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        pinnedInstalledLine(directory, library)
          + `Installed the location database of Xrio Browser ${library}'s release, built 2025-10-04, at ${file}\n`
      )
      assert.strictEqual(ran.stderr, "")
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.deepStrictEqual(yield* files(), [".dbip-city-lite.mmdb.json", "dbip-city-lite.mmdb"])
      assert.deepStrictEqual(asked, ["/releases.json", `/${library}.tar.gz`, "/dbip-city-lite.mmdb.gz"])
      // Installed already, and the database as new as the pin says: no list is named, and nothing is asked for.
      const again = yield* installAt(home, directory, undefined, pin)
      assert.strictEqual(again.code, 0, again.stderr)
      assert.strictEqual(
        again.stdout,
        pinnedAlreadyLine(directory, library)
          + `The location database at ${file}, built 2025-10-04, is as new as the one of Xrio Browser ${library}'s `
          + "release\n"
      )
      assert.strictEqual(asked.length, 3)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps a newer database an update fetched beside the pinned build, downloading nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* archiveOf(library)
      // The list gives the pinned build a database a day newer than the one the pin names.
      const newer = databaseOf(buildEpoch + day)
      const { asked, list } = yield* releases([{
        version: library,
        archive,
        build: pinnedBuild,
        database: { packed: newer.packed, buildEpoch: buildEpoch + day }
      }])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(databaseOf().packed)
      )
      const { directory, file, home, update } = yield* databaseSetUp
      const updated = yield* update(list)
      assert.strictEqual(updated.code, 0, updated.stderr)
      assert.strictEqual(databaseAsks(asked).length, 1)
      // The pinned build is the default already, and the database there is newer than the pin's: both are kept.
      const ran = yield* installAt(home, directory, undefined, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        pinnedAlreadyLine(directory, library)
          + `The location database at ${file}, built 2025-10-05, is as new as the one of Xrio Browser ${library}'s `
          + "release\n"
      )
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(newer.bytes))
      assert.strictEqual(databaseAsks(asked).length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads the list for an older database beside a build installed already", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const archive = yield* archiveOf(library)
      const { asked, list } = yield* releases([{ version: library, archive, build: pinnedBuild, database: { packed } }])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(packed)
      )
      const { directory, file, home } = yield* databaseSetUp
      assert.strictEqual((yield* installAt(home, directory, list, pin)).code, 0)
      const old = databaseOf(buildEpoch - day).bytes
      yield* fileSystem.writeFile(file, old)
      const ran = yield* installAt(home, directory, list, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        pinnedAlreadyLine(directory, library)
          + `Installed the location database of Xrio Browser ${library}'s release, built 2025-10-04, at ${file}\n`
      )
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.deepStrictEqual(asked, [
        "/releases.json",
        `/${library}.tar.gz`,
        "/dbip-city-lite.mmdb.gz",
        "/releases.json",
        "/dbip-city-lite.mmdb.gz"
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fetches nothing where the list gives the pinned build no database, or another than the pin's", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      const pinned = pinnedDatabaseOf(packed)
      const another = "the release list gives its build another location database than the one this release pins"
      for (
        const [database, pinnedDatabase, why] of [
          [undefined, pinned, "the release list gives its build no location database"],
          // Each of the three facts on its own: the list's entry is the database served, and the pin differs in one.
          [{ packed }, { ...pinned, sha256: "0".repeat(64) }, another],
          [{ packed }, { ...pinned, size: pinned.size + 1 }, another],
          [{ packed }, { ...pinned, buildEpoch: buildEpoch - 1 }, another]
        ] as const
      ) {
        const { asked, close, list } = yield* releases([{
          version: library,
          archive,
          build: pinnedBuild,
          ...(database === undefined ? {} : { database })
        }])
        const pin = yield* pinOf(
          library,
          { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
          pinnedDatabase
        )
        const { directory, file, files, home, writeOnDisk } = yield* databaseSetUp
        const old = databaseOf(buildEpoch - day).bytes
        yield* writeOnDisk(old)
        const ran = yield* installAt(home, directory, list, pin)
        assert.strictEqual(ran.code, databaseNotFetched, why)
        assert.strictEqual(ran.stdout, pinnedInstalledLine(directory, library))
        assert.strictEqual(
          ran.stderr,
          `xrio: The location database was not fetched, and ${file} is as it was: ${why}\n`
        )
        assert.deepStrictEqual(databaseAsks(asked), [])
        assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
        assert.deepStrictEqual(yield* files(), ["dbip-city-lite.mmdb"])
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps a database as new as the pin says beside a lock no install can take over, with no list named", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      const { asked, list } = yield* releases([{ version: library, archive, build: pinnedBuild, database: { packed } }])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(packed)
      )
      const { directory, file, files, home } = yield* databaseSetUp
      assert.strictEqual((yield* installAt(home, directory, list, pin)).code, 0)
      // Left by a fetch that cannot be told to have ended: one written under another boot or PID namespace, or any
      // lock off Linux.
      const lock = `${dirname(file)}/.dbip-city-lite.mmdb.lock`
      const theirs = `${spawnSync("true").pid}\nanother ${place ?? ""}\n`
      yield* fileSystem.writeFileString(lock, theirs)
      const ran = yield* installAt(home, directory, undefined, pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        pinnedAlreadyLine(directory, library)
          + `The location database at ${file}, built 2025-10-04, is as new as the one of Xrio Browser ${library}'s `
          + "release\n"
      )
      assert.strictEqual(yield* fileSystem.readFileString(lock), theirs)
      assert.deepStrictEqual(yield* files(), [
        ".dbip-city-lite.mmdb.json",
        ".dbip-city-lite.mmdb.lock",
        "dbip-city-lite.mmdb"
      ])
      assert.strictEqual(databaseAsks(asked).length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the database there when the pinned database's download fails its checks", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const altered = Buffer.from(packed)
      altered[altered.length - 10] = (altered[altered.length - 10] ?? 0) ^ 0xff
      const archive = yield* archiveOf(library)
      // The list's entry is the pin's; the server sends other bytes.
      const { asked, list } = yield* releases([{
        version: library,
        archive,
        build: pinnedBuild,
        database: { packed, sent: altered }
      }])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(packed)
      )
      const { directory, file, files, home, writeOnDisk } = yield* databaseSetUp
      const old = databaseOf(buildEpoch - day).bytes
      yield* writeOnDisk(old)
      const ran = yield* installAt(home, directory, list, pin)
      assert.strictEqual(ran.code, databaseNotFetched, ran.stderr)
      // The browser's outcome stands: the pinned build is the default.
      assert.strictEqual(ran.stdout, pinnedInstalledLine(directory, library))
      assert.strictEqual(
        ran.stderr,
        `xrio: The location database was not fetched, and ${file} is as it was: its SHA-256 is not the one the list `
          + "gives\n"
      )
      assert.strictEqual(databaseAsks(asked).length, 1)
      assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
      assert.deepStrictEqual(yield* files(), ["dbip-city-lite.mmdb"])
      const again = yield* installAt(home, directory, undefined, pin)
      assert.include(again.stdout, pinnedAlreadyLine(directory, library))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a database's folder other users may write in, with no list read, and changes nothing of it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      for (const mode of [0o777, 0o775]) {
        const { asked, close, list } = yield* releases([{
          version: library,
          archive,
          build: pinnedBuild,
          database: { packed }
        }])
        const pin = yield* pinOf(
          library,
          { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
          pinnedDatabaseOf(packed)
        )
        const { directory, file, files, home } = yield* databaseSetUp
        assert.strictEqual((yield* installAt(home, directory, list, pin)).code, 0)
        // Newer than the pin's, and put there by no fetch, so that only the folder's refusal stops it from being kept
        // as new.
        const newer = databaseOf(buildEpoch + day).bytes
        yield* fileSystem.writeFile(file, newer)
        yield* fileSystem.remove(`${dirname(file)}/.dbip-city-lite.mmdb.json`)
        yield* fileSystem.chmod(dirname(file), mode)
        const before = yield* files()
        const ran = yield* installAt(home, directory, undefined, pin)
        assert.strictEqual(ran.code, databaseNotFetched, ran.stderr)
        assert.strictEqual(ran.stdout, pinnedAlreadyLine(directory, library))
        assert.strictEqual(
          ran.stderr,
          `xrio: The location database was not fetched, and ${file} is as it was: its folder ${
            dirname(file)
          } cannot hold it: other users may write in it, so what it holds may not be this user's: make it writable by `
            + "this user alone\n"
        )
        assert.strictEqual((yield* fileSystem.stat(dirname(file))).mode & 0o777, mode)
        assert.deepStrictEqual(yield* fileSystem.readFile(file), newer)
        assert.deepStrictEqual(yield* files(), before)
        assert.strictEqual(databaseAsks(asked).length, 1)
        close()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("says a pin names no database, leaves one a setting names alone, and fetches none where it fails", () =>
    Effect.gen(function*() {
      const { packed } = databaseOf()
      const archive = yield* archiveOf(library)
      const { asked, list } = yield* releases([{ version: library, archive, build: pinnedBuild, database: { packed } }])
      const unpinned = yield* pinOf(library, { [platform]: { build: pinnedBuild, sha256: sha256(archive) } })
      const first = yield* databaseSetUp
      const ran = yield* installAt(first.home, first.directory, list, unpinned)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, pinnedInstalledLine(first.directory, library))
      assert.strictEqual(
        ran.stderr,
        `xrio: The location database was not fetched: this release of xrio pins no location database for Xrio Browser `
          + `${library}\n`
      )
      assert.deepStrictEqual(yield* first.files(), [])
      const pin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: sha256(archive) } },
        pinnedDatabaseOf(packed)
      )
      const own = yield* databaseSetUp
      const named = yield* installAt(own.home, own.directory, list, pin, "--location-database", `${own.home}/own.mmdb`)
      assert.strictEqual(named.code, 0, named.stderr)
      assert.strictEqual(named.stdout, pinnedInstalledLine(own.directory, library))
      assert.strictEqual(named.stderr, "")
      assert.deepStrictEqual(yield* own.files(), [])
      // A pin whose archive's SHA-256 the list does not give: the install fails, and the database is not its to fetch.
      const refused = yield* databaseSetUp
      const otherPin = yield* pinOf(
        library,
        { [platform]: { build: pinnedBuild, sha256: "0".repeat(64) } },
        pinnedDatabaseOf(packed)
      )
      const failed = yield* installAt(refused.home, refused.directory, list, otherPin)
      assert.strictEqual(failed.code, notInstalled, failed.stderr)
      assert.notInclude(failed.stderr, "location database")
      assert.deepStrictEqual(yield* refused.files(), [])
      assert.deepStrictEqual(databaseAsks(asked), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

// Not on Windows, for the same reason: the default build these cases find is such a script.
describe.skipIf(process.platform === "win32")("LocationDatabaseStep.take", () => {
  it.effect("reads the release only where the database needs it, and gives what it did", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { bytes, packed } = databaseOf()
      const { asked, list } = yield* releases([{
        version: library,
        archive: yield* archiveOf(library),
        build: pinnedBuild,
        database: { packed }
      }])
      const { directory, file, home } = yield* databaseSetUp
      mkdirSync(directory, { mode: 0o700 })
      installedBefore(directory, library, { build: pinnedBuild, sha256: "a".repeat(64) })
      const runnable = yield* SessionPool.runnableBuilds()
      let reads = 0
      const release = Effect.gen(function*() {
        reads += 1
        const { list: read } = yield* ReleaseList.read(Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(list)).pipe(
          trusting(),
          Effect.orDie
        )
        return { list: read, listUrl: new URL(list) }
      })
      const take = (
        input: {
          readonly pinned?: LocationDatabaseStep.Pinned
          readonly installed?: LocationDatabaseStep.Build
          readonly own?: string
          readonly release?: typeof release | Effect.Effect<never, LocationDatabaseStep.ReleaseListNotRead>
        } = {}
      ) =>
        LocationDatabaseStep.take({
          setting: input.own === undefined
            ? { value: file, source: { _tag: "Default" } }
            : { value: input.own, source: { _tag: "Flag" } },
          directory,
          runnable,
          platform,
          namedBrowser: undefined,
          pinned: input.pinned,
          installed: input.installed,
          release: input.release ?? release
        })
      // The user's own file: nothing is read.
      assert.deepStrictEqual(yield* take({ own: `${home}/own.mmdb` }), { _tag: "Skipped", why: { _tag: "OwnFile" } })
      assert.strictEqual(reads, 0)
      assert.deepStrictEqual(yield* take(), { _tag: "Fetched", file, version: library, buildEpoch })
      assert.deepStrictEqual(yield* fileSystem.readFile(file), new Uint8Array(bytes))
      assert.strictEqual(reads, 1)
      const pinned = { version: library, build: pinnedBuild, database: pinnedDatabaseOf(packed) }
      // As new as the pin says: the list is not read.
      assert.deepStrictEqual(yield* take({ pinned }), { _tag: "AsNew", file, version: library, buildEpoch })
      assert.strictEqual(reads, 1)
      // A step for the pinned build where another is the default, as another install made it meanwhile: nothing is
      // read or fetched.
      assert.deepStrictEqual(
        yield* take({ pinned: { ...pinned, build: rebuiltBuild } }),
        { _tag: "Skipped", why: { _tag: "Replaced", version: library } }
      )
      assert.strictEqual(reads, 1)
      // A step for the build the caller installed where another is the default, as another install made it
      // meanwhile, by its identifier or by its version: nothing is read or fetched.
      for (const installed of [{ version: library, build: rebuiltBuild }, { version: later, build: pinnedBuild }]) {
        assert.deepStrictEqual(yield* take({ installed }), {
          _tag: "Skipped",
          why: { _tag: "Moved", version: library }
        })
      }
      assert.strictEqual(reads, 1)
      // For the build the caller installed, where it is the default: as new by the list's build time, read for it.
      assert.deepStrictEqual(
        yield* take({ installed: { version: library, build: pinnedBuild } }),
        { _tag: "AsNew", file, version: library, buildEpoch }
      )
      assert.strictEqual(reads, 2)
      // With no pin, as new by the list's build time, which is read for it.
      assert.deepStrictEqual(yield* take(), { _tag: "AsNew", file, version: library, buildEpoch })
      assert.strictEqual(reads, 3)
      assert.deepStrictEqual(
        yield* take({ pinned: { ...pinned, database: undefined } }),
        { _tag: "Skipped", why: { _tag: "NotPinned", version: library } }
      )
      // A release that cannot be read is the step's failure, the database there kept.
      const old = databaseOf(buildEpoch - day).bytes
      yield* fileSystem.writeFile(file, old)
      assert.deepStrictEqual(
        yield* take({ release: Effect.fail(new LocationDatabaseStep.ReleaseListNotRead({ message: "it is gone" })) }),
        { _tag: "Failed", file, why: "it is gone" }
      )
      assert.deepStrictEqual(yield* fileSystem.readFile(file), old)
      assert.strictEqual(databaseAsks(asked).length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fetches nothing where no build is installed, or its identifier is not known, reading no release", () =>
    Effect.gen(function*() {
      const { directory, file } = yield* databaseSetUp
      const runnable = yield* SessionPool.runnableBuilds()
      const take = LocationDatabaseStep.take({
        setting: { value: file, source: { _tag: "Default" } },
        directory,
        runnable,
        platform,
        namedBrowser: undefined,
        release: Effect.die("no release is read")
      })
      assert.deepStrictEqual(yield* take, { _tag: "Skipped", why: { _tag: "NoBuild" } })
      mkdirSync(directory, { mode: 0o700 })
      installedBefore(directory, library, {})
      assert.deepStrictEqual(yield* take, { _tag: "Skipped", why: { _tag: "UnknownIdentifier", version: library } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** What a fetch records beside the database `bytes` it put in place: its SHA-256. */
const recordTextOf = (bytes: Uint8Array) => `${JSON.stringify({ sha256: sha256(Buffer.from(bytes)) })}\n`

// Not on Windows, as the database's other cases are not.
describe.skipIf(process.platform === "win32")("LocationDatabaseFetch.asNewAt", () => {
  // On the live clock, as it waits for the lock a fetch holds.
  it.live("reads the database and its record as one fetch left them, waiting for the lock a fetch holds", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { file } = yield* databaseSetUp
      const folder = dirname(file)
      const record = `${folder}/.dbip-city-lite.mmdb.json`
      yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 })
      const first = databaseOf().bytes
      yield* fileSystem.writeFile(file, first)
      yield* fileSystem.writeFileString(record, recordTextOf(first))
      const newer = databaseOf(buildEpoch + day).bytes
      // As a fetch puts a newer database in place under its lock: the file first here, then its record.
      const judged = yield* OwnFiles.whileLocked(
        folder,
        ".dbip-city-lite.mmdb.lock",
        Duration.seconds(5),
        "held by the test",
        Effect.gen(function*() {
          yield* fileSystem.writeFile(file, newer)
          const waiting = yield* Effect.forkChild(LocationDatabaseFetch.asNewAt(file, buildEpoch))
          // Long enough for a judgment that did not wait to read the newer file beside the older record.
          yield* Effect.sleep(Duration.millis(300))
          yield* fileSystem.writeFileString(record, recordTextOf(newer))
          return waiting
        })
      ).pipe(Effect.flatMap(Fiber.join))
      assert.deepStrictEqual(judged, Option.some(buildEpoch + day))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/**
 * Every reason the database's step fetches nothing, each with the line
 * `sayDatabaseStep` writes for it on standard error, none for the user's own
 * file: one row for each `LocationDatabaseStep.Skip` tag, so that a new
 * reason without its row does not compile.
 */
const skipLines: {
  readonly [Tag in LocationDatabaseStep.Skip["_tag"]]: {
    readonly why: Extract<LocationDatabaseStep.Skip, { readonly _tag: Tag }>
    readonly line: string | undefined
  }
} = {
  OwnFile: { why: { _tag: "OwnFile" }, line: undefined },
  NamedBrowser: {
    why: { _tag: "NamedBrowser" },
    line: "xrio: The location database was not fetched: --browser names the browser xrio runs, which is not the build "
      + "this release runs by default, and this update installed none, so no build's database stands for it\n"
  },
  BuildsUnreadable: {
    why: { _tag: "BuildsUnreadable", message: "the default file cannot be read" },
    line: "xrio: The location database was not fetched: the default file cannot be read\n"
  },
  NoBuild: {
    why: { _tag: "NoBuild" },
    line: "xrio: The location database was not fetched: no build of Xrio Browser is installed for this release\n"
  },
  UnknownIdentifier: {
    why: { _tag: "UnknownIdentifier", version: library },
    line: `xrio: The location database was not fetched: the identifier of Xrio Browser ${library}, installed, is not `
      + "known, as its default file or its folder's record does not give it\n"
  },
  NotPinned: {
    why: { _tag: "NotPinned", version: library },
    line: `xrio: The location database was not fetched: this release of xrio pins no location database for Xrio `
      + `Browser ${library}\n`
  },
  Replaced: {
    why: { _tag: "Replaced", version: later },
    line: `xrio: The location database was not fetched: another install made Xrio Browser ${later} the default `
      + "meanwhile, which is not the build this release pins\n"
  },
  Moved: {
    why: { _tag: "Moved", version: later },
    line: `xrio: The location database was not fetched: another install made Xrio Browser ${later} the default `
      + "meanwhile, in place of the build this update installed\n"
  }
}

describe.runIf(process.platform === "win32")("the browser directory's own files on Windows", () => {
  it.effect("refuses a default file that is a link, to a file outside or to the very file that was there, or has a list of its own", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const directory = win32.join(parent, "browsers")
      yield* Storage.openStateDirectory(directory, { refuseShared: true })
      const file = win32.join(directory, defaultFile)
      const asLink = `${file} cannot be read: it is a link`
      // A file outside the browser directory, which is no default file: read, it would be refused as naming no build.
      const outside = win32.join(parent, "outside.json")
      writeFileSync(outside, "not a default file")
      symlinkSync(outside, file, "file")
      const linked = yield* Effect.flip(BrowserBuilds.current(directory, releaseRuns))
      assert.include(linked.message, asLink)
      assert.notInclude(linked.message, "does not name a build")
      assert.strictEqual((yield* Effect.flip(OwnFiles.readOwn(file))).message, "it is a link")
      rmSync(file)
      // The very default file that was there, made in place, moved aside within the folder, and a link to it at its
      // name: the same file, reached through a link, is refused as one.
      writeFileSync(file, JSON.stringify({ version: library, executable: "chrome" }))
      const aside = win32.join(directory, "aside.json")
      renameSync(file, aside)
      symlinkSync(aside, file, "file")
      assert.include((yield* Effect.flip(BrowserBuilds.current(directory, releaseRuns))).message, asLink)
      rmSync(file)
      rmSync(aside)
      // A default file of its own name, which Users may read by a grant of its own, judged by the list read with it.
      writeFileSync(file, JSON.stringify({ version: library, executable: "chrome" }))
      icacls(file, "/grant", "*S-1-5-32-545:(R)")
      const granted = yield* Effect.flip(BrowserBuilds.current(directory, releaseRuns))
      assert.include(granted.message, `${file} within it: other users may read it`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a default build that holds a file with a grant of its own, by name, to a lookup and to the browser's resolution", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const directory = win32.join(parent, "browsers")
      yield* Storage.openStateDirectory(directory, { refuseShared: true })
      // A build made in the private browser directory, which takes its list, named by a default file that does too;
      // one file within it lets Users read it by a grant of its own.
      const buildFolder = win32.join(directory, library)
      mkdirSync(buildFolder)
      writeFileSync(win32.join(buildFolder, "chrome.exe"), "x")
      const loose = win32.join(buildFolder, "notes.txt")
      writeFileSync(loose, "x")
      icacls(loose, "/grant", "*S-1-5-32-545:(R)")
      writeFileSync(win32.join(directory, defaultFile), JSON.stringify({ version: library, executable: "chrome.exe" }))
      const named = `${loose} within it: other users may read it`
      const refused = yield* Effect.flip(BrowserBuilds.current(directory, releaseRuns))
      assert.include(refused.message, named)
      // The resolution of the browser no setting names, as every command that starts one makes it.
      const shown = yield* xrio(["config", "show", "--browser-directory", directory], {
        env: { XRIO_BROWSER_PATH: undefined }
      })
      assert.notStrictEqual(shown.code, 0, shown.stdout)
      // A message is written on one line, a backslash doubled only before a `u` or another backslash, which a
      // temporary folder's name may start with, so that the rest of the path reads as given (`printableLine`).
      assert.include(shown.stderr, named.replace(/\\(?=[\\u])/gu, "\\\\"))
      assert.include(shown.stderr, `${library}\\notes.txt within it`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a link at a build's record's name through the reader every such file goes through", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const buildFolder = win32.join(parent, "browsers", library)
      mkdirSync(buildFolder, { recursive: true })
      const outside = win32.join(parent, "outside.json")
      writeFileSync(outside, "{}")
      const record = win32.join(buildFolder, ".xrio-installed.json")
      symlinkSync(outside, record, "file")
      const read = yield* Effect.flip(OwnFiles.readOwn(record))
      assert.strictEqual(read.message, "it is a link")
      // A junction at the name, which Node reads as a link too.
      rmSync(record)
      symlinkSync(parent, record, "junction")
      assert.strictEqual((yield* Effect.flip(OwnFiles.readOwn(record))).message, "it is a link")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/**
 * Reads the version of a browser with a limit of 10 s, as Linux's and
 * macOS's, so that a case of what a limit does, on Windows too, where the
 * limit is 30 s, waits out no more than that.
 */
const versionWithin10s = (executablePath: string) =>
  BrowserBuilds.versionOf(executablePath).pipe(Effect.provideService(BrowserBuilds.VersionLimit, Duration.seconds(10)))

describe("a browser's version", () => {
  it("is given 30 s to be said on Windows, where reading it starts the browser, and 10 s elsewhere", () => {
    assert.strictEqual(Duration.toMillis(BrowserBuilds.versionLimitOn("win32")), 30_000)
    for (const system of ["linux", "darwin"] as const) {
      assert.strictEqual(Duration.toMillis(BrowserBuilds.versionLimitOn(system)), 10_000)
    }
  })

  // On the live clock, as the version's limit is waited for on it.
  it.live(
    "says no version for a browser whose file's read never answers, and never starts it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // A browser that says its version, and writes `started` beside itself as it starts.
        const marker = join(parent, "started")
        const started = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\n`
        const browser = join(parent, process.platform === "win32" ? "chrome.exe" : "chrome")
        if (process.platform === "win32") {
          yield* windowsProgram(browser, `${started}${windowsBrowserScript(later)}`)
        } else {
          writeFileSync(browser, browserScript(later).replace("\n", `\n${started}`), { mode: 0o755 })
        }
        // The file system, but for the browser's file, whose metadata, as on a share that stalls, never comes.
        const stalls = (path: string) => path === browser
        const said = yield* Effect.flip(versionWithin10s(browser)).pipe(
          Effect.updateService(FileSystem.FileSystem, (real) =>
            FileSystem.FileSystem.of({
              ...real,
              access: (path, options) => stalls(path) ? Effect.never : real.access(path, options),
              stat: (path) => stalls(path) ? Effect.never : real.stat(path)
            }))
        )
        assert.include(said.message, "does not say its version")
        assert.isFalse(existsSync(marker), "the browser was started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // On Windows, where its stand-in is a Node program made first, about 5 times its slowest green time measured on a
    // hosted runner, 29.4 s.
    { timeout: onWindows ? 150_000 : 60_000 }
  )

  // On Linux alone, where the dynamic loader names a library it cannot load as glibc's does.
  it.live.skipIf(process.platform !== "linux")(
    "names the library the loader could not load, for a browser that cannot start without it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const browser = join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "chrome")
        writeFileSync(
          browser,
          "#!/bin/sh\necho \"$0: error while loading shared libraries: libgbm.so.1: cannot open shared object file: No "
            + "such file or directory\" >&2\nexit 127\n",
          { mode: 0o755 }
        )
        const said = yield* Effect.flip(BrowserBuilds.versionOf(browser))
        assert.strictEqual(said._tag, "LibrariesMissing")
        assert.match(said.message, new RegExp(`^The browser ${browser} cannot start: this system lacks the shared `))
        assert.include(said.message, "libraries it needs: libgbm.so.1. Desktop systems have them")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

/** A shared library's name, as the loader and ldd write one: `libnss3.so`, `libX11.so.6`, `libatk-1.0.so.0`. */
const LibraryName = Schema.String.check(
  Schema.isPattern(/^lib[A-Za-z0-9_+-]{1,16}(?:-\d\.\d)?\.so(?:\.\d{1,3}){0,3}$/u)
)

describe("a browser's missing libraries", () => {
  it("reads the library glibc's loader names, and nothing from other words", () => {
    assert.strictEqual(
      BrowserBuilds.loaderMissing(
        "/home/x/.xrio/browsers/159.0.8154.59/chrome: error while loading shared libraries: libnss3.so: cannot open "
          + "shared object file: No such file or directory\n"
      ),
      "libnss3.so"
    )
    assert.isUndefined(BrowserBuilds.loaderMissing("[1:2:ERROR:gpu_init.cc(1)] Passthrough is not supported\n"))
    assert.isUndefined(BrowserBuilds.loaderMissing(""))
  })

  it.prop(
    "reads any library's name from the loader's line, whatever program and lines come around it",
    [LibraryName, Schema.String.check(Schema.isPattern(/^\/[\w./-]{0,40}$/u)), Schema.String, Schema.String],
    ([name, program, before, after]) => {
      const line = `${program}: error while loading shared libraries: ${name}: cannot open shared object file: No such `
        + "file or directory"
      assert.strictEqual(BrowserBuilds.loaderMissing(`${before.replaceAll(/[\r\n]/gu, "")}\n${line}\n${after}`), name)
    }
  )

  it.prop(
    "lists the libraries ldd finds missing, in its order, and none it resolves",
    [Schema.Array(Schema.Struct({ name: LibraryName, missing: Schema.Boolean, tab: Schema.Literals(["\t", "  "]) }))],
    ([entries]) => {
      const stdout = entries.map(({ missing, name, tab }) =>
        missing ? `${tab}${name} => not found\n` : `${tab}${name} => /lib/x86_64-linux-gnu/${name} (0x00007f00)\n`
      ).join("")
      assert.deepStrictEqual(
        BrowserBuilds.lddMissing(`\tlinux-vdso.so.1 (0x00007ffc)\n${stdout}\t/lib64/ld-linux-x86-64.so.2 (0x7f)\n`),
        entries.filter(({ missing }) => missing).map(({ name }) => name)
      )
    }
  )

  it("names the packages of the libraries Xrio's Docker image installs for the browser", () => {
    // The image's last stage, whose first install is of the libraries the browser links against, with Xvfb and tini.
    const dockerfile = readFileSync(new URL("../../../infra/image/Dockerfile", import.meta.url), "utf8")
    const last = dockerfile.slice(dockerfile.lastIndexOf("\nFROM base\n"))
    const installed = /apt-get install -y --no-install-recommends([^&]+)&&/u.exec(last)?.[1] ?? ""
    const libraries = installed.split(/[\s\\]+/u).filter((name) => name.startsWith("lib"))
    assert.isAbove(libraries.length, 0, "the image installs no library")
    assert.deepStrictEqual(BrowserBuilds.browserPackages, libraries)
  })
})

/**
 * A `tar.exe` in `folder`, which `xrio` must never start in place of the
 * system's own: started, it writes `started` beside itself and ends 1,
 * unpacking nothing. Gives whether it was started, read when asked.
 */
const decoyTar = Effect.fn("decoyTar")(function*(folder: string) {
  mkdirSync(folder, { recursive: true })
  const marker = win32.join(folder, "started")
  yield* windowsProgram(
    win32.join(folder, "tar.exe"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\nprocess.exit(1)\n`
  )
  return () => existsSync(marker)
})

/**
 * A hold (`Hold`) on a build's file that lasts `afterClose` past the
 * browser's end, its marks in `parent`, and what ends it, if it has not
 * ended, and, where it was taken, waits for its end, so that the test's
 * folder is removed with nothing held in it.
 */
const holdIn = (parent: string, afterClose: Duration.Duration) => {
  const hold: Hold = {
    afterClose,
    holding: win32.join(parent, "holding"),
    release: win32.join(parent, "release"),
    released: win32.join(parent, "released")
  }
  const ended = Effect.sync(() => writeFileSync(hold.release, "")).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        !existsSync(hold.holding) || existsSync(hold.released) ? Effect.void : Effect.fail("still held")
      ).pipe(
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 })
      )
    ),
    Effect.orDie
  )
  return { hold, ended }
}

/**
 * The real file system, but that `refused` runs at each rename of an
 * install's unpacked folder (`.installing-<token>`) that fails, before the
 * failure is given.
 */
const onRefusedRename = (refused: Effect.Effect<void>) =>
  Effect.updateService(FileSystem.FileSystem, (real) =>
    FileSystem.FileSystem.of({
      ...real,
      rename: (from, to) =>
        real.rename(from, to).pipe(
          Effect.tapError(() => win32.basename(from).startsWith(".installing-") ? refused : Effect.void)
        )
    }))

/**
 * The real file system, but that `refused` runs at each removal of an
 * install's unpacked folder (`.installing-<token>`) that fails, before the
 * failure is given.
 */
const onRefusedRemove = (refused: Effect.Effect<void>) =>
  Effect.updateService(FileSystem.FileSystem, (real) =>
    FileSystem.FileSystem.of({
      ...real,
      remove: (path, options) =>
        real.remove(path, options).pipe(
          Effect.tapError(() => win32.basename(path).startsWith(".installing-") ? refused : Effect.void)
        )
    }))

describe.runIf(process.platform === "win32")("the browser's install on Windows", () => {
  // Each case that starts a browser sweeps the abandoned launch folders in LOCALAPPDATA's Temp folder: its own.
  beforeEach(ownLocalAppData)

  // On the live clock, as the build's start is waited for on it; long, as the stand-in and the decoys are copies of
  // Node.
  it.live(
    "installs a build in the release's archive form by the system's own tar, never one PATH or SystemRoot names, and runs it by default",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        const archive = yield* windowsArchiveOf(library)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        // First on PATH, and in the System32 of the folder SystemRoot names for this process, a tar.exe that records
        // its start, as the GNU tar of Git for Windows, first on PATH in its shell, unpacks nothing from C:\.
        const fromPath = yield* decoyTar(win32.join(parent, "path"))
        const otherRoot = win32.join(parent, "root")
        const fromRoot = yield* decoyTar(win32.join(otherRoot, "System32"))
        // Node from 26.14.0 ends as it starts, before any script, under a SystemRoot whose System32 lacks CryptoAPI's
        // provider, rsaenh.dll, which Windows loads by a path that starts with SystemRoot. The stand-in browser and the
        // decoys are Node programs started under this one, so it holds a copy of the system's.
        copyFileSync(
          win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "rsaenh.dll"),
          win32.join(otherRoot, "System32", "rsaenh.dll")
        )
        // A decoy run under this SystemRoot marks its start, so that a decoy's mark missing below means it never ran.
        const control = yield* decoyTar(win32.join(otherRoot, "control"))
        yield* withVariable(
          "SystemRoot",
          otherRoot,
          Effect.sync(() => spawnSync(win32.join(otherRoot, "control", "tar.exe"), { windowsHide: true }))
        )
        assert.isTrue(control(), "a decoy started under the decoy SystemRoot did not mark its start")
        const done = yield* withVariable(
          "PATH",
          `${win32.join(parent, "path")};${process.env["PATH"] ?? ""}`,
          withVariable("SystemRoot", otherRoot, BrowserBuilds.install(directory, library, usable, listUrl, runnable))
        )
        assert.isFalse(fromPath(), "the tar.exe PATH finds first was started")
        assert.isFalse(fromRoot(), "the tar.exe in the System32 SystemRoot names was started")
        assert.strictEqual(done.current, library)
        assert.isFalse(done.madeCurrentByAnother)
        const resolved = realpathSync.native(directory)
        assert.strictEqual(done.executablePath, win32.join(resolved, library, "chrome.exe"))
        // Read back as the default, its executable, which Node gives no execute bit on Windows, a file to run.
        const installed = Option.getOrThrow(yield* BrowserBuilds.current(directory, runnable))
        assert.strictEqual(installed.executablePath, win32.join(resolved, library, "chrome.exe"))
        assert.strictEqual(installed.build, listedBuild)
        assert.deepStrictEqual(readdirSync(directory).toSorted(), [library, defaultFile].toSorted())
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About 5 times its slowest green time measured on a hosted runner, 39.2 s.
    { timeout: 200_000 }
  )

  // On the live clock, as the build's start and the hold are waited for on it.
  it.live(
    "waits out another program's hold on a file in the build's folder, as a scanner's, and installs it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        // Held until the folder's rename is seen refused, then let go, so that the install must try it again.
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        const archive = yield* windowsArchiveOf(library, "answers", hold)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        let refusals = 0
        const done = yield* BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(
          onRefusedRename(Effect.sync(() => {
            refusals += 1
            writeFileSync(hold.release, "")
          })),
          Effect.ensuring(ended)
        )
        assert.isAbove(refusals, 0, "the rename was never refused")
        assert.strictEqual(done.current, library)
        const installed = Option.getOrThrow(yield* BrowserBuilds.current(directory, runnable))
        assert.strictEqual(installed.executablePath, win32.join(realpathSync.native(directory), library, "chrome.exe"))
        assert.deepStrictEqual(readdirSync(directory).toSorted(), [library, defaultFile].toSorted())
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  // On the live clock, as the build's start and the hold are waited for on it.
  it.live(
    "waits out another program's hold on a file in a build it refuses, as a scanner's, and deletes the build's folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        // Held until the folder's removal is seen refused twice, then let go: each try removes, and once refused,
        // makes the folder removable and removes again, so that only a try after a pause can find it let go.
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        // A build whose browser, started, says another version than the list gives, which the install refuses.
        const archive = yield* windowsArchiveOf(older, "answers", hold)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        let refusals = 0
        const { result, lines } = yield* logged(
          BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(
            onRefusedRemove(Effect.sync(() => {
              refusals += 1
              if (refusals === 2) writeFileSync(hold.release, "")
            })),
            Effect.provide(NodeServices.layer)
          )
        ).pipe(Effect.ensuring(ended))
        assert.isAtLeast(refusals, 2, "the folder's removal was not refused twice")
        assert.isTrue(Result.isFailure(result), "the build was installed")
        if (Result.isFailure(result)) assert.include(result.failure.message, `says it is ${older}`)
        assert.deepStrictEqual(readdirSync(directory).filter((name) => name.startsWith(".installing-")), [])
        assert.isFalse(
          lines.some(({ message }) => message.includes("could not be shown deleted")),
          "a folder was named left"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  // On the live clock, as the build's start and the rename's tries are waited for on it.
  it.live(
    "fails, naming the folder, where Windows refuses its rename past the wait, makes no default, and names what is left",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        // Held until the test ends it, long past the rename's wait.
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        const archive = yield* windowsArchiveOf(library, "answers", hold)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const { result, lines } = yield* logged(
          BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(Effect.provide(NodeServices.layer))
        ).pipe(Effect.ensuring(ended))
        assert.isTrue(Result.isFailure(result), "the build was installed")
        if (Result.isFailure(result)) {
          assert.match(
            result.failure.message,
            /Windows refused to rename .+\\\.installing-[0-9a-f]{12} for 10s, as it does while another program, such as a scanner, holds a file in it: PermissionDenied/u
          )
        }
        assert.isTrue(Option.isNone(yield* BrowserBuilds.current(directory, runnable)), "a default was written")
        assert.notInclude(readdirSync(directory), library)
        // The unpacked folder, which the hold kept from being deleted, named for the user to delete.
        assert.isTrue(
          lines.some(({ message }) => /\\\.installing-[0-9a-f]{12} could not be shown deleted/u.test(message)),
          "nothing named the folder left"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  // On the live clock, as the build's start and the removal's pause are waited for on it.
  it.live(
    "stops at once while it waits out a hold on a build it refuses, leaving the build's folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        // Held until the test ends it, long past the removal's wait.
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        // A build whose browser, started, says another version than the list gives, which the install refuses.
        const archive = yield* windowsArchiveOf(older, "answers", hold)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const refused = yield* Deferred.make<void>()
        const installing = yield* BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(
          onRefusedRemove(Deferred.succeed(refused, undefined).pipe(Effect.asVoid)),
          Effect.forkChild
        )
        // The hold is ended however this goes, an install that ends before any removal among it.
        const { interrupted, took } = yield* Effect.gen(function*() {
          const first = yield* Effect.race(
            Deferred.await(refused).pipe(Effect.as("refused" as const)),
            Fiber.await(installing).pipe(Effect.as("ended" as const))
          )
          assert.strictEqual(first, "refused", "the install ended before its folder's removal was refused")
          const stopped = Date.now()
          const ending = yield* Effect.andThen(Fiber.interrupt(installing), Fiber.await(installing))
          return { interrupted: ending, took: Date.now() - stopped }
        }).pipe(Effect.ensuring(ended))
        // Within a pause, at most a second, and the rest of the cleanup: far short of the 10 s the tries would take.
        assert.isBelow(took, 5_000, "the stop waited for the tries")
        // Ended by the stop and the refusal that started the cleanup.
        assert.isTrue(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause), "the stop was not seen")
        // The held folder, left for the user to delete, as the warning says.
        assert.lengthOf(readdirSync(directory).filter((name) => name.startsWith(".installing-")), 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  // On the live clock, as the build's start and the rename's pause are waited for on it.
  it.live(
    "stops at once while it waits out a hold, letting go of the lock and making no default",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        const archive = yield* windowsArchiveOf(library, "answers", hold)
        const { list } = yield* releases([{ version: library, archive, executable: "chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const refused = yield* Deferred.make<void>()
        const installing = yield* BrowserBuilds.install(directory, library, usable, listUrl, runnable).pipe(
          onRefusedRename(Deferred.succeed(refused, undefined).pipe(Effect.asVoid)),
          Effect.forkChild
        )
        // The hold is ended however this goes, an install that ends before any rename among it.
        const { interrupted, took } = yield* Effect.gen(function*() {
          const first = yield* Effect.race(
            Deferred.await(refused).pipe(Effect.as("refused" as const)),
            Fiber.await(installing).pipe(Effect.as("ended" as const))
          )
          assert.strictEqual(first, "refused", "the install ended before its folder's rename was refused")
          const stopped = Date.now()
          const ending = yield* Effect.andThen(Fiber.interrupt(installing), Fiber.await(installing))
          return { interrupted: ending, took: Date.now() - stopped }
        }).pipe(Effect.ensuring(ended))
        // Within a pause, at most a second, and the cleanup: far short of the 10 s the tries would take.
        assert.isBelow(took, 5_000, "the stop waited for the tries")
        // Ended by the stop, not by its own failure: it was still trying when stopped.
        assert.isTrue(
          Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause),
          "the install ended by itself"
        )
        assert.isTrue(Option.isNone(yield* BrowserBuilds.current(directory, runnable)), "a default was written")
        assert.notInclude(readdirSync(directory), library)
        // The lock is free: another install takes it at once.
        yield* OwnFiles.whileLocked(realpathSync.native(directory), ".lock", Duration.millis(500), "busy", Effect.void)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  // On the live clock, as the hold's end is waited for on it.
  it.live(
    "fails where the build's executable is not where the list says, before its hold is taken, which then has no end to wait for",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = win32.join(parent, "browsers")
        const { hold, ended } = holdIn(parent, Duration.minutes(2))
        const archive = yield* windowsArchiveOf(library, "answers", hold)
        // The install fails once unpacked, before it starts the build that would take the hold.
        const { list } = yield* releases([{ version: library, archive, executable: "bin/chrome.exe" }])
        const { listUrl, runnable, usable } = yield* usableOf(list, library)
        const result = yield* Effect.result(BrowserBuilds.install(directory, library, usable, listUrl, runnable))
        const ending = Date.now()
        yield* ended
        assert.isBelow(Date.now() - ending, 5_000, "the hold's end waited for a hold never taken")
        assert.isTrue(Result.isFailure(result), "the build was installed")
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, "its archive holds no executable where the list says")
        }
        assert.isFalse(existsSync(hold.holding), "the build started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 180_000 }
  )

  it.effect("starts no rename at or past the wait, though Windows would let it go just after, however late a pause ends", () =>
    Effect.gen(function*() {
      for (const late of [0, 250]) {
        // A clock moved by each pause alone, `late` past its end, so that a rename takes no time.
        const { clock, time } = handClock((moved) => (duration) =>
          Effect.sync(() => {
            moved.millis += Duration.toMillis(duration) + late
          })
        )
        const tries: Array<number> = []
        const fileSystem = FileSystem.makeNoop({
          rename: (from) =>
            Effect.suspend(() => {
              tries.push(time.millis)
              return time.millis < 10_200
                ? Effect.fail(PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: from
                }))
                : Effect.void
            })
        })
        const refused = yield* Effect.flip(
          BrowserBuilds.renameWhenFree("C:\\b\\.installing-0", "C:\\b\\1.0.0.0", (pause) => pause)
        ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideService(Clock.Clock, clock))
        assert.include(refused.message, "Windows refused to rename C:\\b\\.installing-0 for 10s", `late by ${late}`)
        assert.isBelow(Math.max(...tries), 10_000, `late by ${late}`)
        if (late === 0) {
          // Pauses of 50 ms doubling to 1 s, the last try at 9.55 s, the pause after it cut to the 0.45 s left.
          assert.deepStrictEqual(tries.slice(0, 6), [0, 50, 150, 350, 750, 1_550])
          assert.strictEqual(tries.at(-1), 9_550)
        }
      }
    }))

  // On the live clock, as the browser's start is waited for on it.
  it.live(
    "reads a browser's version as it says it started, never asking with --version, which starts Chromium there",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // A stand-in that ends 1, saying nothing, when asked with --version, so that a use of the switch fails this case:
        // Chromium on Windows starts as a browser there.
        const browser = win32.join(parent, "chrome.exe")
        yield* windowsProgram(browser, windowsBrowserScript(later))
        assert.strictEqual(yield* BrowserBuilds.versionOf(browser), later)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A program to make and one read: with the case below, which was one with it, 16.5 s at their slowest green time
    // measured on a hosted runner.
    { timeout: 120_000 }
  )

  // On the live clock, as the program's start is waited for on it.
  it.live(
    "says no version for a program that starts and never answers, as one that is no browser, within the limit",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const silent = win32.join(parent, "silent.exe")
        yield* windowsProgram(silent, "setInterval(() => {}, 1_000)\n")
        assert.include((yield* Effect.flip(versionWithin10s(silent))).message, "does not say its version")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A program to make and a read of 10 s: with the case above, which was one with it, 16.5 s at their slowest green
    // time measured on a hosted runner.
    { timeout: 120_000 }
  )

  // On the live clock, as the browser's start is waited for on it.
  it.live(
    "says no version for a browser that answers past the limit, though its start's own wait is longer",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const browser = win32.join(parent, "chrome.exe")
        yield* windowsProgram(browser, windowsBrowserScript(later, "answers", { answerAfter: Duration.seconds(15) }))
        assert.include((yield* Effect.flip(versionWithin10s(browser))).message, "does not say its version")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )

  // On the live clock, as the browser's start is waited for on it.
  it.live(
    "reads the version of a browser that says it started at 15 s, as a slow machine can take to start one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // Past the 10 s a version read had on Windows too, which a hosted runner took to start a stand-in.
        const browser = win32.join(parent, "chrome.exe")
        yield* windowsProgram(browser, windowsBrowserScript(later, "answers", { answerAfter: Duration.seconds(15) }))
        assert.strictEqual(yield* BrowserBuilds.versionOf(browser), later)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About 5 times the slowest green time measured on a hosted runner for the case that answers at 15 s, 21.3 s.
    { timeout: 150_000 }
  )

  // On the live clock, as the browser's start is waited for on it.
  it.live(
    "reads the version of a browser that says it in time and is slow to close, past the limit",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // Said at once, and closed some five seconds later, once the close is given up on and it is stopped.
        const browser = win32.join(parent, "chrome.exe")
        yield* windowsProgram(browser, windowsBrowserScript(later, "answers", { ignoresClose: true }))
        // Started once first, with this system's limit, so that the read timed below starts a program Windows has
        // started before: a first start can take seconds more, which a slow runner took, and which would come out of
        // the start's share of the limit, not the close's.
        assert.strictEqual(yield* BrowserBuilds.versionOf(browser), later)
        // Under the five seconds its close takes, so that a read whose limit held its close would be refused.
        const limit = Duration.millis(4_500)
        const started = yield* Clock.currentTimeMillis
        const said = yield* BrowserBuilds.versionOf(browser).pipe(
          Effect.provideService(BrowserBuilds.VersionLimit, limit)
        )
        assert.strictEqual(said, later)
        assert.isAbove((yield* Clock.currentTimeMillis) - started, Duration.toMillis(limit), "the close was not slow")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About 5 times its slowest green time measured on a hosted runner, 47.4 s, and its first start's.
    { timeout: 300_000 }
  )

  it.effect("reads a build whose executable Node gives no execute bit as the default, as a file to run", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const directory = win32.join(parent, "browsers")
      yield* Storage.openStateDirectory(directory, { refuseShared: true })
      // A build made in the private browser directory, which takes its list, as an install leaves one.
      const buildFolder = win32.join(directory, library)
      mkdirSync(buildFolder)
      const executable = win32.join(buildFolder, "chrome.exe")
      writeFileSync(executable, "x")
      assert.strictEqual(statSync(executable).mode & 0o111, 0)
      writeFileSync(win32.join(directory, defaultFile), JSON.stringify({ version: library, executable: "chrome.exe" }))
      const installed = Option.getOrThrow(yield* BrowserBuilds.current(directory, releaseRuns))
      assert.strictEqual(installed.executablePath, win32.join(realpathSync.native(directory), library, "chrome.exe"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe.runIf(process.platform === "win32")("the browser directory's setting on Windows", () => {
  it.effect("keeps a . or a .. in a path given in its extended form as written, for the open to refuse, making nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      // Written with either separator, as the path module splits on both.
      for (const [part, separator] of [[".", "\\"], ["..", "\\"], [".", "/"], ["..", "/"]] as const) {
        const directory = `${win32.toNamespacedPath(parent)}\\new${separator}${part}${separator}browsers`
        // The browser directory's door refuses it as the settings are read, by the rule on Windows' reading and
        // Node's, in words that name Node's reading, without the part, which is what `config show` gives; the
        // directory's own open refuses it the same way.
        const named = `Node, which opens it, reads it as ${win32.toNamespacedPath(directory)}`
        const shown = yield* xrio(["config", "show", "--browser-directory", directory])
        assert.strictEqual(shown.code, usageError, shown.stderr)
        assert.include(shown.stderr, "Node, which opens it, reads it as", part)
        const refused = yield* Effect.flip(Storage.openStateDirectory(directory, { refuseShared: true }))
        assert.strictEqual(refused.path, directory, part)
        assert.include(refused.reason, named, part)
        assert.deepStrictEqual(readdirSync(parent), [], part)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("atExecutable", () => {
  it("names a build's executable as a path xrio holds, whole on Windows from a drive's root, as the line's text otherwise", () => {
    const executable = "C:\\users\\me\\xrio#maps\\browser\\xrio.exe"
    const line = atExecutable("Installed Xrio Browser 150 at ", executable, "", "win32")
    assert.deepStrictEqual(line, [
      "Installed Xrio Browser 150 at ",
      { _tag: "HeldPath", path: executable, text: printableLine(executable), whole: true },
      ""
    ])
    assert.isFalse(typeof atExecutable("at ", executable, "", "linux")[1] === "string")
  })
})

/** What `effect` writes to standard output and standard error. */
const writtenBy = <E>(effect: Effect.Effect<void, E, Stdio.Stdio>) =>
  Effect.gen(function*() {
    const out = { stdout: "", stderr: "" }
    const collect = (to: "stdout" | "stderr") => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          out[to] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        })
      )
    yield* Effect.exit(
      effect.pipe(Effect.provide(Stdio.layerTest({ stdout: collect("stdout"), stderr: collect("stderr") })))
    )
    return out
  })

describe("the browser commands' lines", () => {
  // A nested executable in a build under a browser directory whose name holds a `#`, joined as Windows joins a path.
  const executable = BrowserBuilds.executableIn("C:\\builds#maps\\150.0.7800.1", "bin/chrome.exe", "win32")
  const shown = printableLine(executable)

  it("joins a nested executable with backslashes on Windows, and with `/` off Windows as before", () => {
    assert.strictEqual(executable, "C:\\builds#maps\\150.0.7800.1\\bin\\chrome.exe")
    assert.strictEqual(
      BrowserBuilds.executableIn("/home/me/builds", "bin/chrome", "linux"),
      "/home/me/builds/bin/chrome"
    )
  })

  it.effect("writes each line of xrio browser update and install, as the command writes it, with its executable whole on Windows", () =>
    Effect.gen(function*() {
      const ending = "; xrio runs it from the next Engine that starts"
      const lines: ReadonlyArray<readonly [OwnLine, string]> = [
        [
          updateLines.installedAlready("150.0.7800.1", executable, "", "win32"),
          `Xrio Browser 150.0.7800.1 is installed already, at ${shown}`
        ],
        [
          updateLines.meanwhile("150.0.7800.1", executable, "", "win32"),
          `Xrio Browser 150.0.7800.1, which another install installed meanwhile, is as new, at ${shown}`
        ],
        [
          updateLines.installed("150.0.7800.1", ", which replaces 149.0.7700.1,", executable, "", "win32"),
          `Installed Xrio Browser 150.0.7800.1, which replaces 149.0.7700.1, at ${shown}${ending}`
        ],
        [
          installLines.installedAlready("150.0.7800.1", executable, "", "win32"),
          `Xrio Browser 150.0.7800.1, the build this release pins, is installed already, at ${shown}`
        ],
        [
          installLines.meanwhile("150.0.7800.1", executable, "", "win32"),
          `Xrio Browser 150.0.7800.1, the build this release pins, which another install made the default meanwhile, `
          + `is at ${shown}`
        ],
        [
          installLines.madeDefault("150.0.7800.1", executable, ", in place of 149.0.7700.1", ending, "win32"),
          `Made Xrio Browser 150.0.7800.1, the build this release pins, installed already at ${shown}, the default, `
          + `in place of 149.0.7700.1${ending}`
        ],
        [
          installLines.installed("150.0.7800.1", executable, "", ending, "win32"),
          `Installed Xrio Browser 150.0.7800.1, the build this release pins, at ${shown}${ending}`
        ]
      ]
      for (const [line, expected] of lines) {
        const { stdout } = yield* writtenBy(writeOwnOutput(line))
        assert.strictEqual(stdout, `${expected}\n`)
      }
    }))

  it.effect("escapes a text beside a whole executable, as a config file's name that holds a format character", () =>
    Effect.gen(function*() {
      const wins = "; the config file C:\\work\\\u202Eevil.yaml still names the browser xrio runs, which wins over it"
      const { stdout } = yield* writtenBy(
        writeOwnOutput(updateLines.installedAlready("150", executable, wins, "win32"))
      )
      assert.notInclude(stdout, "\u202E")
      assert.include(stdout, shown)
      assert.include(stdout, printableLine(wins))
    }))

  it.effect("writes a busy lock's warning with its advice and both lock files, the folder cut by itself", () =>
    Effect.gen(function*() {
      const folder = "C:\\builds#maps"
      const line = OwnFiles.busyLine(
        "another install is busy",
        folder,
        `${folder}\\.lock`,
        `${folder}\\.lock-takeover`,
        "win32"
      )
      const { stderr } = yield* writtenBy(warn(line))
      assert.include(stderr, ": wait for it, or remove ")
      assert.include(
        stderr,
        ` ${printableLine(`${folder}\\.lock`)} and ${printableLine(`${folder}\\.lock-takeover`)} if none is`
      )
      assert.notInclude(stderr, `in ${folder}`)
    }))
})

describe("the install's rename refused past the wait", () => {
  it.effect("names the staging folder whole on Windows, with the wait and the reason, and as before off Windows", () =>
    Effect.gen(function*() {
      const folder = "C:\\builds#maps\\.installing-0a1b2c3d4e5f"
      const reason = "PermissionDenied: FileSystem.rename"
      const { stderr } = yield* writtenBy(warn(BrowserBuilds.renameRefused(folder, reason, "win32")))
      assert.strictEqual(
        stderr,
        `xrio: Windows refused to rename ${printableLine(folder)} for 10s, as it does while another program, such as `
          + `a scanner, holds a file in it: ${reason}\n`
      )
      // Off Windows the line is written exactly as the same text is.
      const off = yield* writtenBy(warn(BrowserBuilds.renameRefused(folder, reason, "linux")))
      const asText = yield* writtenBy(
        warn(
          `Windows refused to rename ${folder} for 10s, as it does while another program, such as a scanner, holds a `
            + `file in it: ${reason}`
        )
      )
      assert.strictEqual(off.stderr, asText.stderr)
    }))
})

describe("sayDatabaseStep", () => {
  it.effect("names the database's file whole on Windows where its path holds a #, and off Windows as the same line as one text", () =>
    Effect.gen(function*() {
      const browser = {
        names: { key: ["browser"], flag: "browser", variable: "XRIO_BROWSER_PATH", secret: false, kind: "program" },
        source: { _tag: "Flag" }
      } as const
      const said = (step: LocationDatabaseStep.Step, system: NodeJS.Platform) =>
        Effect.gen(function*() {
          const out = { stdout: "", stderr: "" }
          const collect = (to: "stdout" | "stderr") => () =>
            Sink.forEach((chunk: string | Uint8Array) =>
              Effect.sync(() => {
                out[to] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
              })
            )
          yield* Effect.exit(
            sayDatabaseStep(step, browser, system).pipe(
              Effect.provide(Stdio.layerTest({ stdout: collect("stdout"), stderr: collect("stderr") }))
            )
          )
          return out.stdout + out.stderr
        })
      const file = "C:\\Users\\me\\AppData\\Local\\xrio#maps\\GeoLite2-City.mmdb"
      const steps: ReadonlyArray<LocationDatabaseStep.Step> = [
        { _tag: "Fetched", file, version: "150.0.7800.1", buildEpoch: 0 },
        { _tag: "AsNew", file, version: "150.0.7800.1", buildEpoch: 0 },
        { _tag: "Failed", file, why: "the list cannot be read" }
      ]
      for (const step of steps) assert.include(yield* said(step, "win32"), file, step._tag)
      // A folder whose name starts with `u` after a backslash, which `printableLine` escapes, is escaped once.
      const users = "C:\\users\\me\\xrio#maps\\GeoLite2-City.mmdb"
      assert.strictEqual(
        yield* said({ _tag: "Failed", file: users, why: "the list cannot be read" }, "win32"),
        `xrio: The location database was not fetched, and ${printableLine(users)} is as it was: the list cannot be `
          + "read\n"
      )
      // Off Windows, and for a path a URL's cleaning would cut more of, as `main` wrote the line, the path in it.
      for (const other of [file, "C://reader@example.invalid/key?token=QUERYSECRET4821"]) {
        for (const system of ["linux", "win32"] as const) {
          if (system === "win32" && other === file) continue
          const failed = yield* said({ _tag: "Failed", file: other, why: "the list cannot be read" }, system)
          assert.notInclude(failed, "QUERYSECRET4821")
          assert.notInclude(failed, "#maps\\GeoLite2")
        }
      }
    }))

  it.effect("says why the step fetched nothing on standard error, nothing for the user's own file, and goes on", () =>
    Effect.gen(function*() {
      // A browser a flag names, as the update's `NamedBrowser` words it.
      const browser = {
        names: { key: ["browser"], flag: "browser", variable: "XRIO_BROWSER_PATH", secret: false, kind: "program" },
        source: { _tag: "Flag" }
      } as const
      for (const { line, why } of Object.values(skipLines)) {
        const out = { stdout: "", stderr: "" }
        const collect = (to: "stdout" | "stderr") => () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Effect.sync(() => {
              out[to] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
            })
          )
        const exit = yield* Effect.exit(
          sayDatabaseStep({ _tag: "Skipped", why }, browser).pipe(
            Effect.provide(Stdio.layerTest({ stdout: collect("stdout"), stderr: collect("stderr") }))
          )
        )
        assert.isTrue(Exit.isSuccess(exit), why._tag)
        assert.strictEqual(out.stderr, line ?? "", why._tag)
        assert.strictEqual(out.stdout, "", why._tag)
      }
    }))
})
