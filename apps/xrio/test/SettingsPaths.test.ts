// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Option, Redacted } from "effect"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join, sep } from "node:path"
import { keyText, load, Place } from "../src/ConfigFile.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import { comparable, engineOptionsFor, pathSettings, valuesOf } from "../src/Settings.ts"
import { settingsRead, settingsReadOrProblem } from "./ReadSettings.ts"

// Written to run on Windows too: every path is made with this system's separator, and a link to a folder is a
// junction there, which needs no privilege.

const key = Redacted.make("A".repeat(43))

/** The settings `xrio` reads, as `settingsRead` gives them, in `folder`, which is also the home folder, on this system. */
const readsIn = (folder: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  settingsRead({ workingDirectory: folder, platform: process.platform, home: folder }, args, env)

/** A setting's value as text: its own, or the one an option holds; none for a value of another kind. */
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : Option.isOption(value) ? textOf(Option.getOrUndefined(value)) : undefined

/**
 * A folder, as the system resolves it, of two folders, `first` and
 * `second`, each with a stand-in browser, a location database and a folder
 * below it, and `link`, a link to `first`, which `move` points at another.
 */
const folders = Effect.gen(function*() {
  const root = realpathSync.native(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
  const first = join(root, "first")
  const second = join(root, "second")
  for (const folder of [first, second]) {
    mkdirSync(join(folder, "below"), { recursive: true })
    writeFileSync(join(folder, "chrome"), "")
    writeFileSync(join(folder, "location.mmdb"), "")
  }
  const link = join(root, "link")
  symlinkSync(first, link, "junction")
  const move = (to: string) => {
    unlinkSync(link)
    symlinkSync(to, link, "junction")
  }
  return { root, first, second, link, move }
})

/**
 * The settings read with `args`, in `root`, with a state directory of its
 * own and, unless `args` names one, a browser, so that no default build is
 * looked for in a browser directory; the Engine's options for them, as
 * `xrio serve` makes them on `platform`, this system unless a case gives
 * another; and what it compares (`comparable`).
 */
const engineIn = (root: string, args: ReadonlyArray<string>, platform: NodeJS.Platform = process.platform) =>
  Effect.gen(function*() {
    const named = args.includes("--browser") ? [] : ["--browser", join(root, "first", "chrome")]
    const reads = Option.getOrThrow(
      yield* readsIn(root, ["--state-directory", join(root, "state"), ...args, ...named])
    )
    const settings = valuesOf(reads)
    const options = yield* engineOptionsFor(settings, Option.getOrThrow(settings.browser)).pipe(
      Effect.provideService(Place, { workingDirectory: root, platform, home: root })
    )
    return { settings, options, compared: comparable(reads, key, Option.some(options)) }
  })

/**
 * On Windows a path whose resolve would meet a link or a junction at its end, a browser directory given as one or a
 * file not made yet in one, is refused before anything resolves it (SettingsWindowsPaths.test.ts): there such a path
 * is spelled through the folder itself, and a link stands only before a file that is there.
 */
const linksRefusedAtTheirEnd = process.platform === "win32"

/**
 * On Windows, where through a share a file opens by a name with a separator at its end, a file a setting names so is
 * refused before anything opens it (SettingsWindowsPaths.test.ts); elsewhere the separator is kept.
 */
const separatorAfterFileRefused = process.platform === "win32"

/**
 * The problem the settings read with `args` in `folder` are refused with on `platform`, or "taken"; on Windows with
 * the variables its folders are read from, each a full path of Windows' that names nothing here.
 */
const problemIn = (folder: string, args: ReadonlyArray<string>, platform: NodeJS.Platform) =>
  Effect.map(
    settingsReadOrProblem(
      { workingDirectory: folder, platform, home: folder },
      args,
      platform === "win32"
        ? { XDG_CONFIG_HOME: "C:\\config", LOCALAPPDATA: "C:\\local" }
        : {}
    ),
    ({ problem }) => Option.match(problem, { onNone: () => "taken", onSome: ({ message }) => message })
  )

/**
 * The flags that name the browser and the location database in `folder`, and the browser directory `directory`,
 * `folder` itself unless a case gives another.
 */
const throughFolder = (folder: string, directory: string = folder) => [
  "--browser",
  join(folder, "chrome"),
  "--browser-directory",
  directory,
  "--location-database",
  join(folder, "location.mmdb")
]

describe("path settings", () => {
  it.effect("are the settings whose value is a path, each read as one", () =>
    Effect.gen(function*() {
      // Where each is resolved: the browser directory as read (`readSettings`), the browser and the location
      // database as the Engine's options are made (`engineOptionsFor`), and the state directory as Storage opens it.
      // A path setting added must be placed among these on purpose, and its case added to the tests below.
      assert.sameMembers([...pathSettings()], ["browser", "browserDirectory", "locationDatabase", "stateDirectory"])
      // Each reads a relative path given in its variable from the working directory, and no other setting does. The
      // folder as the system resolves it, as the browser directory is read, wherever the temporary folder is a link.
      const folder = realpathSync.native(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
      const relative = join("relative", "setting")
      const readAsPaths: Array<string> = []
      for (const read of Object.values(Option.getOrThrow(yield* readsIn(folder, [])))) {
        const { variable } = read.names
        if (variable === undefined) continue
        const reads = yield* readsIn(folder, [], { [variable]: relative })
        const found = Option.isSome(reads)
          ? Object.values(reads.value).find((each) => each.names === read.names)
          : undefined
        if (textOf(found?.value) === joinedAsWritten(folder, relative)) readAsPaths.push(keyText(read.names.key))
      }
      assert.sameMembers(readAsPaths, [...pathSettings()])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("are each one value however the path is written, and another folder's another", () =>
    Effect.gen(function*() {
      const { first, link, move, root, second } = yield* folders
      const cases: ReadonlyArray<readonly [string, string, string | undefined]> = [
        ["browser-directory", "browserDirectory", undefined],
        ["location-database", "locationDatabase", "location.mmdb"],
        // A file not made yet, in a folder that exists: the folder resolved, the rest as written.
        ["location-database", "locationDatabase", "later.mmdb"],
        ["browser", "browser", "chrome"]
      ]
      for (const [flag, name, entry] of cases) {
        const at = (folder: string) => entry === undefined ? folder : `${folder}${sep}${entry}`
        const valueAt = (path: string) =>
          Effect.map(engineIn(root, [`--${flag}`, path]), ({ compared }) => compared.values[name])
        const plain = yield* valueAt(at(first))
        const throughLink = !linksRefusedAtTheirEnd || (entry !== undefined && existsSync(at(first)))
        const spellings = [`${first}${sep}.`, `${first}${sep}below${sep}..`, ...(throughLink ? [link] : [])].map(at)
        // Windows reads a path's letters whatever their case, in the part that exists, a file's own name's among
        // them; a name not made yet is as written, so only its folder is spelled otherwise.
        if (process.platform === "win32") {
          spellings.push(existsSync(at(first)) ? at(first).toUpperCase() : at(first.toUpperCase()))
        }
        for (const spelled of spellings) {
          assert.deepStrictEqual(yield* valueAt(spelled), plain, `${name} at ${spelled}`)
        }
        const other = yield* valueAt(at(second))
        assert.notDeepEqual(other, plain, name)
        if (!throughLink) continue
        // The link moved to the other folder: that folder's value, though the path is written as before.
        move(second)
        assert.deepStrictEqual(yield* valueAt(at(link)), other, `${name} through the moved link`)
        move(first)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("are the files the Engine uses, which a link moved after they were read does not change", () =>
    Effect.gen(function*() {
      const { first, link, move, root, second } = yield* folders
      const directory = linksRefusedAtTheirEnd ? first : link
      const engine = yield* engineIn(root, throughFolder(link, directory))
      // What the Engine launches, installs in and opens: the first folder's, which is what it compares.
      assert.strictEqual(engine.options.browser.executablePath, join(first, "chrome"))
      assert.strictEqual(Option.getOrThrow(engine.settings.browserDirectory), first)
      assert.strictEqual(engine.options.locationDatabase, join(first, "location.mmdb"))
      // The location database's setting stays as written, for xrio browser update, which writes there: so an
      // update replaces a link at that path, and not the file it leads to.
      assert.strictEqual(engine.settings.locationDatabase, join(link, "location.mmdb"))
      move(second)
      // A command that names the first folder's files directly still compares equal: they are what the Engine
      // read and uses, wherever the link now leads.
      assert.deepStrictEqual((yield* engineIn(root, throughFolder(first))).compared, engine.compared)
      // One through the moved link names the second folder's, which the Engine does not use.
      const moved = yield* engineIn(root, throughFolder(link, linksRefusedAtTheirEnd ? second : link))
      for (const name of ["browser", "browserDirectory", "locationDatabase"]) {
        assert.notDeepEqual(moved.compared.values[name], engine.compared.values[name], name)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keep a separator after a browser named as a folder, so that it is refused as it was", () =>
    Effect.gen(function*() {
      const { first, link, root } = yield* folders
      const via = linksRefusedAtTheirEnd ? first : link
      if (!separatorAfterFileRefused) {
        // The system refuses a file followed by a separator, as a folder that is not there.
        const asFolder = `${join(first, "chrome")}${sep}`
        const engine = yield* engineIn(root, ["--browser", asFolder])
        assert.strictEqual(engine.options.browser.executablePath, asFolder)
        const file = yield* engineIn(root, ["--browser", join(first, "chrome")])
        assert.notDeepEqual(engine.compared.values["browser"], file.compared.values["browser"])
        // One not made yet: its folder resolved and the separator kept, so that a file made there later is refused
        // as the path as written refuses it, rather than run.
        const later = yield* engineIn(root, ["--browser", `${via}${sep}later${sep}`])
        assert.strictEqual(later.options.browser.executablePath, `${join(first, "later")}${sep}`)
      }
      // A folder that exists is one value with or without a separator after it.
      const directory = yield* engineIn(root, ["--browser-directory", `${via}${sep}`])
      assert.strictEqual(Option.getOrThrow(directory.settings.browserDirectory), first)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "refuse on Windows a path from a drive's current folder or from the current drive's root, as written, and take it elsewhere",
    () =>
      Effect.gen(function*() {
        const { root } = yield* folders
        const why = "it is not fully qualified, so Windows would read it from this process's current folder on that "
          + "drive, or from the root of its current drive: name it in full, as C:\\folder"
        const cases = [
          ["--location-database", "C:location.mmdb"],
          ["--location-database", "\\location.mmdb"],
          ["--browser-directory", "C:browsers"],
          ["--state-directory", "\\state"],
          // A drive's letter and a colon has no separator, but is not looked up in PATH as a name alone.
          ["--browser", "C:chrome.exe"]
        ] as const
        for (const [flag, path] of cases) {
          assert.strictEqual(yield* problemIn(root, [flag, path], "win32"), `${flag} cannot be used: ${why}`, path)
          // Elsewhere a backslash and a colon are a name's characters, read from the working directory; asked on a
          // host that is not Windows, since on Windows Storage's own doors read the path as Windows does, whatever
          // system the settings are read for.
          if (process.platform !== "win32") {
            assert.strictEqual(yield* problemIn(root, [flag, path], "linux"), "taken", path)
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuse on Windows a config file named from a drive's current folder or root, as the settings' paths are", () =>
    Effect.gen(function*() {
      const { root } = yield* folders
      const why = "it is not fully qualified, so Windows would read it from this process's current folder on that "
        + "drive, or from the root of its current drive: name it in full, as C:\\folder"
      for (const path of ["C:xrio.yaml", "\\xrio.yaml"]) {
        const loaded = (platform: NodeJS.Platform, flagged: Option.Option<string>, env: Record<string, string>) =>
          Effect.flip(load(flagged, [], { workingDirectory: root, platform, home: root })).pipe(
            Effect.map(({ message }) => message),
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
          )
        assert.strictEqual(yield* loaded("win32", Option.some(path), {}), `--config cannot be used: ${why}`, path)
        assert.strictEqual(
          yield* loaded("win32", Option.none(), { XRIO_CONFIG: path }),
          `XRIO_CONFIG cannot be used: ${why}`
        )
        // Elsewhere a name's characters, as for the settings above: no such file in the working directory.
        if (process.platform !== "win32") {
          assert.strictEqual(
            yield* loaded("linux", Option.some(path), {}),
            `No config file at ${path}, which --config names`
          )
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where a pipe can be served: opening its name, as a read of the file would, connects to the process serving it.
  it.effect.skipIf(process.platform !== "win32")(
    "refuse on Windows a config file named by a pipe's name, before anything opens it",
    () =>
      Effect.gen(function*() {
        const { root } = yield* folders
        let connections = 0
        const pipe = `\\\\.\\pipe\\xrio-config-${randomUUID()}`
        const server = createServer((socket) => {
          connections++
          socket.end()
        })
        yield* Effect.acquireRelease(
          Effect.callback<void>((resume) => {
            server.listen(pipe, () => resume(Effect.void))
          }),
          () =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void))
            })
        )
        const place = { workingDirectory: root, platform: "win32" as const, home: root }
        for (
          const [by, flagged, env] of [
            ["--config", Option.some(pipe), {}],
            ["XRIO_CONFIG", Option.none(), { XRIO_CONFIG: pipe }]
          ] as const
        ) {
          const message = yield* Effect.flip(load(flagged, [], place)).pipe(
            Effect.map((problem) => problem.message),
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
          )
          assert.match(message, /^The config file .* cannot be read: /u, by)
        }
        assert.strictEqual(connections, 0, "a read connected to the pipe")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // A link to a file asks for a privilege on Windows, where no program is known by the name it is started by.
  it.effect.skipIf(process.platform === "win32")(
    "keep a browser's own name as written on Linux, so that two links to one program stay two browsers",
    () =>
      Effect.gen(function*() {
        const { first, root } = yield* folders
        // As a snap's commands are: links to one program, which runs what the name it was started by says.
        const one = join(first, "one-browser")
        const other = join(first, "other-browser")
        symlinkSync(join(first, "chrome"), one)
        symlinkSync(join(first, "chrome"), other)
        const engine = yield* engineIn(root, ["--browser", one], "linux")
        assert.strictEqual(engine.options.browser.executablePath, one)
        const otherEngine = yield* engineIn(root, ["--browser", other], "linux")
        assert.notDeepEqual(otherEngine.compared.values["browser"], engine.compared.values["browser"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // A Chromium build on macOS loads its framework from beside the path it was started by, so it starts only by its
  // path inside its app.
  it.effect.skipIf(process.platform === "win32")(
    "resolve a browser's link on macOS to the file it leads to, through a linked folder too, one browser for both links",
    () =>
      Effect.gen(function*() {
        const { first, link, root } = yield* folders
        const one = join(first, "one-browser")
        const other = join(first, "other-browser")
        symlinkSync(join(first, "chrome"), one)
        symlinkSync(join(first, "chrome"), other)
        const engine = yield* engineIn(root, ["--browser", one], "darwin")
        assert.strictEqual(engine.options.browser.executablePath, join(first, "chrome"))
        const otherEngine = yield* engineIn(root, ["--browser", join(link, "other-browser")], "darwin")
        assert.strictEqual(otherEngine.options.browser.executablePath, join(first, "chrome"))
        assert.deepStrictEqual(otherEngine.compared.values["browser"], engine.compared.values["browser"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
