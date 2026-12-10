// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Option, Schema } from "effect"
import { join, normalize } from "node:path"
import { stringify } from "yaml"
import { type Key, load, type LoadedFile, parse, type Whereabouts } from "../src/ConfigFile.ts"
import { printableLine, valueCut } from "../src/Output.ts"

const keys: ReadonlyArray<Key> = [["maxAge"], ["proxy"], ["siteLimits", "maxInFlight"], ["siteLimits", "intervalMs"]]

/** Why `parse` refuses `text`, as `xrio` writes it to the terminal (`printableLine`). */
const refusal = (text: string) =>
  parse("/etc/xrio.yaml", text, keys).pipe(
    Effect.flip,
    Effect.map((problem) => printableLine(problem.message))
  )

describe("parse", () => {
  it.effect("reads each key, a group's by its group and its name", () =>
    Effect.gen(function*() {
      const values = yield* parse("/etc/xrio.yaml", "maxAge: 60\nsiteLimits:\n  maxInFlight: 4\n", keys)
      assert.deepStrictEqual([...values], [["maxAge", 60], ["siteLimits.maxInFlight", 4]])
    }))

  it.effect("refuses a group with no value, and holds a setting with none as null, for its setting to refuse", () =>
    Effect.gen(function*() {
      assert.include(yield* refusal("siteLimits:\n"), "siteLimits has no value")
      const values = yield* parse("/etc/xrio.yaml", "maxAge: 60\nproxy:\nsiteLimits:\n  maxInFlight:\n", keys)
      assert.deepStrictEqual([...values], [["maxAge", 60], ["proxy", null], ["siteLimits.maxInFlight", null]])
    }))

  it.effect("holds nothing in an empty file, or in one of comments alone", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* parse("/etc/xrio.yaml", "", keys)).size, 0)
      assert.strictEqual((yield* parse("/etc/xrio.yaml", "# none yet\n", keys)).size, 0)
    }))

  it.effect("refuses an unknown key, in the file's own keys or a group's, naming it", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* refusal("maxAge: 60\nmaxage: 60\n"),
        "The config file /etc/xrio.yaml cannot be used: maxage is no setting of xrio's"
      )
      assert.strictEqual(
        yield* refusal("siteLimits:\n  maxInflight: 4\n"),
        "The config file /etc/xrio.yaml cannot be used: siteLimits.maxInflight is no setting of xrio's"
      )
      // A group's member is no key of the file's own.
      assert.include(yield* refusal("maxInFlight: 4\n"), "maxInFlight is no setting of xrio's")
      // Nor is a key that joins them with a dot, which reads as one name.
      assert.include(yield* refusal("siteLimits.maxInFlight: 4\n"), "siteLimits.maxInFlight is no setting of xrio's")
    }))

  it.effect("refuses a file or a group that is no mapping", () =>
    Effect.gen(function*() {
      assert.include(yield* refusal("- maxAge\n"), "it must be a mapping of settings to their values")
      assert.include(yield* refusal("siteLimits: 4\n"), "siteLimits must be a mapping of its settings")
    }))

  it.effect("refuses a tag or an alias, which make a value other than the text shows, with its line", () =>
    Effect.gen(function*() {
      // A set's members are no mapping's keys: no key check would see them.
      assert.include(yield* refusal("!!set {unknownSetting: null}\n"), "line 1: a tag or an alias")
      assert.include(yield* refusal("maxAge: 60\nsiteLimits: !!set {maxInFlight: null}\n"), "line 2: a tag or an alias")
      assert.include(yield* refusal("maxAge: !!str 60\n"), "line 1: a tag or an alias")
      const alias = yield* refusal("maxAge: 60\nproxy: *user-secret-name\n")
      assert.include(alias, "line 2: a tag or an alias")
      assert.notInclude(alias, "secret")
      assert.include(yield* refusal("maxAge: &age 60\nproxy: *age\n"), "line 2: a tag or an alias")
    }))

  it.effect("refuses a directive, under which a merge key could bring in keys of its own, and reads << as a key", () =>
    Effect.gen(function*() {
      for (
        const text of [
          "%YAML 1.1\n---\n<<: 1\n",
          "%YAML 1.1\n---\n<<: {maxAge: 50}\n",
          "%TAG !x! tag:x.test,2026:\n---\nmaxAge: 1\n",
          // The one handle every document has, made another, or named again.
          "%TAG !! tag:x.test,2026:\n---\nmaxAge: 1\n",
          "%TAG !! tag:yaml.org,2002:\n---\nmaxAge: 1\n"
        ]
      ) {
        assert.include(yield* refusal(text), "a directive, such as %YAML, which the file may not hold")
      }
      assert.include(yield* refusal("<<: {maxAge: 50}\n"), "<< is no setting of xrio's")
    }))

  it.effect("refuses a key that is no text, which converting the document would make text, without quoting it", () =>
    Effect.gen(function*() {
      const nested = yield* refusal("maxAge: 60\n? {proxy: user-secret-value}\n: 1\n")
      assert.include(nested, "line 2: a key that is no text, which the file may not hold")
      assert.notInclude(nested, "secret")
      assert.include(yield* refusal("true: 1\n"), "line 1: a key that is no text")
      assert.include(yield* refusal("siteLimits:\n  8080: 1\n"), "line 2: a key that is no text")
      // Two keys that converting the document would make one.
      assert.include(yield* refusal("siteLimits:\n  true: 1\n  'true': 2\n"), "line 2: a key that is no text")
    }))

  it.effect("names an unknown key with its control characters escaped, so that the terminal shows them", () =>
    Effect.gen(function*() {
      const refused = yield* refusal("\"\\e[2J\\e[H\": 1\nsiteLimits:\n  \"\\e[31m\": 1\n")
      assert.notInclude(refused, "\u001b")
      assert.include(refused, "\\u001b[2J\\u001b[H is no setting of xrio's")
      const member = yield* refusal("siteLimits:\n  \"\\e[31m\": 1\n")
      assert.include(member, "siteLimits.\\u001b[31m is no setting of xrio's")
      // On one line: a line break or a tab in the key is escaped too.
      const broken = yield* refusal("\"a\\nxrio: something else\\t\": 1\n")
      assert.include(broken, "a\\u000axrio: something else\\u0009 is no setting of xrio's")
      assert.notInclude(broken, "\n")
    }))

  it.effect("refuses YAML it cannot read, or a key twice, with the line, and without the text of that line", () =>
    Effect.gen(function*() {
      const broken = yield* refusal("maxAge: 60\nproxy: [http://user:secret@proxy.test\n")
      assert.match(broken, /^The config file \/etc\/xrio\.yaml cannot be used: line \d+: /)
      assert.notInclude(broken, "secret")
      assert.include(yield* refusal("maxAge: 60\nmaxAge: 30\n"), "line 2: duplicate key")
      assert.include(yield* refusal("maxAge: 60\n---\nmaxAge: 30\n"), "line 2: multiple docs")
      // A tag YAML does not know, whose name the file wrote.
      const unknownTag = yield* refusal("maxAge: !user-secret-tag 60\n")
      assert.match(unknownTag, /line 1: /)
      assert.notInclude(unknownTag, "secret")
    }))
})

