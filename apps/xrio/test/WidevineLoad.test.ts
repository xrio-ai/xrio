// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { browserScript } from "@xrio-dev/driver/test/StandInBrowser"
import type { Engine } from "@xrio-dev/engine"
import { maxMindDb, temporaryFile } from "@xrio-dev/engine/test/MaxMindDb"
import { unusedPort } from "@xrio-dev/engine/test/Servers"
import { ConfigProvider, Effect, Fiber, FileSystem, Logger, Schedule } from "effect"
import { realpathSync } from "node:fs"
import { maxStartWarningLength } from "xrio-contract"
import { Place } from "../src/ConfigFile.ts"
import { engineUnavailable } from "../src/ExitCode.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import { withWidevineModule } from "../src/WidevineCommand.ts"
import * as WidevineFolder from "../src/WidevineFolder.ts"
import { EngineLoadsWidevine } from "../src/WidevineRelease.ts"
import { writeRecordedModule } from "./RecordedModule.ts"
import { browserScript as answeringBrowser } from "./ServedBuilds.ts"
import { placed } from "./WidevineModules.ts"
import { xrio } from "./Xrio.ts"

/** Commands whose Engine starts its browser in the command's own process. */
const startingCommands = [
  ["fetch", "https://example.com/", "--in-process"],
  ["serve", "--port", String(unusedPort)]
]

/** `text` as one word of a POSIX shell's, in single quotes, each of its own written as `'\''`. */
const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * What the browser of each of `startingCommands` found in its user data
 * directory's Widevine hint file as it started, or `none`, with `XDG_CACHE_HOME`
 * at `cache`, and `EngineLoadsWidevine` at `loads`, or its default where not
 * given; and what each wrote on standard error. The browser is a script that
 * keeps the hint file and exits, so that each command ends as a browser
 * that cannot start ends it.
 */
const hintsSeen = (cache: string, loads?: boolean) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    // With an apostrophe and a space, which the script quotes.
    const kept = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), "the browser's hint")
    const browser = yield* browserScript([
      "for argument; do case $argument in --user-data-dir=*) directory=${argument#--user-data-dir=} ;; esac; done",
      `cat "$directory/WidevineCdm/latest-component-updated-widevine-cdm" > ${shellWord(kept)} 2>/dev/null`
      + ` || echo none > ${shellWord(kept)}`,
      "exit 1"
    ].join("\n"))
    const locationDatabase = yield* temporaryFile(maxMindDb([]))
    const seen: Array<{ readonly hint: string; readonly stderr: string }> = []
    for (const command of startingCommands) {
      yield* fileSystem.remove(kept, { force: true })
      const run = xrio([...command, "--browser", browser, "--location-database", locationDatabase], {
        env: { XDG_CACHE_HOME: cache }
      })
      const ran = yield* (loads === undefined ? run : run.pipe(Effect.provideService(EngineLoadsWidevine, loads)))
      assert.strictEqual(ran.code, engineUnavailable, `${command.join(" ")}: ${ran.stderr}`)
      seen.push({ hint: (yield* fileSystem.readFileString(kept)).trim(), stderr: ran.stderr })
    }
    return seen
  })

/** What every warning of a module whose library was changed says, whatever its path. */
const notWhole = ` is not loaded: The module's ${WidevineFolder.libraryPath.join("/")} is not the library of `

/**
 * Folders for caches whose path a warning names, each as a folder's names
 * below the test's own, with the secret its warning must not hold, if any:
 * a name that holds `?` and `#`, as a plain path may; and names that read as
 * a URL with a password, one with a raw space in it, or a query, as a path
 * the system resolved writes `https://` with one `/`.
 */
const awkwardCaches: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly secret?: string }> = [
  { names: ["cache?part=1#2"], secret: "part=1" },
  { names: ["mnt", "cache#2"] },
  { names: ["https:", "reader:sample-password@example.test"], secret: "sample-password" },
  { names: ["https:", "reader:sample password@example.test"], secret: "sample password" },
  { names: ["https:", "example.test", "p?token=sample-token"], secret: "sample-token" }
]

