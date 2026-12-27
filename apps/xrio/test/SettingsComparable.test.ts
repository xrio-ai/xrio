// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Playbook, SessionPool } from "@xrio-ai/engine"
import { libraryInto } from "@xrio-ai/engine/test/BuildFolder"
import { Effect, FileSystem, Option, Predicate, Redacted, Schema } from "effect"
import { createHmac } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { afterAll } from "vitest"
import { EngineDescription, EngineSettings, settingsDigestLabel } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { SettingsDiffer } from "../src/EngineConnection.ts"
import * as Finder from "../src/Finder.ts"
import { differingSettings, releaseVerdict } from "../src/RunningEngine.ts"
import {
  comparable,
  defaultBuildFile,
  engineBrowserDirectory,
  engineOptions,
  engineVariables,
  fileJsonSchema,
  type Reads,
  settingKinds,
  unordered,
  valuesOf
} from "../src/Settings.ts"
import { settingsRead } from "./ReadSettings.ts"

const key = Redacted.make("A".repeat(43))

const proxy = "http://user-session-1:secret@proxy.test:8080"
const webhookSecret = `whsec_${Buffer.alloc(32, 8).toString("base64")}`

/** A working directory that does not exist, absolute on this system: on Windows, on the current drive. */
const workingDirectory = resolve("/nonexistent-work")

/**
 * A home folder of the file's own, removed after its cases: one that exists,
 * since on Windows the default browser directory made from the home is
 * refused where the folder it would be made in lets other accounts add to
 * it, as a drive's root does.
 */
const home = mkdtempSync(join(tmpdir(), "xrio-home-"))
afterAll(() => rmSync(home, { recursive: true, force: true }))

/** Where the settings are read: a working directory that does not exist, and the file's home folder, on this system. */
const place = { workingDirectory, platform: process.platform, home }

/**
 * The settings `xrio` reads with the command line `args` and the variables
 * `env`, in `workingDirectory`, with no config file, as every command reads
 * them (`readSettings`).
 */
const readsFor = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  settingsRead(place, args, env).pipe(
    Effect.map(Option.getOrElse(() => assert.fail(`xrio refused the settings ${JSON.stringify(args)}`))),
    Effect.provide(NodeServices.layer)
  )

/** Settings whose value is or holds text, given as a digest when they have one, and `null` when unset. */
const textSettings = new Set([
  "browser",
  "browserDirectory",
  "locationDatabase",
  "echoEndpoint",
  "nameResolver",
  "otlpEndpoint",
  "otlpHeaders",
  "releaseList",
  "allow",
  "webhookAllow",
  "proxy",
  "webhookSecret",
  "playbooks.pinnedModes",
  "search.backend",
  "completeReadsInAuto"
])

const isDigest = Schema.is(Schema.Struct({ digest: Schema.String }))

/** The browser directory an Engine started with `reads` installs in, from the default file they were read with. */
const directoryOf = (reads: Reads) => engineBrowserDirectory(Option.getOrThrow(defaultBuildFile(reads)))

