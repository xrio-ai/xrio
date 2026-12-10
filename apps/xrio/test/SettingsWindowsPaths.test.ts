// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { WindowsEntryCalls, WindowsSecurity } from "@xrio-dev/engine"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { servedPipe } from "@xrio-dev/engine/test/ServedPipe"
import { ConfigProvider, Duration, Effect, Option, Result } from "effect"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { folderNameOf, nameOf } from "xrio-contract/windows"
import { load, Place } from "../src/ConfigFile.ts"
import { browserFileOf, engineOptionsFor, valuesOf } from "../src/Settings.ts"
import { settingsReadOrProblem } from "./ReadSettings.ts"

/**
 * On Windows, every path setting the Engine uses is read at a door before
 * anything opens it (`Settings.resolvedSetting`), and one the door refuses,
 * as a pipe's name or a link at its end, is the setting's refusal, never
 * the path as written: opening a pipe's name connects to whatever process
 * serves it. Every case that names a pipe names one of its own and checks
 * that it made no connection to it.
 */

const onWindows = process.platform === "win32"

/** A new folder, as the system resolves it, removed with all it holds when the scope closes. */
const folder = Effect.acquireRelease(
  Effect.sync(() => realpathSync.native(mkdtempSync(join(tmpdir(), "settings-windows-paths-")))),
  (made) => Effect.sync(() => rmSync(win32.toNamespacedPath(made), { recursive: true, force: true }))
)

/** A pipe's name of this case's own, `\\.\pipe\<name>`, served for the scope, with how many connections it took. */
const pipeOfOwn = (label: string) =>
  Effect.gen(function*() {
    const name = `xrio-settings-${label}-${process.pid}-${Date.now()}`
    const served = yield* servedPipe(name)
    return { path: `\\\\.\\pipe\\${name}`, served }
  })

/** Time for the pipe's server to take a connection anything made. */
const connectionTime = Effect.promise(() => setTimeout(1_000))

/**
 * The settings read in `root` with `args`, with a state directory of their own, as a command that starts a browser
 * reads them unless `options` says otherwise, and the problem, if refused.
 */
const readIn = (
  root: string,
  args: ReadonlyArray<string>,
  options: { readonly resolveDefault?: boolean } = {}
) =>
  settingsReadOrProblem(
    { workingDirectory: root, platform: process.platform, home: root },
    ["--state-directory", join(root, "state"), ...args],
    {},
    options
  )

/** The problem the settings read in `root` with `args` are refused with, or "taken" where they are not. */
const refusedIn = (root: string, args: ReadonlyArray<string>) =>
  Effect.map(
    readIn(root, args),
    ({ problem }) => Option.match(problem, { onNone: () => "taken", onSome: ({ message }) => message })
  )

/**
 * What `effect` ends with: its failure's message, or "taken", with the value, where it succeeds; so that a case reads
 * the pipe's connections before it compares the words, and a case that fails shows first whether one was made.
 */
const outcomeOf = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(
    Effect.result(effect),
    (result) => Result.isFailure(result) ? result.failure.message : `taken: ${JSON.stringify(result.success)}`
  )

/** The Engine's options for the settings read in `root` with `args`, as `xrio serve` makes them, or their refusal. */
const engineOptionsIn = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const settings = valuesOf(Option.getOrThrow((yield* readIn(root, args)).reads))
    return yield* engineOptionsFor(settings, Option.getOrThrow(settings.browser)).pipe(
      Effect.provideService(Place, { workingDirectory: root, platform: process.platform, home: root })
    )
  })

/**
 * What the contract's rule on Windows' reading says of `path`, as Windows reads it, by `rule`, a folder's
 * (`folderNameOf`) unless the case gives a file's (`nameOf`), failing the case where it takes it.
 */
const ruleOf = (path: string, rule: typeof folderNameOf = folderNameOf) =>
  Effect.map(WindowsSecurity.reading(path), (reading) => {
    const named = rule(path, reading)
    assert.strictEqual(named._tag, "Refused", path)
    return named._tag === "Refused" ? named.reason : ""
  })

/**
 * What `NamedAloneLookup.ts`, run as a Node process of its own in `root` with `environment`, and `options` after the
 * name, prints of the browser named alone `chrome.exe`: the file found, or the refusal's words. On Windows Node's launch
 * adds variables of this process's to `environment`, its `PATH` among them where `environment` has no search path.
 */
