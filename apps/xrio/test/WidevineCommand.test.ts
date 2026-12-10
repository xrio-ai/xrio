// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { exportedSpans } from "@xrio-dev/driver/test/ExportedSpans"
import { SessionPool } from "@xrio-dev/engine"
import { unknownKey, unreadableOwnLibrary } from "@xrio-dev/engine/test/BuildFolder"
import {
  Cause,
  ConfigProvider,
  Console,
  Effect,
  Exit,
  FileSystem,
  Option,
  Schema,
  Scope,
  Sink,
  Stdio,
  Tracer
} from "effect"
import { Command } from "effect/cli"
import { realpathSync } from "node:fs"
import { format } from "node:util"
import { urlSecretsLeftOut } from "xrio-contract"
import { firstFfiRelease } from "xrio-contract/windows"
import { Place } from "../src/ConfigFile.ts"
import { engineUnavailable, usageError } from "../src/ExitCode.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import { serveCommand } from "../src/ServeCommand.ts"
import { versionToAskFor, widevineAtStart, widevineCommands } from "../src/WidevineCommand.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { ServeTakesWidevine } from "../src/WidevineRelease.ts"
import { zipOf } from "./Crx3Files.ts"
import { settingsRead } from "./ReadSettings.ts"
import { archiveOf, browserScript, releases } from "./ServedBuilds.ts"
import { fileOf, library, updateServer, version } from "./WidevineServer.ts"
import { xrio } from "./Xrio.ts"

/** The versions an update check's body gives. */
const CheckVersions = Schema.fromJsonString(Schema.Struct({
  request: Schema.Struct({ prodversion: Schema.String, updaterversion: Schema.String })
}))

/** The version this release is made for, as its Persona library gives it, and a later patch of it. */
const madeFor = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = madeFor.split(".").map(Number)
const later = `${major}.${minor}.${build}.${patch + 1}`

/** A sink for standard output or standard error that keeps what is written in `into`. */
const collect = (into: Array<string>) => () =>
  Sink.forEach((chunk: string | Uint8Array) =>
    Effect.sync(() => into.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
  )

/**
 * Runs `run` at the home folder `home`, with the variables `env` alone,
 * against a local update server that offers `file`, the module's by
 * default, and gives the versions each update check asked for, what was
 * written on standard output and on standard error, the console's lines
 * among them, as a command's help is printed, how `run` ended, and the
 * module's folder in the default Widevine folder.
 */
const withUpdateServer = <A, E, R>(
  home: string,
  env: Readonly<Record<string, string>>,
  run: Effect.Effect<A, E, R>,
  file: Uint8Array = fileOf()
) =>
  Effect.gen(function*() {
    const { asked, source } = yield* updateServer(file)
    const written = { stdout: [] as Array<string>, stderr: [] as Array<string> }
    const console = new Proxy(globalThis.console, {
      get: (target, key, receiver) =>
        key === "log" || key === "info"
          ? (...items: Array<unknown>) => written.stdout.push(`${format(...items)}\n`)
          : key === "error" || key === "warn"
          ? (...items: Array<unknown>) => written.stderr.push(`${format(...items)}\n`)
          : Reflect.get(target, key, receiver)
    })
    const exit = yield* Effect.exit(run.pipe(
      Effect.provideService(Console.Console, console),
      Effect.provideService(WidevineDownload.UpdateSource, source),
      Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      Effect.provide(Stdio.layerTest({ stdout: collect(written.stdout), stderr: collect(written.stderr) }))
    ))
    return {
      asked: asked.checks.map(({ body }) => Schema.decodeUnknownSync(CheckVersions)(body).request),
      written: written.stdout.join("") + written.stderr.join(""),
      stderr: written.stderr.join(""),
      exit,
      folder: joinedAsWritten(home, ".cache", "xrio", "widevine", version)
    }
  })

/**
 * `xrio browser widevine` run with `args` at the home folder `home`, with
 * the variables `env`, as `withUpdateServer` runs it.
 */
const widevineRun = (home: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) => {
  const [widevine] = widevineCommands
  return withUpdateServer(home, env, Command.runWith(widevine, { version: "test" })(args))
}

/** The exit code a run that ended with `exit` gives, as `main.ts` takes it from its `Exit` failure; 0 for a success. */
const codeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? 0 : Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => undefined,
    onSome: (error) =>
      typeof error === "object" && error !== null && "_tag" in error && error._tag === "Exit" && "code" in error
        ? error.code
        : undefined
  })