describe("comparable", () => {
  it.effect("gives every setting but the state directory, numbers and booleans as they are, and every value that is or holds text as its digest", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor(
        ["--max-age", "5", "--echo-endpoint", "https://echo.test/trace-token", "--allow", "10.0.0.1"],
        { XRIO_PROXY: proxy, XRIO_WEBHOOK_SECRET: webhookSecret }
      )
      const settings = comparable(reads, key, Option.none())
      assert.strictEqual(settings.form, 1)
      // One test pins which settings there are (`settingKinds`); every one of them but the state directory is here.
      assert.sameMembers(
        Object.keys(settings.values),
        settingKinds().map(([name]) => name).filter((name) => name !== "stateDirectory")
      )
      for (const [name, value] of Object.entries(settings.values)) {
        if (textSettings.has(name)) {
          assert.isTrue(value === null || isDigest(value), name)
        } else {
          assert.isTrue(value === null || typeof value === "boolean" || typeof value === "number", name)
        }
      }
      assert.strictEqual(settings.values["maxAge"], 5)
      assert.strictEqual(settings.values["releaseCheck"], true)
      // A count of Sites, not a list of them.
      assert.strictEqual(settings.values["metricSites"], 100)
      for (const name of ["echoEndpoint", "allow", "proxy", "webhookSecret", "locationDatabase"]) {
        assert.isTrue(isDigest(settings.values[name]), name)
      }
      // What the contract decodes, with no path, URL or secret in its text.
      const text = JSON.stringify(Schema.decodeUnknownSync(EngineSettings)(settings))
      for (
        const secret of [
          "trace-token",
          "echo.test",
          "secret",
          "proxy.test",
          "10.0.0.1",
          place.home,
          webhookSecret.slice("whsec_".length)
        ]
      ) {
        assert.notInclude(text, secret)
      }
    }))

  it.effect("makes each digest of the setting's key and its value as JSON, keyed with the key file's key", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor(["--echo-endpoint", "https://echo.test/", "--allow", "10.0.0.1"])
      const values = valuesOf(reads)
      const expected = (name: string, value: unknown) =>
        createHmac("sha256", Redacted.value(key)).update(`${settingsDigestLabel}\0${name}\0${JSON.stringify(value)}`)
          .digest("base64url")
      const settings = comparable(reads, key, Option.none())
      assert.deepStrictEqual(settings.values["echoEndpoint"], { digest: expected("echoEndpoint", values.echoEndpoint) })
      assert.deepStrictEqual(settings.values["allow"], { digest: expected("allow", ["10.0.0.1"]) })
    }))

  it("names every setting whose value is a list, each as one whose order the Engine reads or not", () => {
    // Every key of xrio.yaml whose JSON Schema is a list, its group's name before it for one in a group.
    const lists: Array<string> = []
    const visit = (properties: unknown, at: string) => {
      if (!Predicate.isObject(properties)) return
      for (const [name, schema] of Object.entries(properties)) {
        if (!Predicate.isObject(schema)) continue
        if ("type" in schema && schema.type === "array") lists.push(`${at}${name}`)
        if ("properties" in schema) visit(schema.properties, `${at}${name}.`)
      }
    }
    visit(fileJsonSchema().properties, "")
    // allow and webhookAllow: each Guard lets its destinations through whatever their order, so each is compared
    // sorted. No list setting whose order the Engine reads exists yet; one added must be placed here, in one list or
    // the other.
    const readWithoutOrder = ["allow", "webhookAllow"]
    const readInOrder: ReadonlyArray<string> = []
    assert.sameMembers(lists, [...readWithoutOrder, ...readInOrder])
    assert.sameMembers([...unordered], readWithoutOrder)
  })

  it.effect("gives allow one digest whatever the order of its entries, as the Guard reads them", () =>
    Effect.gen(function*() {
      const one = comparable(yield* readsFor(["--allow", "10.0.0.1", "--allow", "192.168.1.0/24"]), key, Option.none())
      const other = comparable(yield* readsFor([], { XRIO_ALLOW: "192.168.1.0/24,10.0.0.1" }), key, Option.none())
      assert.isTrue(isDigest(one.values["allow"]))
      assert.deepStrictEqual(one.values["allow"], other.values["allow"])
      // The digest is of the list sorted by code unit, as the cache's key sorts it.
      const expected = createHmac("sha256", Redacted.value(key))
        .update(`${settingsDigestLabel}\0allow\0${JSON.stringify(["10.0.0.1", "192.168.1.0/24"])}`)
        .digest("base64url")
      assert.deepStrictEqual(one.values["allow"], { digest: expected })
    }))

  it.effect("gives two settings of the same value two digests, and another key other digests", () =>
    Effect.gen(function*() {
      const url = "https://resolver.test/dns-query"
      const reads = yield* readsFor(["--echo-endpoint", url, "--name-resolver", url])
      const settings = comparable(reads, key, Option.none())
      assert.isTrue(isDigest(settings.values["echoEndpoint"]))
      assert.notDeepEqual(settings.values["echoEndpoint"], settings.values["nameResolver"])
      const other = comparable(reads, Redacted.make("B".repeat(43)), Option.none())
      assert.notDeepEqual(other.values["echoEndpoint"], settings.values["echoEndpoint"])
      assert.deepStrictEqual(other.values["maxAge"], settings.values["maxAge"])
    }))
})

/** The settings `comparable` gives for the command line `args` and the variables `env`. */
const backendOf = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.map(readsFor(args, env), (reads) => comparable(reads, key, Option.none()))