const lookedUpAlone = (
  root: string,
  environment: Readonly<Record<string, string>>,
  options: ReadonlyArray<string> = []
) =>
  Effect.callback<string, Error>((resume) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(new URL("./NamedAloneLookup.ts", import.meta.url)), "chrome.exe", ...options],
      { cwd: root, timeout: 30_000, env: { ...environment } },
      (error, stdout) => resume(error === null ? Effect.succeed(stdout.trim()) : Effect.fail(error))
    )
    return Effect.sync(() => child.kill())
  })

/** Windows' own folder, which a Node process on Windows is given to start. */
const systemRoot = { SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows" }

/** Why a door refuses a path whose end is a link or a junction: a folder's (`ownFolder`) or a file's. */
const linkAtEnd = (ownFolder: boolean) =>
  "it is a link or a junction, so what the resolve opens at its end is what it leads to, which is not read before the "
  + `path is resolved: name ${ownFolder ? "the folder it leads to" : "what it leads to"}`

/** Why a config file whose entry is a link or a junction is refused. */
const configLinkRefused = "it is a link or a junction, which xrio does not follow to a config file on Windows: name "
  + "the file it leads to"

/**
 * What reading the config files ends with in `root`, which is also the home folder, as `xrio` reads them on Windows,
 * with `flagged` as `--config` and `env` as the variables, as `outcomeOf` gives it.
 */
const configIn = (root: string, flagged: Option.Option<string>, env: Readonly<Record<string, string>> = {}) =>
  outcomeOf(
    Effect.map(
      load(flagged, [], { workingDirectory: root, platform: "win32", home: root }),
      (files) => files.map(({ path, role }) => ({ path, role }))
    ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { ...env } })))
  )

