// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Option, Redacted } from "effect"
import { Command } from "effect/cli"
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import { keyText, Place } from "../src/ConfigFile.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import {
  comparable,
  engineOptions,
  type Reads,
  readSettings,
  resolvedPaths,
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

describe("comparable's path settings", () => {
  it.effect("names every setting whose value is a path, each compared as the system resolves it but the state directory", () =>
    Effect.gen(function*() {
      const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const all = Option.getOrThrow(yield* readsIn(folder, []))
      // A path setting is one that reads a relative path from where it was given, here the working directory.
      const relative = join("relative", "setting")
      const paths: Array<string> = []
      const withoutVariable: Array<string> = []
      for (const read of Object.values(all)) {
        const name = keyText(read.names.key)
        const { variable } = read.names
        if (variable === undefined) {
          withoutVariable.push(name)
          continue
        }
        const reads = yield* readsIn(folder, [], { [variable]: relative })
        const found = Option.isSome(reads)
          ? Object.values(reads.value).find((each) => each.names === read.names)
          : undefined
        if (textOf(found?.value) === joinedAsWritten(folder, relative)) {
          paths.push(name)
        }
      }
      // A map, read from the file alone, whose keys are Sites: no path.
      assert.sameMembers(withoutVariable, ["playbooks.pinnedModes"])
      // The state directory is no Engine's setting: the finder finds the Engine by it, as Storage resolves it. A
      // path setting added must be placed here on purpose, in one list or the other.
      const comparedResolved = ["browser", "browserDirectory", "locationDatabase"]
      const notCompared = ["stateDirectory"]
      assert.sameMembers(paths, [...comparedResolved, ...notCompared])
      assert.sameMembers([...resolvedPaths], comparedResolved)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives each path setting one value however its path is written, and follows a link moved to another folder", () =>
    Effect.gen(function*() {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const first = join(root, "first")
      const second = join(root, "second")
      for (const folder of [first, second]) {
        mkdirSync(join(folder, "below"), { recursive: true })
        writeFileSync(join(folder, "chrome"), "")
        writeFileSync(join(folder, "location.mmdb"), "")
      }
      const link = join(root, "link")
      symlinkSync(first, link, "junction")
      // The browser is named in every read, so that no default build is looked for in a browser directory.
      const browser = join(first, "chrome")
      const valueOf = (flag: string, name: string, path: string) =>
        Effect.gen(function*() {
          const args = ["--state-directory", join(root, "state"), `--${flag}`, path]
          const reads = Option.getOrThrow(
            yield* readsIn(root, flag === "browser" ? args : [...args, "--browser", browser])
          )
          const executable = Option.getOrThrow(valuesOf(reads).browser)
          const settings = yield* comparable(reads, key, Option.some(engineOptions(valuesOf(reads), executable)))
          return settings.values[name]
        })
      const cases: ReadonlyArray<readonly [string, string, string | undefined]> = [
        ["browser-directory", "browserDirectory", undefined],
        ["location-database", "locationDatabase", "location.mmdb"],
        // A file not made yet, in a folder that exists: the folder resolved, the rest as written.
        ["location-database", "locationDatabase", "later.mmdb"],
        ["browser", "browser", "chrome"]
      ]
      for (const [flag, name, entry] of cases) {
        const at = (folder: string) => entry === undefined ? folder : `${folder}${sep}${entry}`
        const plain = yield* valueOf(flag, name, at(first))
        const spellings = [`${first}${sep}.`, `${first}${sep}below${sep}..`, link]
        // Windows reads a path's letters whatever their case.
        if (process.platform === "win32") spellings.push(first.toUpperCase())
        for (const spelled of spellings) {
          assert.deepStrictEqual(yield* valueOf(flag, name, at(spelled)), plain, `${name} at ${at(spelled)}`)
        }
        const other = yield* valueOf(flag, name, at(second))
        assert.notDeepEqual(other, plain, name)
        // The link moved to the other folder: that folder's value, though the path is written as before.
        unlinkSync(link)
        symlinkSync(second, link, "junction")
        assert.deepStrictEqual(yield* valueOf(flag, name, at(link)), other, `${name} through the moved link`)
        unlinkSync(link)
        symlinkSync(first, link, "junction")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