describe("comparable, against what an Engine of the previous release says", () => {
  // What an Engine of a release before this one, which a client started with maxAge left unset, says in
  // `GET /v1/engine`: maxAge as 0, and no `agentMaxAgeMs`, a field it does not know. Written out, not made by this
  // release's code, so that a change in how this release gives an unset maxAge is seen to strand such an Engine.
  const previousRelease = Schema.decodeUnknownSync(EngineDescription)({
    version: "0.4.0",
    startedByClient: true,
    browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
    releaseCheck: { state: "current" },
    settings: { form: 1, values: { maxAge: 0, releaseCheck: true } }
  })

  it.effect("starts one of this release in its place for a command that leaves maxAge unset, or sets it to 0", () =>
    Effect.gen(function*() {
      for (const args of [[], ["--max-age", "0"]]) {
        const settings = comparable(yield* readsFor(args), key, Option.none())
        assert.deepStrictEqual(
          releaseVerdict({ _tag: "Read", description: previousRelease }, "0.5.0", Option.some(settings)),
          { _tag: "Restart", theirs: "0.4.0", logLevel: undefined },
          args.join(" ")
        )
      }
    }))
})

describe("comparable's Search Backend", () => {
  it.effect("tells an Engine of another backend, or of none, from the command's, by a digest that names no backend", () =>
    Effect.gen(function*() {
      const none = yield* backendOf([])
      const bing = yield* backendOf(["--search-backend", "bing"])
      const duckduckgo = yield* backendOf([], { XRIO_SEARCH_BACKEND: "duckduckgo" })
      assert.isNull(none.values["search.backend"])
      assert.isTrue(isDigest(bing.values["search.backend"]))
      assert.deepStrictEqual(differingSettings(none, bing), ["search.backend"])
      assert.deepStrictEqual(differingSettings(bing, duckduckgo), ["search.backend"])
      assert.deepStrictEqual(differingSettings(bing, yield* backendOf([], { XRIO_SEARCH_BACKEND: "bing" })), [])
      assert.notInclude(JSON.stringify(bing), "bing")
    }))
})

describe("comparable's complete reads in auto", () => {
  it.effect("names completeReadsInAuto where a running Engine's value differs, off included, and no value", () =>
    Effect.gen(function*() {
      const off = yield* backendOf(["--complete-reads-in-auto", "off"])
      const high = yield* backendOf(["--complete-reads-in-auto", "high"])
      // Unset is strict, its default.
      assert.deepStrictEqual(
        differingSettings(yield* backendOf([]), yield* backendOf([], { XRIO_COMPLETE_READS_IN_AUTO: "strict" })),
        []
      )
      assert.deepStrictEqual(differingSettings(yield* backendOf([]), off), ["completeReadsInAuto"])
      const highAtBodyEnd = yield* backendOf([], { XRIO_COMPLETE_READS_IN_AUTO: "high-body-end" })
      assert.isTrue(isDigest(high.values["completeReadsInAuto"]))
      for (const [ours, theirs] of [[off, high], [high, off], [high, highAtBodyEnd]] as const) {
        const differing = differingSettings(ours, theirs)
        assert.deepStrictEqual(differing, ["completeReadsInAuto"])
        assert.strictEqual(
          new SettingsDiffer({ settings: differing }).message,
          "The running Engine runs with other settings than this command's: completeReadsInAuto"
        )
      }
      // The same value from a flag and from a variable is one setting.
      assert.deepStrictEqual(differingSettings(high, yield* backendOf([], { XRIO_COMPLETE_READS_IN_AUTO: "high" })), [])
      assert.deepStrictEqual(differingSettings(off, yield* backendOf(["--complete-reads-in-auto", "off"])), [])
      assert.notInclude(JSON.stringify([high, highAtBodyEnd]), "body-end")
    }))
})

describe("comparable's browser", () => {
  it.effect("is the executable the Engine runs, so that one name found at two places gives two digests", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor(["--browser", "chrome"])
      // As `engineOptionsFor` gives them for a browser named alone that `PATH` found at `executable`: launched there.
      const at = (executable: string) =>
        comparable(reads, key, Option.some(engineOptions(valuesOf(reads), executable))).values["browser"]
      assert.isTrue(isDigest(at("/usr/bin/chrome")))
      assert.notDeepEqual(at("/usr/bin/chrome"), at("/opt/other/chrome"))
      assert.deepStrictEqual(at("/usr/bin/chrome"), at("/usr/bin/chrome"))
      assert.strictEqual(comparable(reads, key, Option.none()).values["browser"], null)
    }))
})