/** Any value of the settings `keys` names, as a file holds them. */
const Contents = Schema.Struct({
  maxAge: Schema.optionalKey(Schema.Int),
  proxy: Schema.optionalKey(Schema.String),
  siteLimits: Schema.optionalKey(Schema.Struct({
    maxInFlight: Schema.optionalKey(Schema.Int),
    intervalMs: Schema.optionalKey(Schema.Int)
  }))
})

/** The values `contents` holds, by their keys, as `parse` gives them. */
const valuesIn = (contents: typeof Contents.Type) =>
  Object.entries(contents).flatMap(([name, value]) =>
    typeof value === "object"
      ? Object.entries(value).map(([member, memberValue]) => [`${name}.${member}`, memberValue])
      : [[name, value]]
  )

/**
 * That a file with the key `name`, which no setting has, at its top or in a
 * group, is refused, naming the key as the refusal writes it: cut by itself
 * through `valueCut`, so that a URL in it is written without its secrets,
 * and then the explanation, on one line, as `printableLine` writes it. The
 * writers' cleaning of the whole line, which may cut more, is not part of it.
 */
const assertRefusedNaming = (name: string) =>
  Effect.gen(function*() {
    if (keys.some((key) => key.includes(name))) return
    const written = printableLine(valueCut(name))
    assert.include(yield* refusal(stringify({ [name]: 1 })), `${written} is no setting of xrio's`)
    assert.include(
      yield* refusal(stringify({ siteLimits: { [name]: 1 } })),
      `siteLimits.${written} is no setting of xrio's`
    )
  })

