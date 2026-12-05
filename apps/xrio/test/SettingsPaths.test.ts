// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Option, Redacted } from "effect"
import { Command } from "effect/cli"
import { mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import { keyText, Place } from "../src/ConfigFile.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import {
  comparable,
  engineOptionsFor,
  pathSettings,
  type Reads,
  readSettings,
  settingsFlags,
  valuesOf
} from "../src/Settings.ts"

// Written to run on Windows too: every path is made with this system's separator, and a link to a folder is a
// junction there, which needs no privilege.

const key = Redacted.make("A".repeat(43))

/**
 * The settings `xrio` reads with the command line `args` and the variables
 * `env`, in `folder`, which is also the home folder, with no config file, as
 * every command reads them (`readSettings`); none where it refuses them.
 */
const readsIn = (folder: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function*() {
    const found: Array<Reads> = []
    const probe = Command.make(
      "probe",
      { settings: settingsFlags },
      ({ settings: flags }) =>
        Effect.map(readSettings(Option.none(), flags), ({ reads }) => {
          found.push(reads)
        })
    )
    const exit = yield* Effect.exit(Command.runWith(probe, { version: "test" })(args))
    return exit._tag === "Success" ? Option.fromNullishOr(found[0]) : Option.none<Reads>()
  }).pipe(
    Effect.provideService(Place, { workingDirectory: folder, platform: process.platform, home: folder }),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )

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
 * `xrio serve` makes them; and what it compares (`comparable`).
 */
const engineIn = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const named = args.includes("--browser") ? [] : ["--browser", join(root, "first", "chrome")]
    const reads = Option.getOrThrow(
      yield* readsIn(root, ["--state-directory", join(root, "state"), ...args, ...named])
    )
    const settings = valuesOf(reads)
    const options = yield* engineOptionsFor(settings, Option.getOrThrow(settings.browser))
    return { settings, options, compared: comparable(reads, key, Option.some(options)) }
  })

/** The flags that name the browser, the browser directory and the location database in `folder`. */
const throughFolder = (folder: string) => [
  "--browser",
  join(folder, "chrome"),
  "--browser-directory",
  folder,
  "--location-database",
  join(folder, "location.mmdb")
]

describe("path settings", () => {
  it.effect("are the settings whose value is a path, each read as one", () =>
    Effect.gen(function*() {
      // Where each is resolved: the browser directory and the location database as read (`readSettings`), the
      // browser's folder as it is launched (`browserFileOf`), and the state directory as Storage opens it. A path
      // setting added must be placed among these on purpose, and its case added to the tests below.
      assert.sameMembers([...pathSettings()], ["browser", "browserDirectory", "locationDatabase", "stateDirectory"])
      // Each reads a relative path given in its variable from the working directory, and no other setting does.
      const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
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
        const valueAt = (folder: string) =>
          Effect.map(engineIn(root, [`--${flag}`, at(folder)]), ({ compared }) => compared.values[name])
        const plain = yield* valueAt(first)
        const spellings = [`${first}${sep}.`, `${first}${sep}below${sep}..`, link]
        // Windows reads a path's letters whatever their case.
        if (process.platform === "win32") spellings.push(first.toUpperCase())
        for (const spelled of spellings) {
          assert.deepStrictEqual(yield* valueAt(spelled), plain, `${name} at ${at(spelled)}`)
        }
        const other = yield* valueAt(second)
        assert.notDeepEqual(other, plain, name)
        // The link moved to the other folder: that folder's value, though the path is written as before.
        move(second)
        assert.deepStrictEqual(yield* valueAt(link), other, `${name} through the moved link`)
        move(first)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("are the files the Engine uses, which a link moved after they were read does not change", () =>
    Effect.gen(function*() {
      const { first, link, move, root, second } = yield* folders
      const engine = yield* engineIn(root, throughFolder(link))
      // What the Engine launches, installs in and opens: the first folder's, which is what it compares.
      assert.strictEqual(engine.options.browser.executablePath, join(first, "chrome"))
      assert.strictEqual(Option.getOrThrow(engine.settings.browserDirectory), first)
      assert.strictEqual(engine.options.locationDatabase, join(first, "location.mmdb"))
      move(second)
      // A command that names the first folder's files directly still compares equal: they are what the Engine
      // read and uses, wherever the link now leads.
      assert.deepStrictEqual((yield* engineIn(root, throughFolder(first))).compared, engine.compared)
      // One through the moved link names the second folder's, which the Engine does not use.
      const moved = yield* engineIn(root, throughFolder(link))
      for (const name of ["browser", "browserDirectory", "locationDatabase"]) {
        assert.notDeepEqual(moved.compared.values[name], engine.compared.values[name], name)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A link to a file asks for a privilege on Windows, where no program is known by the name it is started by.
  it.effect.skipIf(process.platform === "win32")(
    "keep a browser's own name as written, so that two links to one program stay two browsers",
    () =>
      Effect.gen(function*() {
        const { first, root } = yield* folders
        // As a snap's commands are: links to one program, which runs what the name it was started by says.
        const one = join(first, "one-browser")
        const other = join(first, "other-browser")
        symlinkSync(join(first, "chrome"), one)
        symlinkSync(join(first, "chrome"), other)
        const engine = yield* engineIn(root, ["--browser", one])
        assert.strictEqual(engine.options.browser.executablePath, one)
        const otherEngine = yield* engineIn(root, ["--browser", other])
        assert.notDeepEqual(otherEngine.compared.values["browser"], engine.compared.values["browser"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