/** The digest `comparable` gives the collector headers `headers`, given in `XRIO_OTLP_HEADERS`. */
const headersDigest = (headers: string) =>
  Effect.map(
    readsFor([], { XRIO_OTLP_HEADERS: headers }),
    (reads) => comparable(reads, key, Option.none()).values["otlpHeaders"]
  )

describe("comparable's digests of a record", () => {
  it.effect("give one digest for the same collector headers in either order, and another for other headers", () =>
    Effect.gen(function*() {
      const one = yield* headersDigest("authorization=Bearer t1,x-team=one")
      assert.isTrue(isDigest(one))
      assert.deepStrictEqual(yield* headersDigest("x-team=one,authorization=Bearer t1"), one)
      assert.notDeepEqual(yield* headersDigest("authorization=Bearer t2,x-team=one"), one)
    }))

  it.effect("give one digest for the same pinned Modes in either order", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor([])
      const pinned = (value: Record<string, string>) =>
        comparable(
          {
            ...reads,
            pinnedModes: { ...reads.pinnedModes, value: Schema.decodeUnknownSync(Playbook.PinnedModes)(value) }
          },
          key,
          Option.none()
        ).values["playbooks.pinnedModes"]
      const one = pinned({ "a.test": "headed", "b.test": "headless" })
      assert.isTrue(isDigest(one))
      assert.deepStrictEqual(pinned({ "b.test": "headless", "a.test": "headed" }), one)
      assert.notDeepEqual(pinned({ "a.test": "headless", "b.test": "headed" }), one)
    }))
})

/** `count` distinct private ranges, each a /24. */
const ranges = (count: number) => Array.from({ length: count }, (_, index) => `10.${index >> 8}.${index & 255}.0/24`)

/** Whether `xrio` refuses the command line `args`, with the variables `env`, as it reads its settings. */
const refuses = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  settingsRead(place, args, env).pipe(Effect.map(Option.isNone), Effect.provide(NodeServices.layer))

describe("the webhooks' secret, compared", () => {
  it.effect("is a digest only of a secret the contract takes, and null when none is set", () =>
    Effect.gen(function*() {
      const set = comparable(yield* readsFor([], { XRIO_WEBHOOK_SECRET: webhookSecret }), key, Option.none())
      assert.isTrue(isDigest(set.values["webhookSecret"]))
      assert.isNull(comparable(yield* readsFor([]), key, Option.none()).values["webhookSecret"])
      // A secret out of the contract's form is refused as the settings are read, so no digest is made of it.
      for (const text of [`whsec_${Buffer.alloc(16, 8).toString("base64")}`, "not a secret"]) {
        assert.isTrue(yield* refuses([], { XRIO_WEBHOOK_SECRET: text }), text)
      }
    }))

  it.effect("names webhookSecret where a running Engine's differs, and no part of either secret", () =>
    Effect.gen(function*() {
      const other = `whsec_${Buffer.alloc(32, 9).toString("base64")}`
      const ours = comparable(yield* readsFor([], { XRIO_WEBHOOK_SECRET: webhookSecret }), key, Option.none())
      const theirs = comparable(yield* readsFor([], { XRIO_WEBHOOK_SECRET: other }), key, Option.none())
      const unset = comparable(yield* readsFor([]), key, Option.none())
      for (const engine of [theirs, unset]) {
        const differing = differingSettings(ours, engine)
        assert.deepStrictEqual(differing, ["webhookSecret"])
        const { message } = new SettingsDiffer({ settings: differing })
        assert.include(message, "webhookSecret")
        const text = `${message} ${JSON.stringify(ours)} ${JSON.stringify(engine)}`
        for (const secret of [webhookSecret, other]) assert.notInclude(text, secret.slice("whsec_".length))
      }
    }))
})