describe("parse, for any file", () => {
  it.effect.prop(
    "reads back every value a file of known keys holds",
    [Contents],
    ([contents]) =>
      Effect.gen(function*() {
        const values = yield* parse("/etc/xrio.yaml", stringify(contents), keys)
        assert.strictEqual(JSON.stringify([...values]), JSON.stringify(valuesIn(contents)))
      })
  )

  it.effect.prop(
    "refuses any key that is no setting's, naming it as valueCut writes it",
    [Schema.String.check(Schema.isMinLength(1))],
    ([name]) => assertRefusedNaming(name)
  )

  // The input the property above shrank to on a seed where it once expected the key whole: `valueCut` reads its
  // `A:` as a scheme and cuts from its `?` on, which is that function's own limit and keeps no secret.
  it.effect("refuses a key that reads as a scheme followed by a ?, naming it as valueCut writes it", () =>
    Effect.gen(function*() {
      const name = "\u0000\u0000A:\u0000\u0000?"
      yield* assertRefusedNaming(name)
      // What the refusal writes of it, in full: the key cut at its `?`, then the explanation.
      assert.include(
        yield* refusal(stringify({ [name]: 1 })),
        "\\u0000\\u0000A:\\u0000\\u0000 [cut: what may hold a URL's secrets left out] is no setting of xrio's"
      )
    }))

  it.effect.prop(
    "never shows a value of a file it cannot read",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))
    ],
    ([seed, breakage]) =>
      Effect.gen(function*() {
        const marker = `marker${seed}value`
        const broken = [
          `proxy: [${marker}\n`,
          `proxy: "${marker}\n`,
          `proxy: ${marker}\n  siteLimits: : x\n`,
          `proxy: *${marker}\n`,
          `proxy: !${marker} x\n`,
          `${marker}: [\n`
        ][breakage] ?? ""
        assert.notInclude(yield* refusal(`maxAge: 60\n${broken}`), marker)
      })
  )
})

/**
 * `load` in `directory`, on this system with `directory` as the home folder
 * unless `place` gives another, with the variables `env` alone.
 */
const loadIn = (
  directory: string,
  flagged: Option.Option<string>,
  env: Record<string, string>,
  place: Omit<Whereabouts, "workingDirectory"> = { platform: process.platform, home: directory }
) =>
  load(flagged, keys, { workingDirectory: directory, ...place }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )

/**
 * Whether this system reads a `..` in an ordinary path by the path's text,
 * before any folder is looked for, so that `link/..` is the folder `link` is
 * in, not the one above where the link leads: Windows' reading, for a path
 * not in the extended form `\\?\`.
 */
const readsUpByText = process.platform === "win32"

/**
 * A new folder, removed with the scope, its path normalized: Effect joins the
 * system's temporary folder and the new name with `/` on Windows too, and
 * `load` names a file by the path it was given, as the cases' `join` writes
 * it.
 */
const tempFolder = Effect.map(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  normalize
)

/** The paths of the files `load` read, the one whose value wins first. */
const found = (files: ReadonlyArray<LoadedFile>) => files.map(({ path }) => path)

/** What the file whose value wins holds for `key`, if any file does. */
const first = (files: ReadonlyArray<LoadedFile>, key: Key) => Option.firstSomeOf(files.map(({ lookup }) => lookup(key)))

