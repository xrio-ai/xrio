// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool } from "@xrio-ai/engine"
import { systemPath } from "@xrio-ai/engine/test/Paths"
import { Effect, FileSystem, Option, Schema } from "effect"
import { mkdirSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ErrorBody } from "xrio-contract"
import { releaseOf } from "../src/BrowserVersion.ts"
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

/** An older build of the library's major version, and one between it and the library's. */
const older = `${major}.${minor}.${build - 1}.${patch}`
const between = `${major}.${minor}.${build - 1}.${patch + 1}`

/** The identifiers of the builds: the pinned rebuild of `library`, the build it replaces, and the others'. */
const pinnedBuild = "1".repeat(16)
const replacedBuild = "2".repeat(16)
const laterBuild = "3".repeat(16)
const betweenBuild = "4".repeat(16)
const olderBuild = "5".repeat(16)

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
    standing: Schema.NullOr(Schema.Literals(["pinned", "newer", "older", "unknown"])),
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
 * Each file below `folder`, by its path, with its size, mode, and change and
 * modification times: what a write, a change of mode or a file added or
 * removed changes.
 */
const filesIn = (folder: string): Record<string, readonly [number, number, number, number]> =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted().map((name) => {
      const info = statSync(join(folder, name))
      return [name, [info.size, info.mode, info.mtimeMs, info.ctimeMs] as const]
    })
  )

/**
 * The variables of a run on the state directory `stateDirectory`, with the
 * release list `list` where given, no browser named, and the location
 * database a file of the user's own, so that only the browser is installed.
 */
const envOf = (stateDirectory: string, list: string | undefined) => ({
  XRIO_BROWSER_PATH: undefined,
  XRIO_STATE_DIRECTORY: stateDirectory,
  XRIO_LOCATION_DATABASE: "/nonexistent/xrio/own.mmdb",
  ...(list === undefined ? {} : { XRIO_RELEASE_LIST: list })
})

/**
 * A browser directory and a state directory of the test's own, and the
 * commands run on them: `xrio browser version`, `install` and `update`, each
 * with the release list `list` where given, which the state directory keeps
 * by its address, the pin `pinFile` gives where one does, and no browser
 * named unless `extra` names one, the location database a file of the
 * user's own, so that only the browser is installed. The state directory is
 * named through a link and a `..` after it, which the system reads from
 * where the link leads, as the Engine does: `state` is where it is.
 */
const setUp = (list?: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const scratch = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
    const directory = `${scratch}/browsers`
    yield* fileSystem.makeDirectory(`${scratch}/inner/deeper`, { recursive: true })
    yield* fileSystem.symlink(`${scratch}/inner/deeper`, `${scratch}/link`)
    const run = (args: ReadonlyArray<string>, pinFile?: string, stateDirectory = `${scratch}/link/../state`) =>
      xrio([...args, "--browser-directory", directory], {
        connection,
        env: envOf(stateDirectory, list),
        ...(pinFile === undefined ? {} : { pinFile })
      })
    return {
      scratch,
      directory,
      state: `${scratch}/inner/state`,
      version: (pinFile?: string, ...extra: ReadonlyArray<string>) => run(["browser", "version", ...extra], pinFile),
      /** `xrio browser version` on a state directory of its own, where no list was ever kept. */
      versionElsewhere: (pinFile: string, ...extra: ReadonlyArray<string>) =>
        run(["browser", "version", ...extra], pinFile, `${scratch}/elsewhere`),
      install: (pinFile: string) => run(["browser", "install"], pinFile),
      update: () => run(["browser", "update"])
    }
  })