describe("engineVariables", () => {
  it.effect("is given no flag's text that its variable would read otherwise: no empty text, no private destination XRIO_ALLOW would split or trim", () =>
    Effect.gen(function*() {
      // An empty variable is unset, so an empty flag the command took would not reach the Engine: every flag
      // refuses one.
      const flags = yield* readsFor([])
      for (const read of Object.values(flags) as ReadonlyArray<{ readonly names: { readonly flag?: string } }>) {
        const { flag } = read.names
        if (flag === undefined) continue
        assert.isTrue(yield* refuses([`--${flag}`, ""]), `--${flag} with no text`)
      }
      // `XRIO_ALLOW` splits at commas and trims each entry, so the flag refuses an entry it would read otherwise: with a
      // comma, or with a space at an end, as an IPv6 address with a zone, which the Guard takes, may have.
      for (const entry of ["office,printer.local", "fe80::1%eth0 ", " office", "office,"]) {
        assert.isTrue(yield* refuses(["--allow", entry]), JSON.stringify(entry))
        assert.isTrue(yield* refuses(["--webhook-allow", entry]), JSON.stringify(entry))
      }
      assert.isFalse(yield* refuses(["--allow", "fe80::1%eth0"]))
      // A long list is read whatever its length; the finder refuses its variable, should it be too long for one.
      assert.isFalse(yield* refuses(ranges(11_000).flatMap((range) => ["--allow", range])))
      assert.isFalse(yield* refuses(["--allow", "office", "--allow", "printer.local"]))
    }))

  it.effect("gives each setting its flag gave in its variable, the config file in XRIO_CONFIG, and no state directory", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor(
        [
          "--max-age",
          "5",
          "--allow",
          "10.0.0.1",
          "--allow",
          "10.0.0.2",
          "--webhook-allow",
          "127.0.0.1",
          "--webhook-allow",
          "hooks.internal",
          "--state-directory",
          resolve("/var/xrio/state")
        ],
        { XRIO_SITE_MAX_IN_FLIGHT: "3", XRIO_PROXY: proxy, XRIO_WEBHOOK_SECRET: webhookSecret }
      )
      // The secret, which has no flag, stays in the variable it was read from, as the proxy does.
      assert.deepStrictEqual(engineVariables(Option.none(), reads), {
        XRIO_MAX_AGE: "5",
        XRIO_ALLOW: "10.0.0.1,10.0.0.2",
        XRIO_WEBHOOK_ALLOW: "127.0.0.1,hooks.internal"
      })
      assert.deepStrictEqual(engineVariables(Option.some("xrio.yaml"), reads), {
        XRIO_CONFIG: "xrio.yaml",
        XRIO_MAX_AGE: "5",
        XRIO_ALLOW: "10.0.0.1,10.0.0.2",
        XRIO_WEBHOOK_ALLOW: "127.0.0.1,hooks.internal"
      })
    }))

  it.effect("joins 11,000 private ranges given as flags into one XRIO_ALLOW longer than one variable can hold", () =>
    Effect.gen(function*() {
      const reads = yield* readsFor(ranges(11_000).flatMap((range) => ["--allow", range]))
      const variables = engineVariables(Option.none(), reads)
      assert.isAbove(Buffer.byteLength(`XRIO_ALLOW=${variables["XRIO_ALLOW"]}`) + 1, Finder.maxVariableBytes)
    }))

  it.effect("gives an Engine that reads them, beside the rest of its caller's environment, the settings its caller read", () =>
    Effect.gen(function*() {
      const caller = { XRIO_SITE_MAX_IN_FLIGHT: "3", XRIO_PROXY: proxy }
      const reads = yield* readsFor(
        [
          "--max-age",
          "5",
          "--allow",
          "10.0.0.1",
          "--allow",
          "10.0.0.2",
          "--location-database",
          "relative/location.mmdb",
          "--echo-endpoint",
          "https://echo.test/"
        ],
        caller
      )
      const engine = yield* readsFor([], { ...caller, ...engineVariables(Option.none(), reads) })
      assert.deepStrictEqual(
        comparable(engine, key, Option.none()),
        comparable(reads, key, Option.none())
      )
      assert.strictEqual(valuesOf(engine).locationDatabase, `${workingDirectory}${sep}relative/location.mmdb`)
    }))
})

/** The builds this release runs here, as the default build's file is named for them. */
const releaseRuns = await Effect.runPromise(
  SessionPool.runnableBuilds().pipe(Effect.provide(NodeServices.layer))
)

/**
 * A cache folder whose browser directory holds a build in the folder
 * `version` as this release's default, as `xrio browser update` leaves one:
 * a folder of its own with an executable and the Engine's own Persona
 * library, which this release can use, named by the default file.
 */