/** Puts a module in the Widevine folder of the folder for caches `caches`, and changes its library since. */
const brokenModuleIn = (caches: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const module = yield* placed(joinedAsWritten(caches, "xrio", "widevine"), "4.10.2830.0")
    yield* fileSystem.writeFileString(joinedAsWritten(module, ...WidevineFolder.libraryPath), "changed")
  })

/** A folder for caches of the test's own, as the system resolves it, closed to others, and its Widevine folder. */
const cacheFolder = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const cache = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
  yield* fileSystem.chmod(cache, 0o700)
  return { cache, widevine: joinedAsWritten(cache, "xrio", "widevine") }
})

// Only Linux x64 builds of Xrio Browser load a module the user supplies, so the commands look for one there alone.
describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("the Widevine module's loading", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("xrio fetch and xrio serve name the module in place to the browser as it first starts", () =>
      Effect.gen(function*() {
        const { cache, widevine } = yield* cacheFolder
        const module = yield* placed(widevine, "4.10.2830.0")
        for (const { hint, stderr } of yield* hintsSeen(cache, true)) {
          assert.deepStrictEqual(JSON.parse(hint), { Path: module }, stderr)
          assert.notInclude(stderr, "Widevine")
        }
      }).pipe(Effect.scoped))

    it.effect("names the module the packed command's check writes, where the switch is on", () =>
      Effect.gen(function*() {
        const { cache, widevine } = yield* cacheFolder
        const module = writeRecordedModule(widevine, "4.10.2830.0")
        for (const { hint, stderr } of yield* hintsSeen(cache, true)) {
          assert.deepStrictEqual(JSON.parse(hint), { Path: module }, stderr)
        }
      }).pipe(Effect.scoped))

    it.effect("names none, and says nothing, where the Widevine folder holds no module", () =>
      Effect.gen(function*() {
        const { cache } = yield* cacheFolder
        for (const { hint, stderr } of yield* hintsSeen(cache, true)) {
          assert.strictEqual(hint, "none")
          assert.notInclude(stderr, "Widevine")
        }
      }).pipe(Effect.scoped))

    it.effect("names none where the module is not whole, and warns why", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { cache, widevine } = yield* cacheFolder
        const module = yield* placed(widevine, "4.10.2830.0")
        yield* fileSystem.writeFileString(joinedAsWritten(module, ...WidevineFolder.libraryPath), "changed")
        for (const { hint, stderr } of yield* hintsSeen(cache, true)) {
          assert.strictEqual(hint, "none")
          assert.include(stderr, `Google's Widevine module in ${module} is not loaded`)
        }
      }).pipe(Effect.scoped))

    // On the live clock, as `xrio` runs, which the layer gives: `xrio serve` in this process, on a stand-in browser.
    it.effect(
      "says in xrio status why the module in place was not loaded, its reason whole and its paths' secrets cut",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          for (const { names, secret } of awkwardCaches) {
            const { cache } = yield* cacheFolder
            const caches = joinedAsWritten(cache, ...names)
            yield* fileSystem.makeDirectory(caches, { recursive: true, mode: 0o700 })
            yield* brokenModuleIn(caches)
            const folder = realpathSync(yield* fileSystem.makeTempDirectoryScoped())
            const browser = joinedAsWritten(folder, "chrome")
            // Not Xrio Browser, so that the Engine reads no Persona library beside it.
            yield* fileSystem.writeFileString(browser, answeringBrowser("156.0.0.0", "refuses"), { mode: 0o700 })
            const env = {
              XDG_CACHE_HOME: caches,
              XRIO_STATE_DIRECTORY: joinedAsWritten(folder, "state"),
              XRIO_LOCATION_DATABASE: yield* temporaryFile(maxMindDb([]))
            }
            const place = { workingDirectory: folder, platform: process.platform, home: folder }
            const engine = yield* Effect.forkChild(
              xrio(["serve", "--port", "0", "--browser", browser], { env, place }).pipe(
                Effect.provideService(EngineLoadsWidevine, true)
              )
            )
            const said = yield* xrio(["status"], { env, place }).pipe(
              Effect.flatMap((ran) =>
                ran.stdout.includes(notWhole) ? Effect.succeed(ran.stdout) : Effect.fail(ran.stdout)
              ),
              Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 }),
              Effect.catch((stdout) =>
                Effect.sync(() => assert.fail(`xrio status never said why, for ${names.join("/")}: ${String(stdout)}`))
              )
            )
            yield* Fiber.interrupt(engine)
            assert.include(said, "It warned as it started: Google's Widevine module in ", names.join("/"))
            if (secret !== undefined) assert.notInclude(said, secret, names.join("/"))
          }
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )

    it.effect("logs each warning as it gives it, its reason whole and its paths' secrets cut", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const options: Engine.EngineOptions = {
          browser: { executablePath: "/opt/xrio/chrome", screen: { width: 1920, height: 1080 }, environment: {} },
          locationDatabase: "/var/xrio/location.mmdb",
          stateDirectory: "/var/xrio/state",
          allow: []
        }
        for (const { names, secret } of awkwardCaches) {
          const { cache } = yield* cacheFolder
          const caches = joinedAsWritten(cache, ...names)
          yield* fileSystem.makeDirectory(caches, { recursive: true, mode: 0o700 })
          yield* brokenModuleIn(caches)
          const logged: Array<string> = []
          const logger = Logger.make((log) => {
            if (log.logLevel === "Warn") logged.push(String(log.message))
          })
          const { options: given, warnings } = yield* withWidevineModule(options).pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provideService(Place, { workingDirectory: cache, platform: process.platform, home: cache }),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { XDG_CACHE_HOME: caches } })
            )
          )
          assert.deepStrictEqual(given, options)
          assert.deepStrictEqual(logged, warnings)
          assert.lengthOf(warnings, 1)
          const [warning = ""] = warnings
          assert.include(warning, notWhole, names.join("/"))
          if (secret !== undefined) assert.notInclude(warning, secret, names.join("/"))
        }
      }).pipe(Effect.scoped))

    it.effect("logs a warning past the contract's bound as it gives it, cut with its mark", () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { cache } = yield* cacheFolder
        // Two folders of 250 characters, so that the warning that names them is past 500.
        const caches = joinedAsWritten(cache, "a".repeat(250), "b".repeat(250))
        yield* fileSystem.makeDirectory(caches, { recursive: true, mode: 0o700 })
        yield* brokenModuleIn(caches)
        const logged: Array<string> = []
        const logger = Logger.make((log) => {
          if (log.logLevel === "Warn") logged.push(String(log.message))
        })
        const options: Engine.EngineOptions = {
          browser: { executablePath: "/opt/xrio/chrome", screen: { width: 1920, height: 1080 }, environment: {} },
          locationDatabase: "/var/xrio/location.mmdb",
          stateDirectory: "/var/xrio/state",
          allow: []
        }
        const { warnings } = yield* withWidevineModule(options).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(Place, { workingDirectory: cache, platform: process.platform, home: cache }),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { XDG_CACHE_HOME: caches } })
          )
        )
        assert.deepStrictEqual(logged, warnings)
        const [warning = ""] = warnings
        assert.isAtMost(warning.length, maxStartWarningLength)
        assert.match(warning, /\[cut: [\d,]+ more characters left out\]$/u)
      }).pipe(Effect.scoped))

    it.effect("names none while widevineShips is off, run from its source, whatever the Widevine folder holds", () =>
      Effect.gen(function*() {
        const { cache, widevine } = yield* cacheFolder
        writeRecordedModule(widevine, "4.10.2830.0")
        for (const { hint, stderr } of yield* hintsSeen(cache)) {
          assert.strictEqual(hint, "none")
          assert.notInclude(stderr, "Widevine")
        }
      }).pipe(Effect.scoped))
  })
})