/** The message of the failure a run that ended with `exit` failed with, or none. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "" : Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "",
    onSome: (error) => (error instanceof Error ? error.message : String(error))
  })

/** `xrio browser widevine download` run with `args` at the home folder `home`, as `withUpdateServer` runs it. */
const downloaded = (home: string, args: ReadonlyArray<string>) => widevineRun(home, ["download", ...args])

/**
 * What `xrio serve` does for Widevine as it starts (`widevineAtStart`), with
 * the settings read at the home folder `home` with the variables `env`, as
 * `withUpdateServer` runs it, its update server offering `file`.
 */
const atStart = (home: string, env: Readonly<Record<string, string>>, file?: Uint8Array) =>
  Effect.gen(function*() {
    const place = { workingDirectory: home, platform: process.platform, home }
    const reads = Option.getOrThrow(yield* settingsRead(place, [], env))
    return yield* withUpdateServer(home, env, widevineAtStart(reads), file)
  })

/**
 * Folders for caches below the home folder `home` whose paths read as a URL
 * with user info, each with the secret no span may export: two as a path the
 * system resolved writes `https://` with one `/`, with a password, one with a
 * raw space in it and one with a raw `?` before its end; one whose `//`
 * starts a URL with no scheme, which the system resolves to a path of one
 * `/`, whose user info no longer reads as a URL's; and two with a raw `@` in
 * a query and in a fragment, whose secret is what follows it.
 */
const awkwardCaches: ReadonlyArray<{ readonly at: (home: string) => string; readonly secret: string }> = [
  { at: (home) => joinedAsWritten(home, "https:", "reader:sample password@example.test"), secret: "sample password" },
  {
    at: (home) => joinedAsWritten(home, "https:", "reader:sample-prefix?tail@example.test"),
    secret: "sample-prefix"
  },
  { at: (home) => `${home}//sample-user@example.test`, secret: "sample-user" },
  {
    at: (home) => joinedAsWritten(home, "https:", "example.test", "p?token=a@sample-query-tail"),
    secret: "sample-query-tail"
  },
  {
    at: (home) => joinedAsWritten(home, "https:", "example.test", "p#a@sample-fragment-tail"),
    secret: "sample-fragment-tail"
  }
]

/**
 * A module's file whose archive holds `_platform_specific` as a file and
 * as a folder, each a name of its own, so that writing it in place fails
 * once its files are being written.
 */
const clashingFile = () =>
  fileOf(zipOf([
    { name: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify({ version })) },
    { name: "_platform_specific", bytes: new TextEncoder().encode("a file") },
    { name: "_platform_specific/linux_x64/" },
    { name: WidevineFolder.libraryPath.join("/"), bytes: library }
  ]))

/** A home folder of the test's own, as the system resolves it. */
const homeFolder = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  return realpathSync(yield* fileSystem.makeTempDirectoryScoped())
})