const cacheWithDefault = (version: string, cache?: string) =>
  Effect.gen(function*() {
    const folder = cache ?? (yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
    const browsers = join(folder, "xrio", "browsers")
    mkdirSync(join(browsers, version), { recursive: true, mode: 0o700 })
    writeFileSync(join(browsers, version, "chrome"), "#!/bin/sh\n", { mode: 0o755 })
    libraryInto(join(browsers, version))
    const name = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
    writeFileSync(join(browsers, name), `${JSON.stringify({ version, executable: "chrome" })}\n`)
    return folder
  })

/** The browser as `comparable` gives it of `reads`, for an Engine run with them. */
const browserOf = (reads: Reads) =>
  comparable(reads, key, Option.some(engineOptions(valuesOf(reads), "/stand-in"))).values["browser"]

describe.skipIf(process.platform === "win32")("comparable's default build", () => {
  it.effect("is one value whichever build is the default, and two for two browser directories", () =>
    Effect.gen(function*() {
      const madeFor = releaseRuns.madeFor ?? ""
      const first = yield* cacheWithDefault(madeFor)
      const before = yield* readsFor([], { XDG_CACHE_HOME: first })
      // Another build made the default in the same browser directory, as an update while an Engine runs.
      yield* cacheWithDefault(`${madeFor}-rebuilt`, first)
      writeFileSync(
        join(first, "xrio", "browsers", BrowserBuilds.currentName(releaseRuns) ?? ""),
        `${JSON.stringify({ version: madeFor, folder: `${madeFor}-rebuilt`, executable: "chrome" })}\n`
      )
      const after = yield* readsFor([], { XDG_CACHE_HOME: first })
      assert.notStrictEqual(Option.getOrUndefined(before.browser.value), Option.getOrUndefined(after.browser.value))
      assert.deepStrictEqual(browserOf(after), browserOf(before))
      // Another cache folder's browser directory, with a default of its own: another value.
      const other = yield* readsFor([], { XDG_CACHE_HOME: yield* cacheWithDefault(madeFor) })
      assert.notDeepEqual(browserOf(other), browserOf(before))
      // A browser a setting names is its path, whichever file that is.
      const named = yield* readsFor(["--browser", "/stand-in"], { XDG_CACHE_HOME: first })
      assert.notDeepEqual(browserOf(named), browserOf(before))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("is one browser directory's however its path is written, and follows a link moved to another", () =>
    Effect.gen(function*() {
      const madeFor = releaseRuns.madeFor ?? ""
      const first = yield* cacheWithDefault(madeFor)
      const second = yield* cacheWithDefault(madeFor)
      const before = yield* readsFor([], { XDG_CACHE_HOME: first })
      // One folder, written with a `.` in its path, and through a link to it.
      const dotted = yield* readsFor([], { XDG_CACHE_HOME: `${first}/.` })
      assert.deepStrictEqual(browserOf(dotted), browserOf(before))
      const links = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const link = join(links, "cache")
      symlinkSync(first, link)
      assert.deepStrictEqual(browserOf(yield* readsFor([], { XDG_CACHE_HOME: link })), browserOf(before))
      // The link moved to another cache folder, whose browser directory has a default of its own: that one's.
      unlinkSync(link)
      symlinkSync(second, link)
      const moved = yield* readsFor([], { XDG_CACHE_HOME: link })
      assert.notDeepEqual(browserOf(moved), browserOf(before))
      assert.deepStrictEqual(browserOf(moved), browserOf(yield* readsFor([], { XDG_CACHE_HOME: second })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("is the browser directory the Engine installs in and reads its last install from, however a link moves", () =>
    Effect.gen(function*() {
      const madeFor = releaseRuns.madeFor ?? ""
      const first = yield* cacheWithDefault(madeFor)
      const second = yield* cacheWithDefault(madeFor)
      // A cache folder whose default browser directory is a link to the first's, as no setting names one.
      const cache = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      mkdirSync(join(cache, "xrio"))
      const link = join(cache, "xrio", "browsers")
      symlinkSync(join(first, "xrio", "browsers"), link)
      const reads = yield* readsFor([], { XDG_CACHE_HOME: cache })
      // The folder of the default file the settings were read with, as the system resolved it.
      assert.strictEqual(directoryOf(reads), realpathSync(join(first, "xrio", "browsers")))
      // The link moved to the second's: the Engine started before still installs in the first, which is what it
      // compares, and a command that reads the settings now reads, and compares, the second's.
      unlinkSync(link)
      symlinkSync(join(second, "xrio", "browsers"), link)
      const now = yield* readsFor([], { XDG_CACHE_HOME: cache })
      assert.strictEqual(directoryOf(now), realpathSync(join(second, "xrio", "browsers")))
      assert.notDeepEqual(browserOf(now), browserOf(reads))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
