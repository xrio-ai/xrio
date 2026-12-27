// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Engine, Relay, ReleaseList, Site, Telemetry } from "@xrio-ai/engine"
import { systemPath } from "@xrio-ai/engine/test/Paths"
import { Ajv2020 } from "ajv/dist/2020.js"
import { ConfigProvider, Effect, FileSystem, Metric, Option, Redacted, Result, Schema } from "effect"
import { Command } from "effect/cli"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { afterAll } from "vitest"
import { HttpUrl } from "xrio-contract"
import { parse } from "yaml"
import { Place } from "../src/ConfigFile.ts"
import {
  allowFromText,
  builtInReleaseList,
  collectorHeadersOf,
  engineOptions,
  engineOptionsFor,
  fileJsonSchema,
  readSettings,
  settingKinds,
  type Settings,
  settingsFlags,
  telemetry,
  valuesOf
} from "../src/Settings.ts"
import { nameRefused, unreadable } from "./HeaderReasons.ts"
import { withVariable } from "./ProcessVariable.ts"
import { settingsReadOrProblem } from "./ReadSettings.ts"

/** Settings as read, each one given or at its default, whichever a test leaves alone. */
const settings: Settings = {
  browser: Option.none(),
  browserDirectory: Option.some("/var/xrio/browsers"),
  locationDatabase: "/var/xrio/location.mmdb",
  stateDirectory: "/var/xrio/state",
  maxAge: 0,
  keepCachedForMs: Option.none(),
  contentWorkers: Option.none(),
  maxBodyMiB: 100,
  echoEndpoint: Schema.decodeUnknownSync(HttpUrl)("https://echo.test/"),
  directExitIpMaxAgeMs: Engine.defaultDirectExitIpMaxAgeMs,
  nameResolver: Option.none(),
  pricePerGigabyte: Option.none(),
  pricePerBrowserHour: Option.none(),
  otlpEndpoint: Option.none(),
  otlpHeaders: Option.none(),
  metricSites: Telemetry.defaultMetricSites,
  releaseCheck: true,
  autoUpdate: false,
  releaseList: Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(builtInReleaseList),
  minFreeBytes: Engine.defaultMinFreeBytes,
  browserCheckIntervalMs: 10_000,
  browserAnswerTimeoutMs: 30_000,
  sessionsPerBrowser: 1_000,
  browserMaxMemoryMiB: 2_048,
  siteMaxInFlight: Option.none(),
  siteIntervalMs: 0,
  siteBackoffMs: 0,
  siteMaxBackoffMs: 60_000,
  siteHonorRetryAfter: false,
  siteMaxRetryAfterMs: Option.none(),
  playbookForgetAfterMs: 1_000,
  playbookProbeShare: 0.05,
  completeReadsInAuto: Option.some("off"),
  jobLeaseMs: 30_000,
  jobKeepEndedForMs: 1_000,
  jobMaxSiteWaitMs: 600_000,
  jobMaxStoredBytes: 1_000,
  allow: [],
  webhookAllow: [],
  proxy: Option.none(),
  webhookSecret: Option.none(),
  pinnedModes: {},
  searchBackend: Option.none()
}

const browser = "/opt/xrio/chrome"

/**
 * `effect` with this process's `PATH` set to `path`, or unset, as the
 * browser's launch takes it (`Browser.environmentFrom`), and put back after.
 */
const withPath = <A, E, R>(path: string | undefined, effect: Effect.Effect<A, E, R>) =>
  withVariable("PATH", path, effect)

/**
 * A home folder of the file's own, removed after its cases: one that exists,
 * since on Windows the default browser directory made from the home is
 * refused where the folder it would be made in lets other accounts add to
 * it, as a drive's root does.
 */
const home = mkdtempSync(join(tmpdir(), "xrio-home-"))
afterAll(() => rmSync(home, { recursive: true, force: true }))

/**
 * The cache's partition for the Engine `xrio` would run with the command
 * line `args`, in `workingDirectory`, on this system, with `path` as the
 * launch's `PATH`, no other variable and no config file, its options built
 * as every command builds them (`engineOptionsFor`).
 */
const partitionFor = (args: ReadonlyArray<string>, workingDirectory: string, path?: string) =>
  Effect.gen(function*() {
    const partitions: Array<string> = []
    const probe = Command.make("probe", { settings: settingsFlags }, ({ settings: flags }) =>
      Effect.gen(function*() {
        const read = valuesOf((yield* readSettings(Option.none(), flags)).reads)
        partitions.push(
          Engine.cachePartition(
            yield* engineOptionsFor(read, Option.getOrElse(read.browser, () => resolve("/opt/xrio/unnamed")))
          )
        )
      }))
    yield* withPath(path, Command.runWith(probe, { version: "test" })(args))
    return partitions[0]
  }).pipe(
    Effect.provideService(Place, { workingDirectory, platform: process.platform, home }),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provide(NodeServices.layer)
  )

/**
 * The release check `xrio` gives the Engine for the command line `args`,
 * with the variables `env` and no config file, as every command reads the
 * settings, or none where it is off.
 */