describe.skipIf(process.platform === "win32")("xrio browser version", () => {
  it.effect(
    "names the pinned build installed, its release and a newer security build, reading the kept list and writing nothing",
    () =>
      Effect.gen(function*() {
        const archive = yield* archiveOf(library)
        const { asked, list } = yield* releases([
          {
            version: later,
            archive: yield* archiveOf(later),
            build: laterBuild,
            file: releaseFile(`browser-${later}`, later)
          },
          { version: library, archive, build: pinnedBuild, file: releaseFile(`browser-${library}-2`, library) }
        ])
        const pin = yield* pinOf(library, pinnedBuild, archive)
        const { directory, install, state, update, version } = yield* setUp(list)
        const installed = yield* install(pin)
        assert.strictEqual(installed.code, 0, installed.stderr)
        const pinnedAt = `${realpathSync(directory)}/${library}/chrome`
        // The state directory, and the requests made of the list's server, as the install left them.
        const kept = filesIn(state)
        const requests = asked.length

        const ran = yield* version(pin)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stderr, "")
        assert.strictEqual(
          ran.stdout,
          `Xrio Browser ${library}, from browser-${library}-2 (build ${pinnedBuild}), at ${pinnedAt}\n`
            + "It is the build this release of xrio pins\n"
            + `The release list kept here names a newer security build, Xrio Browser ${later}, from browser-${later} `
            + `(build ${laterBuild}): xrio browser update installs it\n`
        )
        const json = yield* version(pin, "--json")
        assert.strictEqual(json.code, 0, json.stderr)
        assert.deepStrictEqual(readReport(json.stdout.trim()).data, {
          path: pinnedAt,
          installed: true,
          version: library,
          build: pinnedBuild,
          release: `browser-${library}-2`,
          pinned: { version: library, build: pinnedBuild, release: `browser-${library}-2` },
          standing: "pinned",
          newer: { version: later, build: laterBuild, release: `browser-${later}` },
          next: "xrio browser update"
        })
        // Nothing of the state directory written, its database included, and nothing asked of the list's server. A
        // reader of a database in WAL mode makes SQLite's shared memory and log beside it where no Engine has them open,
        // the log empty.
        const after = filesIn(state)
        for (const [name, entry] of Object.entries(kept)) assert.deepStrictEqual(after[name], entry, name)
        const made = Object.keys(after).filter((name) => !(name in kept))
        assert.includeMembers(["engine.db-shm", "engine.db-wal"], made)
        assert.strictEqual(after["engine.db-wal"]?.[0] ?? 0, 0)
        assert.strictEqual(asked.length, requests)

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
        assert.strictEqual(newerJson.standing, "newer")
        assert.isNull(newerJson.newer)
        assert.isNull(newerJson.next)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("tells an older rebuild of the pinned version by the kept list's order, a security build or not", () =>
    Effect.gen(function*() {
      const archive = yield* archiveOf(library)
      const rebuilt = yield* archiveOf(library, { script: `${browserScript(library)}// rebuilt\n` })
      // The rebuild listed first, as the list's writer puts it before the build it replaces; neither fixed a security
      // issue, so that neither is one the update chooses.
      const { list } = yield* releases([
        {
          version: library,
          archive: rebuilt,
          build: pinnedBuild,
          file: releaseFile(`browser-${library}-2`, library),
          security: false
        },
        {
          version: library,
          archive,
          build: replacedBuild,
          file: releaseFile(`browser-${library}-1`, library),
          security: false
        }
      ])
      const { directory, install, version, versionElsewhere } = yield* setUp(list)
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
          + `It is older than the build this release of xrio pins, Xrio Browser ${library}, from browser-${library}-2 `
          + `(build ${pinnedBuild}): xrio browser install installs it\n`
      )
      const report = readReport((yield* version(pin, "--json")).stdout.trim()).data
      assert.strictEqual(report.standing, "older")
      assert.isNull(report.newer)
      assert.strictEqual(report.next, "xrio browser install")

      // With no list kept, which of the two is newer is not known, and no command is named, as one could go back.
      const unread = yield* versionElsewhere(pin)
      assert.strictEqual(unread.code, 0, unread.stderr)
      assert.strictEqual(
        unread.stdout,
        `Xrio Browser ${library} (build ${replacedBuild}), at ${realpathSync(directory)}/${library}/chrome\n`
          + `It is another build of the version this release of xrio pins, Xrio Browser ${library} (build `
          + `${pinnedBuild}), and the release list kept here does not say which of the two is newer\n`
      )
      const unreadJson = readReport((yield* versionElsewhere(pin, "--json")).stdout.trim()).data
      assert.strictEqual(unreadJson.standing, "unknown")
      assert.isNull(unreadJson.next)

      // An older build than the one installed pinned by an earlier release: newer, from the same list's order.
      const earlierPin = yield* pinOf(library, replacedBuild, archive)
      const again = yield* install(pin)
      assert.strictEqual(again.code, 0, again.stderr)
      const pinned = yield* version(pin)
      assert.match(pinned.stdout, /\nIt is the build this release of xrio pins\n$/u, pinned.stderr)
      const ahead = readReport((yield* version(earlierPin, "--json")).stdout.trim()).data
      assert.strictEqual(ahead.standing, "newer")
      assert.isNull(ahead.next)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names xrio browser install, not update, where the kept list's newer build is older than the pinned one", () =>
    Effect.gen(function*() {
      const olderArchive = yield* archiveOf(older)
      // A list that names no build as new as the one this release pins, as one kept before this release came out.
      const { list } = yield* releases([
        { version: between, archive: yield* archiveOf(between), build: betweenBuild },
        { version: older, archive: olderArchive, build: olderBuild }
      ])
      const { install, version } = yield* setUp(list)
      const installed = yield* install(yield* pinOf(older, olderBuild, olderArchive))
      assert.strictEqual(installed.code, 0, installed.stderr)
      const pin = yield* pinOf(library, pinnedBuild, yield* archiveOf(library))
      const ran = yield* version(pin)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.match(
        ran.stdout,
        new RegExp(
          `\\nIt is older than the build this release of xrio pins, Xrio Browser ${library.replaceAll(".", "\\.")} `
            + `\\(build ${pinnedBuild}\\): xrio browser install installs it\\n$`,
          "u"
        )
      )
      const report = readReport((yield* version(pin, "--json")).stdout.trim()).data
      assert.strictEqual(report.standing, "older")
      assert.isNull(report.newer)
      assert.strictEqual(report.next, "xrio browser install")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a browser a setting names from its build's file, and says it is not a build xrio installed", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const pin = yield* pinOf(library, pinnedBuild, yield* archiveOf(library))
      const { scratch, version } = yield* setUp()
      /** An unpacked build in `folder`, with the build file its archive carries beside its executable, `file`. */
      const unpacked = (folder: string, file: object) =>
        Effect.gen(function*() {
          yield* fileSystem.makeDirectory(`${scratch}/${folder}`)
          yield* fileSystem.writeFileString(`${scratch}/${folder}/chrome`, browserScript(library), { mode: 0o755 })
          yield* fileSystem.writeFileString(`${scratch}/${folder}/xrio-build.json`, JSON.stringify(file))
          return `${scratch}/${folder}/chrome`
        })
      const whole = yield* unpacked("unpacked", {
        version: library,
        build: pinnedBuild,
        variant: "release",
        personaSchema: 1
      })
      const ran = yield* version(pin, "--browser", whole)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `Xrio Browser ${library} (build ${pinnedBuild}), at ${whole}, which --browser names: not a build xrio `
          + "installed\nIt is the build this release of xrio pins\n"
      )
      const report = readReport((yield* version(pin, "--browser", whole, "--json")).stdout.trim())
      assert.isFalse(report.data.installed)
      assert.strictEqual(report.data.standing, "pinned")
      // A setting wins over any build installed, so no command is named.
      assert.isNull(report.data.next)

      // A build packed with its library alone, whose file gives its version and no identifier.
      const partial = yield* unpacked("library-only", { version: library, personaSchema: 1 })
      const versionOnly = yield* version(pin, "--browser", partial)
      assert.strictEqual(versionOnly.code, 0, versionOnly.stderr)
      assert.strictEqual(
        versionOnly.stdout,
        `Xrio Browser ${library}, at ${partial}, which --browser names: not a build xrio installed\n`
          + `It is of the version this release of xrio pins, Xrio Browser ${library} (build ${pinnedBuild}), and which `
          + "build it is cannot be told\n"
      )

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
      assert.isNull(otherJson.data.standing)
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

describe.runIf(process.platform === "win32")("xrio browser version on Windows", () => {
  it.effect("refuses a browser directory given as a junction, with a browser named, as xrio browser path does", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const root = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const target = join(root, "target")
      mkdirSync(target)
      const browser = join(root, "chrome.exe")
      writeFileSync(browser, "")
      const junction = join(root, "junction")
      symlinkSync(target, junction, "junction")
      const args = ["--browser", browser, "--browser-directory", junction]
      const path = yield* xrio(["browser", "path", ...args], { connection })
      const version = yield* xrio(["browser", "version", ...args], { connection })
      assert.strictEqual(path.code, usageError, path.stderr)
      assert.strictEqual(version.code, usageError, version.stderr)
      assert.strictEqual(version.stdout, "")
      assert.strictEqual(version.stderr, path.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/**
 * One part of a URL's path: any text without a `/`, of Unicode's characters
 * alone, but `.` and `..`, which a URL reads as a step within its path, so
 * that no download's URL holds them as a part, and Git takes neither as a
 * tag's name.
 */
const Part = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((part: string) => !part.includes("/") && part !== "." && part !== ".." && part.isWellFormed())
)

describe("the release a download is from", () => {
  it.prop("reads any tag from a GitHub release's download, however its URL encodes it", [Part, Part], ([tag, file]) => {
    const url = new URL(
      `https://github.com/o/r/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`
    )
    assert.strictEqual(releaseOf(url), tag)
  })

  it.prop(
    "reads none from a path that is not a release's download",
    [Schema.Array(Part)],
    ([parts]) => {
      const path = parts.map(encodeURIComponent).join("/")
      const url = new URL(`https://example.test/${path}`)
      if (url.pathname.includes("/releases/download/")) return
      assert.isUndefined(releaseOf(url))
    }
  )

  it("reads none from a release's folder with no file, or a file further down", () => {
    assert.isUndefined(releaseOf(new URL("https://github.com/o/r/releases/download/browser-1.2.3.4/")))
    assert.isUndefined(releaseOf(new URL("https://github.com/o/r/releases/download/browser-1.2.3.4/a/b.tar.xz")))
  })
})