// The download runs on Linux x64 alone, and the stand-in browsers below are scripts.
describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("xrio browser widevine download", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks the update server for the version the browser named says, a later patch than this release's", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
        const browser = joinedAsWritten(home, "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'Chromium 156.0.8078.999'\n", { mode: 0o700 })
        const { asked, folder, written } = yield* downloaded(home, ["--browser", browser])
        // The release's own version is 156.0.8078.80 or the like: the one asked for is the named browser's.
        assert.deepStrictEqual(asked, [{ prodversion: "156.0.8078.999", updaterversion: "156.0.8078.999" }])
        assert.include(written, "for browser version 156.0.8078.999 from Google's update server")
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineFolder.libraryPath)))
      }))

    it.effect("asks for the version of the build installed as this release's default, a later patch, with no browser named", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
        // A build of a later patch than this release's, installed as its default by `xrio browser update`.
        const older = joinedAsWritten(home, "chrome-older")
        yield* fileSystem.writeFileString(older, browserScript(`${major}.${minor}.${build - 1}.${patch}`), {
          mode: 0o755
        })
        const directory = joinedAsWritten(home, "browsers")
        const { list } = yield* releases([{ version: later, archive: yield* archiveOf(later) }])
        const updated = yield* xrio(
          ["browser", "update", "--release-list", list, "--browser-directory", directory, "--browser", older],
          { env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: "/nonexistent/xrio/own.mmdb" } }
        )
        assert.strictEqual(updated.code, 0, updated.stderr)
        const { asked, written } = yield* downloaded(home, ["--browser-directory", directory])
        assert.deepStrictEqual(asked, [{ prodversion: later, updaterversion: later }])
        assert.include(written, `for browser version ${later} from Google's update server`)
      }))

    it.effect("asks for the version this release is made for where no browser is named or installed", () =>
      Effect.gen(function*() {
        assert.strictEqual(yield* versionToAskFor(Option.none()), madeFor)
      }))

    it.effect("says which entry of this release's own Persona library it cannot read, and why", () =>
      Effect.gen(function*() {
        const { folder, refused } = yield* unreadableOwnLibrary
        const failed = yield* Effect.flip(
          versionToAskFor(Option.none()).pipe(Effect.provideService(SessionPool.OwnLibraryFolder, folder))
        )
        assert.include(
          failed.message,
          `The Persona library this release of xrio carries cannot be read: ${refused}: this release cannot read it: `
        )
        assert.include(failed.message, unknownKey)
      }))

    it.effect("refuses a browser that does not say its version", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const browser = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'a browser'\n", { mode: 0o700 })
        const failed = yield* Effect.flip(versionToAskFor(Option.some(browser)))
        assert.match(failed.message, /does not say its version/)
      }))

    it.effect("copies the module from the folder --from names, and says where it put it", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* homeFolder
        const from = joinedAsWritten(home, "chrome-module")
        const inner = joinedAsWritten(from, ...WidevineFolder.libraryPath.slice(0, -1))
        yield* fileSystem.makeDirectory(inner, { recursive: true })
        for (const at of [from, joinedAsWritten(from, "_platform_specific"), inner]) yield* fileSystem.chmod(at, 0o755)
        const elf = new Uint8Array(64)
        elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
        elf.set([0x3e, 0], 18)
        yield* fileSystem.writeFileString(
          joinedAsWritten(from, "manifest.json"),
          JSON.stringify({ version: "4.10.2830.0" })
        )
        yield* fileSystem.writeFile(joinedAsWritten(from, ...WidevineFolder.libraryPath), elf)
        yield* fileSystem.chmod(joinedAsWritten(from, "manifest.json"), 0o644)
        yield* fileSystem.chmod(joinedAsWritten(from, ...WidevineFolder.libraryPath), 0o644)
        // Chrome's own places are read only where no folder is named: a variable that names none usable stops nothing.
        const { asked, exit, written } = yield* widevineRun(home, ["copy", "--from", from], {
          XDG_CONFIG_HOME: "/nonexistent/\uFFFD"
        })
        assert.isTrue(Exit.isSuccess(exit), written)
        const folder = joinedAsWritten(home, ".cache", "xrio", "widevine", "4.10.2830.0")
        assert.strictEqual(written, `Copied Google's Widevine module 4.10.2830.0 from ${from} to ${folder}\n`)
        assert.deepStrictEqual(yield* fileSystem.readFile(joinedAsWritten(folder, ...WidevineFolder.libraryPath)), elf)
        // A copy asks nothing of the update server.
        assert.deepStrictEqual(asked, [])
        const missing = yield* widevineRun(home, ["copy", "--from", joinedAsWritten(home, "none")])
        assert.strictEqual(codeOf(missing.exit), 1)
        assert.include(missing.stderr, `No module can be copied from ${joinedAsWritten(home, "none")}: it is not there`)
      }))

    it.effect("names in each command's help the Node release that the refusal on an earlier Node names", () =>
      Effect.gen(function*() {
        const home = yield* homeFolder
        for (const command of ["download", "copy"]) {
          const { exit, written } = yield* widevineRun(home, [command, "--help"])
          assert.isTrue(Exit.isSuccess(exit), written)
          assert.include(written.replace(/\s+/gu, " "), `Linux x64 alone, on Node ${firstFfiRelease} or later`, command)
        }
      }))

    it.effect("says in each command's help that an Engine running takes the module at its next start", () =>
      Effect.gen(function*() {
        const home = yield* homeFolder
        for (const command of ["download", "copy"]) {
          const { exit, written } = yield* widevineRun(home, [command, "--help"])
          assert.isTrue(Exit.isSuccess(exit), written)
          assert.include(
            written.replace(/\s+/gu, " "),
            "loaded by every Session of an Engine started afterwards; an Engine already running takes it at its next "
              + "start",
            command
          )
        }
      }))

    it.effect("looks the Widevine folder up in a span of its own", () =>
      Effect.gen(function*() {
        const names: Array<string> = []
        const recording = Tracer.make({
          span: (options) => {
            names.push(options.name)
            return Tracer.nativeTracer.span(options)
          }
        })
        const home = yield* homeFolder
        const { exit } = yield* widevineRun(home, ["copy", "--from", joinedAsWritten(home, "none")]).pipe(
          Effect.withTracer(recording)
        )
        assert.strictEqual(codeOf(exit), 1)
        assert.include(names, "xrio.browser.widevine.widevineFolder")
      }))

    it.effect("downloads nothing as xrio serve starts where XRIO_WIDEVINE_DOWNLOAD is unset, empty or false", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (const env of [{}, { XRIO_WIDEVINE_DOWNLOAD: "false" }, { XRIO_WIDEVINE_DOWNLOAD: "" }]) {
          const home = yield* homeFolder
          const { asked, exit, written } = yield* atStart(home, env)
          assert.isTrue(Exit.isSuccess(exit), written)
          assert.deepStrictEqual(asked, [], JSON.stringify(env))
          assert.strictEqual(written, "")
          assert.isFalse(yield* fileSystem.exists(joinedAsWritten(home, ".cache")))
        }
      }))

    it.effect("downloads the module as xrio serve starts where XRIO_WIDEVINE_DOWNLOAD is true, saying so on standard error", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* homeFolder
        const { asked, exit, folder, stderr, written } = yield* atStart(home, { XRIO_WIDEVINE_DOWNLOAD: "true" })
        assert.isTrue(Exit.isSuccess(exit), written)
        assert.deepStrictEqual(asked, [{ prodversion: madeFor, updaterversion: madeFor }])
        // Standard output is left to the Engine's address alone.
        assert.strictEqual(written, stderr)
        assert.include(stderr, `Downloaded Google's Widevine module ${version} for browser version ${madeFor}`)
        assert.isTrue(yield* fileSystem.exists(joinedAsWritten(folder, ...WidevineFolder.libraryPath)))
      }))

    it.effect("refuses an XRIO_WIDEVINE_DOWNLOAD other than the words true and false before it asks anything", () =>
      Effect.gen(function*() {
        const home = yield* homeFolder
        // Effect's boolean settings take each of these but `maybe` for true or false: this one takes the words alone.
        for (const value of ["maybe", "1", "yes", "on", "TRUE", "True", "0", "no", " true"]) {
          const { asked, exit } = yield* atStart(home, { XRIO_WIDEVINE_DOWNLOAD: value })
          assert.strictEqual(
            failureOf(exit),
            "XRIO_WIDEVINE_DOWNLOAD takes true or false, written so, and nothing else",
            value
          )
          assert.deepStrictEqual(asked, [], value)
        }
      }))

    // Root may search whatever a mode keeps from others, so the third case's folder is not refused it.
    it.effect.skipIf(process.getuid?.() === 0)(
      "records each download step that fails as xrio serve starts on its span with the Widevine folder's path cut",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          // Each step's failure, set up in a Widevine folder below a path that holds user info, and the spans that
          // must record it.
          const cases: ReadonlyArray<{
            readonly set: (widevine: string) => Effect.Effect<void, unknown, FileSystem.FileSystem | Scope.Scope>
            readonly file?: Uint8Array
            readonly spans: ReadonlyArray<string>
            readonly says: string
          }> = [
            {
              // A link in the Widevine folder's place, which its opening refuses.
              set: (widevine) =>
                Effect.gen(function*() {
                  const elsewhere = `${widevine}-elsewhere`
                  yield* fileSystem.rename(widevine, elsewhere)
                  yield* fileSystem.symlink(elsewhere, widevine)
                }),
              spans: ["WidevineFolder.open"],
              says: "cannot be used: it is a link"
            },
            {
              // A file where the offered version's folder goes.
              set: (widevine) => fileSystem.writeFileString(joinedAsWritten(widevine, version), "not a folder"),
              spans: ["WidevineFolder.inPlace"],
              says: "is there and it is not a folder"
            },
            {
              // The offered version's folder, which this user may read but not search, so each look in it fails.
              set: (widevine) =>
                Effect.acquireRelease(
                  fileSystem.makeDirectory(joinedAsWritten(widevine, version), { mode: 0o600 }),
                  () => Effect.ignore(fileSystem.chmod(joinedAsWritten(widevine, version), 0o700))
                ),
              spans: ["WidevineFolder.entryAt", "WidevineFolder.checkModule", "WidevineFolder.inPlace"],
              says: "cannot be read: EACCES"
            },
            {
              set: () => Effect.void,
              file: clashingFile(),
              spans: ["WidevineFolder.writeFiles", "WidevineFolder.putInPlace"],
              says: "The module's files could not be written"
            }
          ]
          for (const { at, secret } of awkwardCaches) {
            for (const { file, set, says, spans } of cases) {
              const home = yield* homeFolder
              const caches = at(home)
              const widevine = joinedAsWritten(caches, "xrio", "widevine")
              yield* fileSystem.makeDirectory(widevine, { recursive: true, mode: 0o700 })
              yield* set(widevine)
              const { exit, failed, texts } = yield* exportedSpans(
                atStart(home, { XRIO_WIDEVINE_DOWNLOAD: "true", XDG_CACHE_HOME: caches }, file)
              )
              const refusal = Exit.isSuccess(exit) ? failureOf(exit.value.exit) : ""
              assert.include(refusal, says, Exit.isSuccess(exit) ? exit.value.written : Cause.pretty(exit.cause))
              assert.include(refusal, urlSecretsLeftOut, says)
              assert.notInclude(refusal, secret, says)
              for (
                const span of [
                  ...spans,
                  "WidevineDownload.download",
                  "xrio.browser.widevine.downloadFor",
                  "xrio.serve.widevine"
                ]
              ) {
                assert.include(failed, span, says)
              }
              assert.notInclude(texts, secret, says)
            }
          }
        }).pipe(Effect.scoped)
    )

    it.effect("says where it put the module, its folder's path cut, on standard error as xrio serve starts", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (const { at, secret } of awkwardCaches) {
          const home = yield* homeFolder
          const caches = at(home)
          yield* fileSystem.makeDirectory(caches, { recursive: true, mode: 0o700 })
          const env = { XRIO_WIDEVINE_DOWNLOAD: "true", XDG_CACHE_HOME: caches }
          // Downloaded, then found in place at the next start, whose update server offers the same file.
          const file = fileOf()
          for (const says of ["Downloaded Google's Widevine module", "already"]) {
            const { exit, stderr } = yield* atStart(home, env, file)
            assert.isTrue(Exit.isSuccess(exit), `${secret}: ${failureOf(exit)}`)
            assert.include(stderr, says, secret)
            assert.include(stderr, urlSecretsLeftOut, secret)
            assert.notInclude(stderr, secret)
          }
        }
      }).pipe(Effect.scoped))

    it.effect("xrio serve asks nothing of the update server until every setting is taken, and opens no state if it fails", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* homeFolder
        const stateDirectory = joinedAsWritten(home, "state")
        // As a package whose switch is on: from source, the command's own `widevineAtStart`.
        const serve = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
          withUpdateServer(
            home,
            { XRIO_STATE_DIRECTORY: stateDirectory, ...env },
            Command.runWith(serveCommand, { version: "test" })(args).pipe(
              Effect.provideService(ServeTakesWidevine, true)
            )
          )
        // A host off loopback with no server's key, and no browser named, each refused first.
        const offLoopback = yield* serve(["--host", "192.0.2.1"], { XRIO_WIDEVINE_DOWNLOAD: "true" })
        assert.strictEqual(codeOf(offLoopback.exit), usageError, offLoopback.written)
        assert.include(
          offLoopback.written,
          "--host 192.0.2.1 is not an IP address of this machine's loopback interface"
        )
        const noBrowser = yield* serve([], { XRIO_WIDEVINE_DOWNLOAD: "true" })
        assert.strictEqual(codeOf(noBrowser.exit), usageError, noBrowser.written)
        assert.deepStrictEqual([...offLoopback.asked, ...noBrowser.asked], [])
        // Every setting taken: the opt-in is read then, and one it refuses ends the start before any state is made.
        const browser = joinedAsWritten(home, "chrome")
        yield* fileSystem.writeFileString(browser, browserScript(madeFor), { mode: 0o700 })
        const refused = yield* serve(["--browser", browser], { XRIO_WIDEVINE_DOWNLOAD: "maybe" })
        assert.strictEqual(codeOf(refused.exit), engineUnavailable, refused.written)
        assert.include(refused.written, "XRIO_WIDEVINE_DOWNLOAD takes true or false")
        assert.notInclude(refused.written, "maybe")
        assert.isFalse(yield* fileSystem.exists(stateDirectory))
      }))

    it.effect.prop(
      "refuses any XRIO_WIDEVINE_DOWNLOAD but true, false and empty, before it asks anything, without writing it back",
      [
        Schema.String.check(
          Schema.isMinLength(1),
          Schema.makeFilter((value: string) => (value !== "true" && value !== "false") || "Expected neither word")
        )
      ],
      ([value]) =>
        Effect.gen(function*() {
          const home = yield* homeFolder
          const { asked, exit, written } = yield* atStart(home, { XRIO_WIDEVINE_DOWNLOAD: value })
          assert.strictEqual(
            failureOf(exit),
            "XRIO_WIDEVINE_DOWNLOAD takes true or false, written so, and nothing else"
          )
          assert.deepStrictEqual(asked, [])
          assert.strictEqual(written, "")
        }).pipe(Effect.scoped)
    )
  })
})