const releaseCheckFor = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    const found: Array<Engine.EngineOptions["releaseCheck"]> = []
    const probe = Command.make(
      "probe",
      { settings: settingsFlags },
      ({ settings: flags }) =>
        Effect.gen(function*() {
          found.push(
            engineOptions(valuesOf((yield* readSettings(Option.none(), flags)).reads), browser).releaseCheck
          )
        })
    )
    yield* Command.runWith(probe, { version: "test" })(args)
    return found
  }).pipe(
    Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provide(NodeServices.layer)
  )

/**
 * How long a Direct Session reuses the last Direct Exit IP, as `xrio` gives
 * the Engine for the command line `args`, with the variables `env` and no
 * config file, as every command reads the settings.
 */
const directExitIpMaxAgeFor = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    const found: Array<Engine.EngineOptions["directExitIpMaxAgeMs"]> = []
    const probe = Command.make(
      "probe",
      { settings: settingsFlags },
      ({ settings: flags }) =>
        Effect.gen(function*() {
          found.push(
            engineOptions(valuesOf((yield* readSettings(Option.none(), flags)).reads), browser).directExitIpMaxAgeMs
          )
        })
    )
    yield* Command.runWith(probe, { version: "test" })(args)
    return found
  }).pipe(
    Effect.provideService(Place, { workingDirectory: home, platform: process.platform, home }),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provide(NodeServices.layer)
  )

/** Why `xrio` refuses to build the Engine's options for the command line `args`, as `partitionFor` runs it. */
const refusal = (args: ReadonlyArray<string>, workingDirectory: string, path?: string) =>
  Effect.map(Effect.flip(partitionFor(args, workingDirectory, path)), (error) => String(error))

/**
 * A folder of the test's own holding a program named `name`, which does
 * nothing, as the system resolves it, as the Engine's options give a
 * browser's path, wherever the system's temporary folder is a link.
 */
const folderWithProgram = (name: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
    yield* fileSystem.writeFileString(`${folder}/${name}`, "#!/bin/sh\n")
    yield* fileSystem.chmod(`${folder}/${name}`, 0o755)
    return folder
  })

describe("the cache's partition", () => {
  it.effect("tells apart the files a relative path names from two working directories", () =>
    Effect.gen(function*() {
      // Absolute on this system: on Windows, on the current drive.
      const [checkoutA, checkoutB] = [resolve("/checkout-a"), resolve("/checkout-b")]
      for (const args of [["--browser", "out/chrome"], ["--location-database", "db.mmdb"]]) {
        const fromA = yield* partitionFor(args, checkoutA)
        const fromB = yield* partitionFor(args, checkoutB)
        assert.isString(fromA, args.join(" "))
        assert.notStrictEqual(fromA, fromB, args.join(" "))
      }
      // An absolute path is the same wherever xrio runs.
      for (
        const args of [["--browser", resolve("/opt/xrio/chrome")], ["--location-database", resolve("/srv/db.mmdb")]]
      ) {
        const fromA = yield* partitionFor(args, checkoutA)
        assert.isString(fromA, args.join(" "))
        assert.strictEqual(fromA, yield* partitionFor(args, checkoutB), args.join(" "))
      }
    }))
})