describe.runIf(onWindows)("path settings and the browser's lookup, held to Windows' reading", () => {
  it.effect("refuse a pipe named as the browser directory, and a link to one, as the settings are read, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const pipe = yield* pipeOfOwn("directory")
      const link = join(root, "link")
      symlinkSync(pipe.path, link, "file")
      const ends = [
        yield* refusedIn(root, ["--browser-directory", pipe.path]),
        yield* refusedIn(root, ["--browser-directory", link])
      ]
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      assert.deepStrictEqual(ends, [
        `--browser-directory cannot be used: ${yield* ruleOf(pipe.path)}`,
        `--browser-directory cannot be used: ${linkAtEnd(true)}`
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a browser directory whose holding folder another account may change, as the settings are read, making nothing", () =>
    Effect.gen(function*() {
      // Another account could put a link to a pipe of its own at the directory's name between the read and the
      // resolve, which `xrio` makes before a command opens the folder.
      const root = yield* folder
      const shared = join(root, "shared")
      mkdirSync(shared)
      icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
      const problem = yield* refusedIn(root, ["--browser-directory", join(shared, "browsers")])
      assert.isFalse(existsSync(join(shared, "browsers")))
      assert.include(
        problem,
        `--browser-directory cannot be used: the folder it is in, ${
          win32.toNamespacedPath(shared)
        }: its access list lets S-1-5-32-545 (Users) add, rename or delete what `
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a pipe named as the browser, and a link to one, as the Engine's options are made, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const pipe = yield* pipeOfOwn("browser")
      const link = join(root, "chrome.exe")
      symlinkSync(pipe.path, link, "file")
      const ends = [
        yield* outcomeOf(engineOptionsIn(root, ["--browser", pipe.path])),
        yield* outcomeOf(engineOptionsIn(root, ["--browser", link]))
      ]
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      assert.deepStrictEqual(ends, [
        `The browser ${pipe.path} cannot be used: ${yield* ruleOf(pipe.path)}`,
        `The browser ${link} cannot be used: ${linkAtEnd(false)}`
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a pipe named as the location database, and a link to one, as the Engine's options are made, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const browser = join(root, "chrome.exe")
      writeFileSync(browser, "")
      const pipe = yield* pipeOfOwn("location")
      const link = join(root, "location.mmdb")
      symlinkSync(pipe.path, link, "file")
      const ends = [
        yield* outcomeOf(engineOptionsIn(root, ["--browser", browser, "--location-database", pipe.path])),
        yield* outcomeOf(engineOptionsIn(root, ["--browser", browser, "--location-database", link]))
      ]
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      assert.deepStrictEqual(ends, [
        `The location database ${pipe.path} cannot be used: ${yield* ruleOf(pipe.path)}`,
        `The location database ${link} cannot be used: ${linkAtEnd(false)}`
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "refuse a browser directory given as a junction, and a file not made yet in one, and take a file that is there through one",
    () =>
      Effect.gen(function*() {
        const root = yield* folder
        const target = join(root, "target")
        mkdirSync(target)
        writeFileSync(join(target, "chrome.exe"), "")
        writeFileSync(join(target, "location.mmdb"), "")
        const junction = join(root, "junction")
        symlinkSync(target, junction, "junction")
        assert.strictEqual(
          yield* refusedIn(root, ["--browser-directory", junction]),
          `--browser-directory cannot be used: ${linkAtEnd(true)}`
        )
        // The resolve of a file not made yet ends at the nearest part of it that is there: the junction.
        const later = join(junction, "later.mmdb")
        const refused = yield* Effect.flip(
          engineOptionsIn(root, ["--browser", join(target, "chrome.exe"), "--location-database", later])
        )
        assert.strictEqual(
          refused.message,
          `The location database ${later} cannot be used: ${
            win32.toNamespacedPath(junction)
          }, the nearest part of it that is there, is a link or a junction, so what the resolve opens at its end is what `
            + "it leads to, which is not read before the path is resolved: name the path through what it leads to"
        )
        // A file that is there is no link at the path's end, though a junction is above it.
        const taken = yield* engineOptionsIn(root, [
          "--browser",
          join(junction, "chrome.exe"),
          "--location-database",
          join(junction, "location.mmdb")
        ])
        assert.strictEqual(taken.browser.executablePath, join(target, "chrome.exe"))
        assert.strictEqual(taken.locationDatabase, join(target, "location.mmdb"))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("pass over a search path's entry Windows reads as a pipe, looking at nothing in it, and name it where the browser is found nowhere", () =>
    Effect.gen(function*() {
      const root = yield* folder
      // The file the look would look at in the entry is the pipe `<name>\chrome.exe`, served here.
      const name = `xrio-settings-search-${process.pid}-${Date.now()}`
      const served = yield* servedPipe(`${name}\\chrome.exe`)
      const entry = `\\\\.\\pipe\\${name}`
      const holds = join(root, "bin")
      mkdirSync(holds)
      writeFileSync(join(holds, "chrome.exe"), "")
      const place = { workingDirectory: root, platform: process.platform, home: root }
      const lookedUp = (path: string) =>
        outcomeOf(browserFileOf("chrome.exe", path).pipe(Effect.provideService(Place, place)))
      const ends = [yield* lookedUp(`${entry};${holds}`), yield* lookedUp(entry)]
      yield* connectionTime
      assert.strictEqual(served.connections(), 0)
      assert.deepStrictEqual(ends, [
        `taken: ${JSON.stringify(join(holds, "chrome.exe"))}`,
        `The browser chrome.exe is in none of PATH's folders, ${entry}. Passed over, as Windows would not read it as `
        + `written: ${entry}, since ${yield* ruleOf(entry)}. Name it by its path, or put it in one of them`
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "pass over a search path's relative entry, which Windows reads from this process's current folder, and take the next",
    () =>
      Effect.gen(function*() {
        const root = yield* folder
        for (const held of ["tools", "bin"]) {
          mkdirSync(join(root, held))
          writeFileSync(join(root, held, "chrome.exe"), "")
        }
        const place = { workingDirectory: root, platform: process.platform, home: root }
        const found = yield* browserFileOf("chrome.exe", `tools;${join(root, "bin")}`).pipe(
          Effect.provideService(Place, place)
        )
        assert.strictEqual(found, join(root, "bin", "chrome.exe"))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuse a browser found in the search path as a link to a pipe, before anything follows it, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const pipe = yield* pipeOfOwn("search-link")
      const holds = join(root, "bin")
      mkdirSync(holds)
      const link = join(holds, "chrome.exe")
      symlinkSync(pipe.path, link, "file")
      const place = { workingDirectory: root, platform: process.platform, home: root }
      const ends = [yield* outcomeOf(browserFileOf("chrome.exe", holds).pipe(Effect.provideService(Place, place)))]
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      assert.deepStrictEqual(ends, [`The browser ${link} cannot be used: ${linkAtEnd(false)}`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a location database below a part Windows reads as a device, naming the part, before it is opened", () =>
    Effect.gen(function*() {
      const root = yield* folder
      writeFileSync(join(root, "chrome.exe"), "")
      const device = join(root, "NUL")
      const database = join(device, "location.mmdb")
      assert.strictEqual(
        yield* outcomeOf(
          engineOptionsIn(root, ["--browser", join(root, "chrome.exe"), "--location-database", database])
        ),
        `The location database ${database} cannot be used: its part ${device}: ${yield* ruleOf(device)}`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "refuse a browser, a location database and a browser directory that Windows and Node read as two entries, ending in a period",
    () =>
      Effect.gen(function*() {
        const root = yield* folder
        // `bin` and `bin.` are two folders, each with its own browser and database; Windows reads `bin.\chrome.exe` as
        // `bin\chrome.exe`, and Node's file calls open `bin.\chrome.exe`.
        for (const made of ["bin", "bin."]) {
          mkdirSync(win32.toNamespacedPath(join(root, made)))
          writeFileSync(win32.toNamespacedPath(join(root, made, "chrome.exe")), made)
          writeFileSync(win32.toNamespacedPath(join(root, made, "location.mmdb")), made)
        }
        const dotted = join(root, "bin.")
        const ends = [
          yield* outcomeOf(engineOptionsIn(root, ["--browser", join(dotted, "chrome.exe")])),
          yield* outcomeOf(
            engineOptionsIn(root, [
              "--browser",
              join(root, "bin", "chrome.exe"),
              "--location-database",
              join(dotted, "location.mmdb")
            ])
          ),
          yield* refusedIn(root, ["--browser-directory", dotted])
        ]
        for (const end of ends) assert.include(end, ", another entry: name it as Windows reads it")
        assert.match(ends[0] ?? "", /^The browser /u)
        assert.match(ends[1] ?? "", /^The location database /u)
        assert.match(ends[2] ?? "", /^--browser-directory cannot be used: /u)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuse a browser and a location database written with a separator at the end, on a drive and through a share", () =>
    Effect.gen(function*() {
      const root = yield* folder
      writeFileSync(join(root, "chrome.exe"), "")
      writeFileSync(join(root, "location.mmdb"), "")
      // Through a share Windows opens a file by a name with a separator at its end; refused before anything opens it.
      const share = `\\\\localhost\\${root[0]}$\\${root.slice(3)}`
      for (const base of [root, share]) {
        const browser = `${join(base, "chrome.exe")}\\`
        assert.strictEqual(
          yield* outcomeOf(engineOptionsIn(root, ["--browser", browser])),
          `The browser ${browser} cannot be used: ${yield* ruleOf(browser, nameOf)}`
        )
        const database = `${join(base, "location.mmdb")}\\`
        assert.strictEqual(
          yield* outcomeOf(
            engineOptionsIn(root, ["--browser", join(root, "chrome.exe"), "--location-database", database])
          ),
          `The location database ${database} cannot be used: ${yield* ruleOf(database, nameOf)}`
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a config file named as a pipe, or as a link to one, by --config or XRIO_CONFIG, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const pipe = yield* pipeOfOwn("config")
      const link = join(root, "linked.yaml")
      symlinkSync(pipe.path, link, "file")
      const ends = [
        yield* configIn(root, Option.some(pipe.path)),
        yield* configIn(root, Option.none(), { XRIO_CONFIG: pipe.path }),
        yield* configIn(root, Option.some(link)),
        yield* configIn(root, Option.none(), { XRIO_CONFIG: link })
      ]
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      const pipeRefused = `The config file ${pipe.path} cannot be read: ${yield* ruleOf(pipe.path, nameOf)}`
      const linkRefused = `The config file ${link} cannot be read: ${configLinkRefused}`
      assert.deepStrictEqual(ends, [pipeRefused, pipeRefused, linkRefused, linkRefused])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a working directory's xrio.yaml that is a link to a pipe, beside the user's own file or none, connecting to none", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const pipe = yield* pipeOfOwn("folder-config")
      const inFolder = join(root, "xrio.yaml")
      symlinkSync(pipe.path, inFolder, "file")
      const refused = `The config file ${inFolder} cannot be read: ${configLinkRefused}`
      // None of the user's own: the working directory's file is read at once.
      const alone = yield* configIn(root, Option.none())
      // The user's own file found first: the working directory's is compared with it before it is read.
      const own = join(root, ".config", "xrio", "xrio.yaml")
      mkdirSync(join(root, ".config", "xrio"), { recursive: true })
      writeFileSync(own, "{}\n")
      const besideOwn = yield* configIn(root, Option.none())
      yield* connectionTime
      assert.strictEqual(pipe.served.connections(), 0)
      assert.deepStrictEqual([alone, besideOwn], [refused, refused])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuse a config file written with a separator at the end, on a drive and through a share", () =>
    Effect.gen(function*() {
      const root = yield* folder
      writeFileSync(join(root, "named.yaml"), "{}\n")
      // Through a share Windows opens a file by a name with a separator at its end; refused before anything opens it.
      const share = `\\\\localhost\\${root[0]}$\\${root.slice(3)}`
      for (const base of [root, share]) {
        const named = `${join(base, "named.yaml")}\\`
        assert.strictEqual(
          yield* configIn(root, Option.some(named)),
          `The config file ${named} cannot be read: ${yield* ruleOf(named, nameOf)}`
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("take, for a command that starts no browser, a browser directory its door refuses, as written and unopened", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const shared = join(root, "shared")
      mkdirSync(shared)
      icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
      const directory = join(shared, "browsers")
      const read = yield* readIn(root, ["--browser-directory", directory], { resolveDefault: false })
      assert.isTrue(Option.isNone(read.problem))
      const reads = Option.getOrThrow(read.reads)
      assert.deepStrictEqual(reads.browserDirectory.value, Option.some(directory))
      assert.isFalse(existsSync(directory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "take, for a read without the default build, a browser directory as written, waiting on no read of it that stalls",
    () =>
      Effect.gen(function*() {
        const root = yield* folder
        const directory = join(root, "browsers")
        // Every call of Windows' about an entry stalls for 30 seconds, as on a share that stalls at an open: a read
        // that waited on one would not end within the case's bound.
        const stalled = WindowsEntryCalls.throughWorker(new URL("./EveryCallStalls.ts", import.meta.url))
        const read = yield* readIn(root, ["--browser-directory", directory], { resolveDefault: false }).pipe(
          Effect.provideService(WindowsEntryCalls.Calls, stalled),
          Effect.timeout(Duration.seconds(10))
        )
        assert.isTrue(Option.isNone(read.problem))
        assert.deepStrictEqual(Option.getOrThrow(read.reads).browserDirectory.value, Option.some(directory))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("pass over a search path entry that Windows and Node read as two folders, naming it", () =>
    Effect.gen(function*() {
      const root = yield* folder
      // The browser is in `bin` alone; Windows reads `bin.` as `bin`, and Node's file calls would look in `bin.`.
      mkdirSync(join(root, "bin"))
      writeFileSync(join(root, "bin", "chrome.exe"), "")
      const entry = join(root, "bin.")
      const place = { workingDirectory: root, platform: process.platform, home: root }
      const refused = yield* outcomeOf(browserFileOf("chrome.exe", entry).pipe(Effect.provideService(Place, place)))
      assert.include(
        refused,
        `Passed over, as Windows would not read it as written: ${entry}, since Windows reads it as `
      )
      assert.include(refused, ", another entry: name it as Windows reads it")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("find a browser named alone in the search path Windows gives as Path, when no search path is given", () =>
    Effect.gen(function*() {
      const root = yield* folder
      const holds = join(root, "bin")
      mkdirSync(holds)
      writeFileSync(join(holds, "chrome.exe"), "")
      // A process given its search path as Windows gives it, `Path`, and no `PATH`.
      assert.strictEqual(yield* lookedUpAlone(root, { Path: holds, ...systemRoot }), join(holds, "chrome.exe"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("look in no folder for a browser named alone when no search path is given, and say so", () =>
    Effect.gen(function*() {
      // One in the working directory, which a lookup that read a folder without a search path would find. The process
      // removes its own search path, which Node's launch gives it from this one's though its environment has none.
      const root = yield* folder
      writeFileSync(join(root, "chrome.exe"), "")
      assert.strictEqual(
        yield* lookedUpAlone(root, systemRoot, ["--no-search-path"]),
        "The browser chrome.exe is looked for in no folder, since PATH is unset, and on Windows a name alone is looked "
          + "up in PATH's folders alone. Name it by its path, or set PATH to folders that hold it"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