describe("load", () => {
  it.effect("reads --config or else XRIO_CONFIG alone, or else the user's own file, with ./xrio.yaml over it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* tempFolder
      const user = join(directory, "user")
      yield* fileSystem.makeDirectory(join(user, "xrio"), { recursive: true })
      const write = (path: string, maxAge: number) => fileSystem.writeFileString(path, `maxAge: ${maxAge}\n`)
      yield* write(join(user, "xrio", "xrio.yaml"), 1)
      const env = { XDG_CONFIG_HOME: user }
      assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), env)), [join(user, "xrio", "xrio.yaml")])
      yield* write(join(directory, "xrio.yaml"), 2)
      const both = yield* loadIn(directory, Option.none(), env)
      assert.deepStrictEqual(found(both), [join(directory, "xrio.yaml"), join(user, "xrio", "xrio.yaml")])
      assert.deepStrictEqual(both.map(({ role }) => role), ["folder", "user"])
      yield* write(join(directory, "variable.yaml"), 3)
      const variable = { ...env, XRIO_CONFIG: "variable.yaml" }
      assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), variable)), [
        join(directory, "variable.yaml")
      ])
      yield* write(join(directory, "flag.yaml"), 4)
      const flagged = yield* loadIn(directory, Option.some(join(directory, "flag.yaml")), variable)
      assert.deepStrictEqual(found(flagged), [join(directory, "flag.yaml")])
      assert.deepStrictEqual(first(flagged, ["maxAge"]), Option.some(4))
      assert.deepStrictEqual(first(flagged, ["proxy"]), Option.none())
    }).pipe(Effect.provide(NodeServices.layer)))

  // A macOS place is given this machine's folders, which on Windows are no paths macOS's rules read as absolute.
  it.effect.skipIf(process.platform === "win32")(
    "reads the user's file on macOS from ~/.config, or else from ~/Library/Preferences",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* tempFolder
        const directory = yield* tempFolder
        const macOS = { platform: "darwin", home } as const
        const preferences = join(home, "Library", "Preferences", "xrio")
        yield* fileSystem.makeDirectory(preferences, { recursive: true })
        yield* fileSystem.writeFileString(join(preferences, "xrio.yaml"), "maxAge: 1\n")
        assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), {}, macOS)), [
          join(preferences, "xrio.yaml")
        ])
        yield* fileSystem.makeDirectory(join(home, ".config", "xrio"), { recursive: true })
        yield* fileSystem.writeFileString(join(home, ".config", "xrio", "xrio.yaml"), "maxAge: 2\n")
        assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), {}, macOS)), [
          join(home, ".config", "xrio", "xrio.yaml")
        ])
        // On Linux, as on macOS, ~/.config is read; ~/Library/Preferences on macOS alone.
        const linux = { platform: "linux", home } as const
        assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), {}, linux)), [
          join(home, ".config", "xrio", "xrio.yaml")
        ])
        // macOS has no XDG variables of its own: one that names a folder holding a file of its own moves nothing.
        const elsewhere = yield* tempFolder
        yield* fileSystem.makeDirectory(join(elsewhere, "xrio"), { recursive: true })
        yield* fileSystem.writeFileString(join(elsewhere, "xrio", "xrio.yaml"), "maxAge: 3\n")
        assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), { XDG_CONFIG_HOME: elsewhere }, macOS)), [
          join(home, ".config", "xrio", "xrio.yaml")
        ])
        assert.deepStrictEqual(found(yield* loadIn(directory, Option.none(), { XDG_CONFIG_HOME: elsewhere }, linux)), [
          join(elsewhere, "xrio", "xrio.yaml")
        ])
        yield* fileSystem.remove(join(home, ".config"), { recursive: true })
        assert.deepStrictEqual(yield* loadIn(directory, Option.none(), {}, linux), [])
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("trusts the user's own file in its own folder, reached by any path, as when a link leads to it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const home = yield* tempFolder
      // The user's folder kept elsewhere, and reached through a link, as a dotfiles manager does.
      yield* fileSystem.makeDirectory(join(home, "dotfiles", "xrio"), { recursive: true })
      yield* fileSystem.writeFileString(join(home, "dotfiles", "xrio", "xrio.yaml"), "maxAge: 1\n")
      yield* fileSystem.makeDirectory(join(home, ".config"))
      yield* fileSystem.symlink(join(home, "dotfiles", "xrio"), join(home, ".config", "xrio"))
      const place = { platform: process.platform, home }
      for (const directory of [join(home, ".config", "xrio"), join(home, "dotfiles", "xrio"), home]) {
        const files = yield* loadIn(directory, Option.none(), {}, place)
        // Read once, as the user's own, by the user's own path, which only the user can change, not by the working
        // directory's entry.
        assert.deepStrictEqual(files.map(({ path, role }) => ({ path, role })), [
          { path: join(home, ".config", "xrio", "xrio.yaml"), role: "user" }
        ], directory)
      }
      // Another file in the working directory is no one's but the folder's.
      const elsewhere = yield* tempFolder
      yield* fileSystem.writeFileString(join(elsewhere, "xrio.yaml"), "maxAge: 2\n")
      assert.deepStrictEqual((yield* loadIn(elsewhere, Option.none(), {}, place)).map(({ role }) => role), [
        "folder",
        "user"
      ])
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads the file --config, XRIO_CONFIG or XDG_CONFIG_HOME names as the system reads it, .. after a link included", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const root = yield* tempFolder
      // work/link leads to settings/team, so work/link/../xrio.yaml is settings/xrio.yaml, not work/xrio.yaml.
      yield* fileSystem.makeDirectory(join(root, "settings", "team"), { recursive: true })
      yield* fileSystem.makeDirectory(join(root, "work"))
      yield* fileSystem.symlink(join(root, "settings", "team"), join(root, "work", "link"))
      yield* fileSystem.writeFileString(join(root, "settings", "xrio.yaml"), "maxAge: 7\n")
      // Written out: join would collapse the .. as the system does not.
      const relative = "link/../xrio.yaml"
      for (
        const [flagged, env] of [
          [Option.some(relative), {}],
          [Option.none(), { XRIO_CONFIG: relative }],
          [Option.some(`${root}/work/${relative}`), {}]
        ] as const
      ) {
        if (readsUpByText) {
          // There work/link/.. is work, which holds no xrio.yaml.
          const refused = yield* Effect.flip(loadIn(join(root, "work"), flagged, env))
          assert.include(refused.message, "No config file at")
        } else {
          const files = yield* loadIn(join(root, "work"), flagged, env)
          assert.deepStrictEqual(first(files, ["maxAge"]), Option.some(7))
        }
      }
      // The user's own file, from an XDG_CONFIG_HOME with .. after a link: settings/xrio/xrio.yaml, or on Windows
      // work/xrio/xrio.yaml, which is not there.
      yield* fileSystem.makeDirectory(join(root, "settings", "xrio"))
      yield* fileSystem.writeFileString(join(root, "settings", "xrio", "xrio.yaml"), "maxAge: 8\n")
      const user = yield* loadIn(join(root, "work"), Option.none(), { XDG_CONFIG_HOME: `${root}/work/link/..` })
      assert.deepStrictEqual(first(user, ["maxAge"]), readsUpByText ? Option.none() : Option.some(8))
      // And still the user's own, trusted, when xrio runs in its folder, as the system finds that folder; on
      // Windows, the working directory's own file, since the user's is elsewhere.
      const inItsFolder = yield* loadIn(join(root, "settings", "xrio"), Option.none(), {
        XDG_CONFIG_HOME: `${root}/work/link/..`
      })
      assert.deepStrictEqual(
        inItsFolder.map(({ path, role }) => ({ path, role })),
        readsUpByText
          ? [{ path: join(root, "settings", "xrio", "xrio.yaml"), role: "folder" }]
          : [{ path: `${root}/work/link/../xrio/xrio.yaml`, role: "user" }]
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads no file when none is found, and refuses a file --config or XRIO_CONFIG names that is not there", () =>
    Effect.gen(function*() {
      const directory = yield* tempFolder
      const env = { XDG_CONFIG_HOME: directory }
      assert.deepStrictEqual(yield* loadIn(directory, Option.none(), env), [])
      const flagged = yield* Effect.flip(loadIn(directory, Option.some("missing.yaml"), env))
      assert.strictEqual(flagged.message, `No config file at missing.yaml, which --config names`)
      const variable = yield* Effect.flip(loadIn(directory, Option.none(), { ...env, XRIO_CONFIG: "missing.yaml" }))
      assert.strictEqual(variable.message, `No config file at missing.yaml, which XRIO_CONFIG names`)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses a file it cannot read, such as a folder", () =>
    Effect.gen(function*() {
      const directory = yield* tempFolder
      const problem = yield* Effect.flip(loadIn(directory, Option.some(directory), {}))
      assert.match(problem.message, /^The config file .* cannot be read: /)
    }).pipe(Effect.provide(NodeServices.layer)))
})