// POSIX's lookup of a program named alone: PATH's folders joined by :, /usr/bin and /bin without it, and a program by
// its name with no extension. Windows' lookup is SettingsWindowsPaths.test.ts's.
describe.skipIf(process.platform === "win32")("a browser named without a /", () => {
  it.effect("is keyed by the file PATH holds of that name, so that two PATHs finding two programs do not share results", () =>
    Effect.gen(function*() {
      const first = yield* folderWithProgram("xrio-test-browser")
      const second = yield* folderWithProgram("xrio-test-browser")
      const args = ["--browser", "xrio-test-browser"]
      const fromFirst = yield* partitionFor(args, "/checkout", `/nonexistent:${first}:${second}`)
      const fromSecond = yield* partitionFor(args, "/checkout", second)
      assert.include(fromFirst, JSON.stringify(`${first}/xrio-test-browser`))
      assert.include(fromSecond, JSON.stringify(`${second}/xrio-test-browser`))
      assert.notStrictEqual(fromFirst, fromSecond)
      // A relative folder, and an empty one, are read from the working directory, a `:` in its name included.
      assert.include(
        yield* partitionFor(args, dirname(first), basename(first)),
        JSON.stringify(`${first}/xrio-test-browser`)
      )
      const fileSystem = yield* FileSystem.FileSystem
      const timed = `${first}/10:00`
      yield* fileSystem.makeDirectory(timed)
      yield* fileSystem.writeFileString(`${timed}/xrio-test-browser`, "#!/bin/sh\n")
      yield* fileSystem.chmod(`${timed}/xrio-test-browser`, 0o755)
      assert.include(yield* partitionFor(args, timed, ""), JSON.stringify(`${timed}/xrio-test-browser`))
      // A name no folder holds, of PATH or, without PATH, of the default folders, is refused: no launch looks it up again.
      assert.include(
        yield* refusal(["--browser", "xrio-no-such-browser"], "/checkout", first),
        `The browser xrio-no-such-browser is in none of PATH's folders, ${first}.`
      )
      assert.include(
        yield* refusal(args, first),
        "The browser xrio-test-browser is in none of the default folders, /usr/bin and /bin"
      )
      // The first file of that name is taken, whether or not it can run: the Engine launches it, and one that cannot
      // run fails the start, naming it, rather than a later folder's being run.
      const unrunnable = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      yield* fileSystem.writeFileString(`${unrunnable}/xrio-test-browser`, "#!/bin/sh\n")
      yield* fileSystem.chmod(`${unrunnable}/xrio-test-browser`, 0o644)
      assert.include(
        yield* partitionFor(args, "/checkout", `${unrunnable}:${second}`),
        JSON.stringify(`${unrunnable}/xrio-test-browser`)
      )
      // A folder, not a file, of that name is passed over, and with no file of the name the name is refused.
      yield* fileSystem.makeDirectory(`${second}/xrio-test-folder`)
      assert.include(
        yield* refusal(["--browser", "xrio-test-folder"], "/checkout", second),
        `The browser xrio-test-folder is in none of PATH's folders, ${second}.`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("is looked for in the default folders without PATH, as the launch looks for it then", () =>
    Effect.gen(function*() {
      const unset = yield* withPath(undefined, engineOptionsFor(settings, "sh"))
      const given = yield* withPath("/usr/bin:/bin", engineOptionsFor(settings, "sh"))
      assert.notStrictEqual(unset.browser.executablePath, "sh")
      assert.strictEqual(unset.browser.executablePath, given.browser.executablePath)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("is given to the Engine as the file PATH holds of its name, which the Engine launches and keys its cache by", () =>
    Effect.gen(function*() {
      const folder = yield* folderWithProgram("xrio-test-browser")
      const options = yield* withPath(folder, engineOptionsFor(settings, "xrio-test-browser"))
      assert.strictEqual(options.browser.executablePath, `${folder}/xrio-test-browser`)
      assert.include(Engine.cachePartition(options), JSON.stringify(`${folder}/xrio-test-browser`))
      // One given by its path is launched as given.
      const given = yield* withPath(folder, engineOptionsFor(settings, `${folder}/xrio-test-browser`))
      assert.strictEqual(given.browser.executablePath, `${folder}/xrio-test-browser`)
      // One named alone that no folder holds is refused, naming it and the folders it was looked for in.
      const missing = yield* Effect.flip(withPath(folder, engineOptionsFor(settings, "xrio-no-such-browser")))
      assert.strictEqual(
        missing.message,
        `The browser xrio-no-such-browser is in none of PATH's folders, ${folder}. Name it by its path, or put it in `
          + "one of them"
      )
      // An empty entry, which the look reads as the working directory, is named so.
      const trailing = yield* Effect.flip(withPath(`${folder}:`, engineOptionsFor(settings, "xrio-no-such-browser")))
      assert.include(trailing.message, `in none of PATH's folders, ${folder} and the working directory.`)
      // With PATH unset, the folders it looks in, and advice that does not name PATH as set.
      const unset = yield* Effect.flip(withPath(undefined, engineOptionsFor(settings, "xrio-no-such-browser")))
      assert.strictEqual(
        unset.message,
        "The browser xrio-no-such-browser is in none of the default folders, /usr/bin and /bin, which are looked in "
          + "since PATH is unset. Name it by its path, or set PATH to folders that hold it"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("engineOptions", () => {
  it("gives the browser an environment without the Engine's secrets, its server's key and its proxy's", () => {
    const secrets = { XRIO_API_KEY: "SERVERKEYSECRET6643", XRIO_PROXY: "http://user:PROXYSECRET2251@proxy.test:8080" }
    const before = Object.fromEntries(Object.keys(secrets).map((name) => [name, process.env[name]]))
    Object.assign(process.env, secrets)
    try {
      const { environment } = engineOptions(settings, browser).browser
      for (const [name, value] of Object.entries(secrets)) {
        assert.notProperty(environment, name)
        assert.notInclude(Object.values(environment).join("\n"), value)
      }
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it("gives the Engine the name resolver the settings name, and none when they name none", () => {
    const resolver = Schema.decodeUnknownSync(Relay.NameResolverUrl)("https://resolver.test/dns-query")
    assert.strictEqual(
      engineOptions({ ...settings, nameResolver: Option.some(resolver) }, browser).nameResolver,
      resolver
    )
    assert.notProperty(engineOptions(settings, browser), "nameResolver")
  })

  it("gives the Engine the browser, the state directory and the maximum age in milliseconds", () => {
    const options = engineOptions({ ...settings, maxAge: 90 }, browser)
    assert.strictEqual(options.browser.executablePath, browser)
    assert.strictEqual(options.stateDirectory, "/var/xrio/state")
    assert.strictEqual(options.maxAgeMs, 90_000)
  })

  it("gives the Engine the number of Content workers the settings name, and leaves it to its default otherwise", () => {
    assert.strictEqual(engineOptions({ ...settings, contentWorkers: Option.some(0) }, browser).contentWorkers, 0)
    assert.notProperty(engineOptions(settings, browser), "contentWorkers")
  })

  it("leaves out the time to keep cached results unless the settings give it, since giving it lowers older ones", () => {
    assert.strictEqual(
      engineOptions({ ...settings, keepCachedForMs: Option.some(60_000) }, browser).keepCachedForMs,
      60_000
    )
    assert.notProperty(engineOptions(settings, browser), "keepCachedForMs")
  })

  it("gives the Engine each rate the settings set, and none they leave out", () => {
    const both = { ...settings, pricePerGigabyte: Option.some(4.5), pricePerBrowserHour: Option.some(0.02) }
    assert.deepStrictEqual(engineOptions(both, browser).rates, { perGigabyte: 4.5, perBrowserHour: 0.02 })
    const one = { ...settings, pricePerBrowserHour: Option.some(0) }
    assert.deepStrictEqual(engineOptions(one, browser).rates, { perBrowserHour: 0 })
    assert.deepStrictEqual(engineOptions(settings, browser).rates, {})
  })

  it("gives the Engine the browser limits, the Site limits and the free space to keep", () => {
    const options = engineOptions({
      ...settings,
      browserCheckIntervalMs: 5_000,
      browserAnswerTimeoutMs: 6_000,
      sessionsPerBrowser: 7,
      browserMaxMemoryMiB: 8,
      siteMaxInFlight: Option.some(3),
      siteIntervalMs: 250,
      siteBackoffMs: 500,
      siteMaxBackoffMs: 9_000,
      minFreeBytes: 0
    }, browser)
    assert.deepStrictEqual(options.browserLimits, {
      checkIntervalMs: 5_000,
      answerTimeoutMs: 6_000,
      sessionsPerBrowser: 7,
      maxMemoryMiB: 8
    })
    assert.deepStrictEqual(options.siteLimits, {
      maxInFlight: 3,
      intervalMs: 250,
      backoffMs: 500,
      maxBackoffMs: 9_000,
      honorRetryAfter: false
    })
    assert.strictEqual(options.minFreeBytes, 0)
    // With nothing set, no limit reaches the Engine: no place in flight, no interval and no backoff.
    assert.deepStrictEqual(engineOptions(settings, browser).siteLimits, {
      intervalMs: 0,
      backoffMs: 0,
      maxBackoffMs: 60_000,
      honorRetryAfter: false
    })
    const capped = engineOptions(
      { ...settings, siteHonorRetryAfter: true, siteMaxRetryAfterMs: Option.some(30_000) },
      browser
    )
    assert.strictEqual(capped.siteLimits?.honorRetryAfter, true)
    assert.strictEqual(capped.siteLimits?.maxRetryAfterMs, 30_000)
  })

  it("gives the Engine the job settings, and fetches no page of a job whatever they say", () => {
    const options = engineOptions({ ...settings, jobMaxStoredBytes: 4_096, jobLeaseMs: 2_000 }, browser)
    assert.deepStrictEqual(options.jobs, {
      concurrency: 0,
      leaseMs: 2_000,
      keepEndedForMs: 1_000,
      maxSiteWaitMs: 600_000,
      maxStoredBytes: 4_096
    })
  })

  it("gives the Engine the Playbooks' settings, the pinned Modes among them", () => {
    const options = engineOptions(
      { ...settings, pinnedModes: { "example.com": "headed" }, playbookProbeShare: 0 },
      browser
    )
    assert.deepStrictEqual(options.playbooks, {
      pinnedModes: { "example.com": "headed" },
      forgetAfterMs: 1_000,
      probeShare: 0
    })
  })

  it("gives the Engine complete reads in auto at each value's moment and level, and none while off", () => {
    // Off, the Engine reads no score and keys its cache as it did before there was a setting.
    assert.notProperty(engineOptions(settings, browser), "completeReadsInAuto")
    assert.strictEqual(
      Engine.cachePartition(engineOptions(settings, browser)),
      Engine.cachePartition(
        engineOptions({ ...settings, completeReadsInAuto: Option.some("off") }, browser)
      )
    )
    for (
      const [value, option] of [
        ["high", { at: "bodyEndAndHalfSecond", level: "high" }],
        ["balanced", { at: "bodyEndAndHalfSecond", level: "balanced" }],
        ["eager", { at: "bodyEndAndHalfSecond", level: "eager" }],
        ["high-body-end", { at: "bodyEnd", level: "high" }],
        ["balanced-body-end", { at: "bodyEnd", level: "balanced" }],
        ["eager-body-end", { at: "bodyEnd", level: "eager" }]
      ] as const
    ) {
      const options = engineOptions({ ...settings, completeReadsInAuto: Option.some(value) }, browser)
      assert.deepStrictEqual(options.completeReadsInAuto, option)
      assert.notProperty(options, "earlyReadMemory")
    }
    // Strict takes the second look, learning from each Site's earlier pages, as no other level does.
    const strict = engineOptions({ ...settings, completeReadsInAuto: Option.some("strict") }, browser)
    assert.deepStrictEqual(strict.completeReadsInAuto, { at: "bodyEndAndHalfSecond", level: "strict" })
    assert.isTrue(strict.earlyReadMemory)
    // Unset is off, its default.
    assert.deepStrictEqual(
      engineOptions({ ...settings, completeReadsInAuto: Option.none() }, browser),
      engineOptions({ ...settings, completeReadsInAuto: Option.some("off") }, browser)
    )
  })

  it("gives the Engine through a Proxy Source the complete reads a setting gives, and none by default", () => {
    const proxy = Option.some(Redacted.make("http://user-session-a:secret@proxy.test:8000"))
    // Unset, nothing: no page is returned early through it, and the Engine warns of no value the user did not give.
    const unset = engineOptions({ ...settings, completeReadsInAuto: Option.none(), proxy }, browser)
    assert.notProperty(unset, "completeReadsInAuto")
    assert.notProperty(unset, "earlyReadMemory")
    assert.strictEqual(
      Engine.cachePartition(unset),
      Engine.cachePartition(engineOptions({ ...settings, proxy }, browser))
    )
    // Given, as given, strict among them, so that the Engine warns that it does nothing there.
    const strict = engineOptions({ ...settings, completeReadsInAuto: Option.some("strict"), proxy }, browser)
    assert.deepStrictEqual(strict.completeReadsInAuto, { at: "bodyEndAndHalfSecond", level: "strict" })
    assert.isTrue(strict.earlyReadMemory)
    const high = engineOptions({ ...settings, completeReadsInAuto: Option.some("high"), proxy }, browser)
    assert.deepStrictEqual(high.completeReadsInAuto, { at: "bodyEndAndHalfSecond", level: "high" })
  })

  it("gives the Engine the release check only when it is on, with the list it reads", () => {
    const list = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)("https://releases.test/browsers.json")
    assert.deepStrictEqual(engineOptions({ ...settings, releaseList: list }, browser).releaseCheck, { list })
    // Off, a list named alone asks nothing.
    assert.notProperty(engineOptions({ ...settings, releaseCheck: false, releaseList: list }, browser), "releaseCheck")
  })

  it.effect("gives the Engine the release check with the built-in list by default, and none with the check turned off", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* releaseCheckFor([]), [{ list: settings.releaseList }])
      assert.deepStrictEqual(yield* releaseCheckFor(["--release-check", "false"]), [undefined])
      assert.deepStrictEqual(yield* releaseCheckFor([], { XRIO_RELEASE_CHECK: "false" }), [undefined])
    }))

  it.effect("gives the Engine how long a Direct Exit IP is reused, an hour by default, from a flag or a variable", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* directExitIpMaxAgeFor([]), [3_600_000])
      assert.deepStrictEqual(yield* directExitIpMaxAgeFor(["--direct-exit-ip-max-age-ms", "0"]), [0])
      assert.deepStrictEqual(yield* directExitIpMaxAgeFor([], { XRIO_DIRECT_EXIT_IP_MAX_AGE_MS: "60000" }), [60_000])
    }))

  it("gives the Engine the Search Backend the settings name, and none when they name none, so that the Engine keeps its own", () => {
    assert.deepStrictEqual(
      engineOptions({ ...settings, searchBackend: Option.some("duckduckgo") }, browser).search,
      { backend: "duckduckgo" }
    )
    assert.notProperty(engineOptions(settings, browser), "search")
  })

  it("gives the Engine the webhooks' own list of private destinations, apart from the pages'", () => {
    const options = engineOptions({ ...settings, allow: ["10.0.0.0/8"], webhookAllow: ["127.0.0.1"] }, browser)
    assert.deepStrictEqual([options.allow, options.webhooks], [["10.0.0.0/8"], { allow: ["127.0.0.1"] }])
  })

  it("gives the Engine the Proxy Source the settings name, and none without one", () => {
    const proxy = "http://user-session-a:secret@proxy.test:8000"
    assert.deepStrictEqual(
      engineOptions({ ...settings, proxy: Option.some(Redacted.make(proxy)) }, browser).proxySource,
      { url: proxy }
    )
    assert.notProperty(engineOptions(settings, browser), "proxySource")
  })
})

describe("the JSON Schema of xrio.yaml", () => {
  const schema = fileJsonSchema()
  const properties = (schema as { readonly properties: Record<string, { readonly description?: string }> }).properties

  it("is the one the repository publishes, generated/xrio.schema.json, which `xrio config schema` writes", () => {
    assert.strictEqual(
      readFileSync(new URL("../generated/xrio.schema.json", import.meta.url), "utf8"),
      `${JSON.stringify(schema, null, 2)}\n`,
      "write it again with: node apps/xrio/src/main.ts config schema > apps/xrio/generated/xrio.schema.json"
    )
  })

  it("says of locationDatabase what an installed xrio's user can give it, the one xrio browser install fetches, then one of their own", () => {
    const description = properties["locationDatabase"]?.description ?? ""
    assert.include(
      description,
      "a MaxMind DB file with city records: by default the one xrio browser install fetches, which this release was "
        + "tested with, or the one xrio browser update or autoUpdate fetches for a newer build it installs, at "
        + "xrio/dbip-city-lite.mmdb"
    )
    assert.include(description, "on Windows; or any other of your own, under its own terms; a relative path")
  })

  it("says of proxy, otlpHeaders and webhookSecret that their reference may not name NODE_OPTIONS, which the read refuses", () => {
    for (const key of ["proxy", "otlpHeaders", "webhookSecret"]) {
      assert.include(properties[key]?.description, "not NODE_OPTIONS, which an Engine a client starts is not given")
    }
  })

  it("says of otlpEndpoint that without a collector no traces, metrics or logs are exported, and no more", () => {
    // The setting turns off the export alone: the release check, when it is on, and each Session's Exit IP check
    // still make their requests without a collector, so its description says what the setting itself governs.
    assert.match(
      properties["otlpEndpoint"]?.description ?? "",
      /; without a collector, no traces, metrics or logs are exported$/u
    )
  })

  it("says of directExitIpMaxAgeMs that a reused Exit IP brings languages only to a Session that presents a Persona", () => {
    // A Session that presents the machine is given the Exit IP's timezone alone and keeps the browser's own
    // languages, so the description must not say that every Session keeps the languages of a stale Exit IP.
    const description = properties["directExitIpMaxAgeMs"]?.description ?? ""
    assert.include(
      description,
      "and for a Session that presents a Persona the languages of its country, while one that presents the machine "
        + "keeps the browser's own languages."
    )
    assert.notInclude(description, "timezone and languages")
  })

  it("takes the files xrio reads, and refuses an unknown key and a secret written in the file", () => {
    const validate = new Ajv2020({ strict: true }).compile(schema)
    const valid = parse(`
browser: /opt/xrio/chrome
maxAge: 60
allow: [10.0.0.0/8]
proxy: \${MY_PROXY}
otlpHeaders: \${MY_HEADERS}
webhookSecret: \${MY_WEBHOOK_SECRET}
webhookAllow: [127.0.0.1]
metricSites: 0
siteLimits:
  maxInFlight: 4
browserLimits:
  maxMemoryMiB: 4096
playbooks:
  pinnedModes:
    example.com: headed
jobs:
  maxStoredBytes: 1024
`)
    assert.isTrue(validate(valid), JSON.stringify(validate.errors))
    assert.isFalse(validate({ siteLimits: { maxInflight: 4 } }))
    assert.isFalse(validate({ unknown: 1 }))
    assert.isFalse(validate({ proxy: "http://user-session-a:secret@proxy.test:8000" }))
    assert.isFalse(validate({ otlpHeaders: "Authorization=Bearer%20secret" }))
    assert.isFalse(validate({ webhookSecret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` }))
    assert.isFalse(validate({ metricSites: 10_001 }))
    assert.isFalse(validate({ metricSites: 1.5 }))
    assert.isFalse(validate({ siteLimits: { maxInFlight: 0 } }))
    // As the file is read: a key with no value is refused, and so is a URL of another scheme or with credentials.
    assert.isFalse(validate({ maxAge: null }))
    assert.isFalse(validate({ siteLimits: null }))
    assert.isFalse(validate({ echoEndpoint: "not-a-url" }))
    assert.isFalse(validate({ otlpEndpoint: "http://user:secret@collector.test:4318" }))
    // A query or fragment, after which the exporters would put each signal's path.
    assert.isFalse(validate({ otlpEndpoint: "https://collector.test/otlp?tenant=blue" }))
    assert.isFalse(validate({ otlpEndpoint: "https://collector.test/otlp#blue" }))
    assert.isTrue(validate({ otlpEndpoint: "https://collector.test/otlp" }))
    assert.isFalse(validate({ nameResolver: "http://resolver.test/dns-query" }))
    assert.isTrue(validate({ echoEndpoint: "HTTPS://echo.test/", nameResolver: "https://resolver.test/dns-query" }))
    // An empty file, and a URL as the URL Standard reads it, are taken as the file is read.
    assert.isTrue(validate(null))
    assert.isTrue(validate({ echoEndpoint: "https:echo.test", otlpEndpoint: "https://@collector.test/" }))
    assert.isTrue(validate({ otlpEndpoint: "https://:@collector.test/" }))
    assert.isFalse(validate({ otlpEndpoint: "https://user:@collector.test/" }))
    assert.isFalse(validate({ otlpEndpoint: "https://:secret@collector.test/" }))
    // A tab or a line break, which the URL Standard drops, is refused, as xrio refuses it.
    assert.isFalse(validate({ otlpEndpoint: "https://:\t@collector.test/" }))
    assert.isFalse(validate({ otlpEndpoint: "https:/\t/user:secret@collector.test/" }))
    assert.isFalse(validate({ echoEndpoint: "https://echo.test/\n" }))
    // A control character and space at either end too, which xrio refuses as it reads the URL.
    assert.isFalse(validate({ otlpEndpoint: "\u0000https://collector.test/" }))
    assert.isFalse(validate({ otlpEndpoint: "https://collector.test/ " }))
    assert.isFalse(validate({ otlpEndpoint: " https://collector.test/" }))
    // A path with a NUL, or none, as xrio refuses it.
    assert.isFalse(validate({ browser: "/opt/chrome\u0000" }))
    assert.isFalse(validate({ stateDirectory: "" }))
    assert.isTrue(validate({ locationDatabase: "/var/xrio/dbip-city-lite.mmdb" }))
    // The release check is on or off, and its list a URL, whose scheme and host the read checks further.
    assert.isTrue(validate({ releaseCheck: true, releaseList: "https://releases.test/browsers.json" }))
    assert.isFalse(validate({ releaseCheck: "yes" }))
    // autoUpdate is on or off.
    assert.isTrue(validate({ autoUpdate: true }))
    assert.isFalse(validate({ autoUpdate: "yes" }))
    assert.isFalse(validate({ releaseList: "https://user:secret@releases.test/browsers.json" }))
    // A Search Backend by its name, and no other name.
    for (const backend of ["bing", "duckduckgo"]) assert.isTrue(validate({ search: { backend } }), backend)
    assert.isFalse(validate({ search: { backend: "google" } }))
    assert.isFalse(validate({ search: { backend: "Bing" } }))
    assert.isFalse(validate({ search: { backend: "" } }))
    assert.isFalse(validate({ search: { engine: "bing" } }))
  })

  it("refuses a path holding U+FFFD or an unpaired surrogate, and takes a character past U+FFFF, with or without Unicode mode", () => {
    for (const unicodeRegExp of [true, false]) {
      const validate = new Ajv2020({ strict: true, unicodeRegExp }).compile(fileJsonSchema())
      assert.isFalse(validate({ stateDirectory: `/srv/a\uFFFD` }), String(unicodeRegExp))
      assert.isFalse(validate({ stateDirectory: "/srv/a\uD800" }), String(unicodeRegExp))
      assert.isTrue(validate({ stateDirectory: "/srv/\u{1D4B3}" }), String(unicodeRegExp))
    }
  })
})

describe("allowFromText", () => {
  // An entry as a host name, an address or a range is written: no comma, and no space around it.
  const Entry = Schema.String.check(Schema.isPattern(/^[a-z0-9.:/-]{1,20}$/u))
  // What may stand between two entries: a comma, with spaces about it and empty items beside it.
  const Gap = Schema.String.check(Schema.isPattern(/^ *,[ ,]*$/u))

  it.prop(
    "reads back the entries, as --allow repeated gives them, whatever spaces and empty items stand between them",
    [Schema.Array(Entry), Schema.Array(Gap), Schema.String.check(Schema.isPattern(/^[ ,]*$/u))],
    ([entries, gaps, edge]) => {
      const text = edge + entries.map((entry, index) => index === 0 ? entry : `${gaps[index] ?? ","}${entry}`).join("")
        + edge
      assert.deepStrictEqual(allowFromText(text), entries)
    }
  )
})

describe("settingKinds", () => {
  it("places every setting under one of the four kinds a working directory's file may not set, or none", () => {
    assert.deepStrictEqual(Object.fromEntries(settingKinds()), {
      browser: "program",
      browserDirectory: "program",
      otlpEndpoint: "destination",
      otlpHeaders: "destination",
      metricSites: "relaxes",
      echoEndpoint: "destination",
      nameResolver: "destination",
      proxy: "destination",
      releaseCheck: "destination",
      autoUpdate: "program",
      releaseList: "destination",
      stateDirectory: "state",
      locationDatabase: "state",
      allow: "relaxes",
      webhookAllow: "relaxes",
      webhookSecret: "destination",
      minFreeBytes: "relaxes",
      directExitIpMaxAgeMs: "relaxes",
      contentWorkers: "relaxes",
      "jobs.maxStoredBytes": "relaxes",
      "siteLimits.maxInFlight": "relaxes",
      "siteLimits.intervalMs": "relaxes",
      "siteLimits.backoffMs": "relaxes",
      "siteLimits.maxBackoffMs": "relaxes",
      "siteLimits.honorRetryAfter": "relaxes",
      "siteLimits.maxRetryAfterMs": "relaxes",
      "playbooks.pinnedModes": "relaxes",
      maxAge: "state",
      keepCachedForMs: "state",
      maxBodyMiB: "relaxes",
      pricePerGigabyte: "none",
      pricePerBrowserHour: "none",
      "browserLimits.checkIntervalMs": "relaxes",
      "browserLimits.answerTimeoutMs": "relaxes",
      "browserLimits.sessionsPerBrowser": "relaxes",
      "browserLimits.maxMemoryMiB": "relaxes",
      "playbooks.forgetAfterMs": "state",
      "playbooks.probeShare": "relaxes",
      completeReadsInAuto: "relaxes",
      "jobs.leaseMs": "relaxes",
      "jobs.keepEndedForMs": "state",
      "jobs.maxSiteWaitMs": "relaxes",
      // A Search's query is sent to the Search Backend it names.
      "search.backend": "destination"
    })
  })
})

/** Headers of names that differ in more than case, as a collector's would. */
const DistinctHeaders = Schema.Array(Schema.Struct({ name: Telemetry.HeaderName, value: Telemetry.HeaderValue })).pipe(
  Schema.check(
    Schema.makeFilter((headers) => new Set(headers.map((header) => header.name.toLowerCase())).size === headers.length)
  )
)

describe("collectorHeadersOf", () => {
  it.prop("reads back every list of headers written as OpenTelemetry writes them", [DistinctHeaders], ([headers]) => {
    const text = headers.map((header) => ` ${header.name} = ${encodeURIComponent(header.value)} `).join(",")
    assert.deepStrictEqual(
      collectorHeadersOf(`${text},`),
      Result.succeed(
        Telemetry.CollectorHeaders.make(Object.fromEntries(headers.map((header) => [header.name, header.value])))
      )
    )
  })

  it.prop("reads any text, or tells why not without repeating any of it", [Schema.String], ([text]) => {
    const read = collectorHeadersOf(text)
    if (Result.isFailure(read)) assert.match(read.failure, unreadable)
  })

  it("refuses a name the export sets itself or could not send, in any case, without repeating it", () => {
    for (
      const name of [
        "__proto__",
        "Upgrade",
        "content-type",
        "Content-Encoding",
        "Host",
        "Transfer-Encoding",
        "User-Agent",
        "Sec-Fetch-Mode",
        "Proxy-Authorization",
        "TE",
        "Proxy-Connection",
        "HTTP2-Settings"
      ]
    ) {
      assert.deepStrictEqual(
        collectorHeadersOf(`Authorization=a,${name}=b`),
        Result.fail(
          nameRefused(2)
        ),
        name
      )
    }
  })

  it("refuses a name given twice, in any case", () => {
    assert.deepStrictEqual(
      collectorHeadersOf("Authorization=a,authorization=b"),
      Result.fail("header 2 has the name of an earlier one")
    )
  })
})

describe("telemetry", () => {
  it.effect("bounds the Sites the metrics name to --metric-sites", () =>
    Effect.gen(function*() {
      const layer = telemetry({ ...settings, metricSites: Telemetry.MetricSites.make(1) })
      const sites = yield* Effect.gen(function*() {
        for (const site of ["one.example", "two.example"]) {
          yield* Telemetry.recordAttempt({ site: Site.Site.make(site), mode: "http", verdict: "ok" })
        }
        return (yield* Metric.snapshot).map((metric) => metric.attributes?.["site"])
      }).pipe(Effect.provide(layer))
      assert.sameMembers(sites, ["one.example", Telemetry.otherSites])
    }))
})

/**
 * The value `xrio` reads for `completeReadsInAuto`, `unset` for none, and where from, with the
 * command line `args` and the variables `env`, in and at the home `folder`,
 * or the problem it is refused with.
 */
const completeReadsIn = (folder: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  settingsReadOrProblem({ workingDirectory: folder, platform: process.platform, home: folder }, args, env).pipe(
    Effect.map(({ problem, reads }) => ({
      read: Option.map(reads, ({ completeReadsInAuto }) => ({
        value: Option.getOrElse(completeReadsInAuto.value, () => "unset"),
        source: completeReadsInAuto.source._tag
      })),
      problem: Option.map(problem, ({ message }) => message)
    })),
    Effect.provide(NodeServices.layer)
  )

describe("completeReadsInAuto", () => {
  // The user's own file is read from ~/.config on Linux and macOS, and from elsewhere on Windows.
  it.effect.skipIf(process.platform === "win32")(
    "is unset by default, and read from its flag, then its variable, then the user's own file",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const read = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
          Effect.map(completeReadsIn(folder, args, env), (found) => Option.getOrThrow(found.read))
        assert.deepStrictEqual(yield* read([]), { value: "unset", source: "Default" })
        yield* fileSystem.makeDirectory(join(folder, ".config", "xrio"), { recursive: true })
        yield* fileSystem.writeFileString(join(folder, ".config", "xrio", "xrio.yaml"), "completeReadsInAuto: high\n")
        assert.deepStrictEqual(yield* read([]), { value: "high", source: "File" })
        const variable = { XRIO_COMPLETE_READS_IN_AUTO: "eager-body-end" }
        assert.deepStrictEqual(yield* read([], variable), { value: "eager-body-end", source: "Variable" })
        assert.deepStrictEqual(yield* read(["--complete-reads-in-auto", "strict"], variable), {
          value: "strict",
          source: "Flag"
        })
        // Off is a value, so that a flag or a variable turns off what a file turned on.
        assert.deepStrictEqual(yield* read(["--complete-reads-in-auto", "off"]), { value: "off", source: "Flag" })
        assert.deepStrictEqual(yield* read([], { XRIO_COMPLETE_READS_IN_AUTO: "off" }), {
          value: "off",
          source: "Variable"
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a value that is none of its eight, naming where it came from", () =>
    Effect.gen(function*() {
      // `true` and the moment written apart are not values, nor `strict-body-end`: `strict` has one setting alone.
      for (const value of ["true", "on", "High", "strictest", "strict-body-end", "body-end-high", "high,eager"]) {
        const byFlag = yield* completeReadsIn(home, ["--complete-reads-in-auto", value])
        assert.isTrue(Option.isNone(byFlag.read), value)
        assert.match(Option.getOrThrow(byFlag.problem), /^--complete-reads-in-auto cannot be used: /u, value)
        const byVariable = yield* completeReadsIn(home, [], { XRIO_COMPLETE_READS_IN_AUTO: value })
        assert.match(Option.getOrThrow(byVariable.problem), /^XRIO_COMPLETE_READS_IN_AUTO cannot be used: /u, value)
      }
    }))
})
