// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Browser, type Connection } from "@xrio-ai/driver"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  PlatformError,
  Redacted,
  References,
  Schema,
  Scope
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import { execFileSync } from "node:child_process"
import { CountryCode, type PersonaOs, urlSecretsLeftOut } from "xrio-contract"
import * as BrowserHealth from "../src/BrowserHealth.ts"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
import * as Relay from "../src/Relay.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as UrlNaming from "../src/UrlNaming.ts"
import { executableOfBuildCarrying, forVersion } from "./BuildFolder.ts"
import { type Entry, maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { Refusal } from "./StandIn.ts"
import {
  type Answer,
  type Command,
  echoing,
  makeStandInBrowser,
  type StandInBrowser,
  unreachable
} from "./StandInBrowser.ts"
import { hour, steppedBy } from "./WallClock.ts"

const countryCode = Schema.decodeSync(CountryCode)
const proxy = "http://user-country-us-session-abc123:secret@proxy.example:8000"

/** A user name's two flags, in either order. */
const flags = (countryFirst: boolean, country: string, session: string) =>
  countryFirst ? `-country-${country}-session-${session}` : `-session-${session}-country-${country}`

/** What `warnOfGpuSandbox` logs, by level, message and reason. */
const logged = (machine: PersonaOs, presentsPersonas: boolean) =>
  Effect.gen(function*() {
    const entries: Array<{ level: string; message: unknown; reason: unknown }> = []
    const logger = Logger.make((options) => {
      entries.push({
        level: options.logLevel,
        message: options.message,
        reason: options.fiber.getRef(References.CurrentLogAnnotations)["reason"]
      })
    })
    yield* SessionPool.warnOfGpuSandbox(machine, presentsPersonas).pipe(Effect.provide(Logger.layer([logger])))
    return entries
  })

/** Whether a release that runs as `runnable` says runs a build of each version asked. */
const runs = (runnable: ReleaseList.Runnable) => (version: string) => ReleaseList.runs(runnable, version)

describe("runnableBuilds", () => {
  it.effect("runs any build of the major version the Engine's own Persona library is for", () =>
    Effect.gen(function*() {
      const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
      const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)
      const sameMajor = `${major}.${minor}.${build}.${patch + 1}`
      const laterMajor = `${major + 1}.0.0.0`
      const runnable = yield* SessionPool.runnableBuilds()
      assert.deepStrictEqual(runnable, { madeFor: library, personaSchema: 1 })
      assert.deepStrictEqual([library, sameMajor, laterMajor].map(runs(runnable)), [true, true, false])
    }).pipe(Effect.provide(NodeServices.layer)))
})

/** A pool on a stand-in Xrio Browser of `version` at `executablePath`, made in the test's scope. */
const poolOfXrioBrowser = (
  executablePath: string,
  version: string,
  launchOf: (launch: StandInBrowser["launch"]) => NonNullable<SessionPool.SessionPoolOptions["launch"]> = (launch) =>
    launch
) =>
  Effect.gen(function*() {
    const browser = yield* makeStandInBrowser(undefined, { product: `HeadlessChrome/${version}`, xrioBrowser: true })
    const provided = yield* Layer.build(yield* services)
    return yield* SessionPool.make({
      browser: { executablePath, screen: { width: 1, height: 1 }, environment: {} },
      launch: launchOf(browser.launch)
    }).pipe(Effect.provide(provided))
  })

describe("knowsNavigateThrough", () => {
  // Only an Xrio Browser that knows it arrives through a page it answers itself; an earlier build arrives
  // directly from Google's results, as before it (Fetcher's `navigateOptions`).
  it.effect("tells an Xrio Browser that knows Xrio.navigateThrough from an earlier build and from Chrome", () =>
    Effect.gen(function*() {
      const cases = [
        { options: { xrioBrowser: true }, knows: true },
        { options: { xrioBrowser: true, lacks: ["Xrio.navigateThrough"] }, knows: false },
        { options: {}, knows: false }
      ]
      for (const { options, knows } of cases) {
        const browser = yield* makeStandInBrowser(undefined, options)
        const { connection } = yield* browser.launch({
          executablePath: "/nonexistent/stand-in",
          headless: true,
          screen: { width: 1, height: 1 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: {}
        })
        assert.strictEqual(yield* SessionPool.knowsNavigateThrough(connection), knows, JSON.stringify(options))
        // Asked of a target id that names no page, so that nothing navigates.
        const asked = yield* browser.waitFor((command) => command.method === "Xrio.navigateThrough")
        assert.strictEqual(
          typeof asked.params === "object" && asked.params !== null && "targetId" in asked.params
            ? asked.params.targetId
            : undefined,
          ""
        )
      }
    }).pipe(Effect.scoped))
})

describe("buildLibrary", () => {
  /** The version the Engine's own library is for, and one of its major version that is newer. */
  const versions = Effect.gen(function*() {
    const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
    const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)
    return { library, newer: `${major}.${minor}.${build}.${patch + 1}` }
  })

  it.effect("loads the library a build carries for its own version, a newer one than the Engine's library is for", () =>
    Effect.gen(function*() {
      const { newer } = yield* versions
      const executablePath = yield* executableOfBuildCarrying(forVersion(newer))
      const entries = yield* SessionPool.buildLibrary(executablePath, newer)
      assert.isAbove(entries.length, 0)
      assert.isTrue(entries.every((entry) => entry.device.browserVersion === newer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("finds it beside the executable as named, and where there is none, beside the file a link leads to", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { library, newer } = yield* versions
      // A build of `newer` carrying its own library.
      const build = yield* executableOfBuildCarrying(forVersion(newer))
      yield* fileSystem.writeFileString(build, "")
      // A folder of links to it that gives it another library, for `library`: that one is read, not the build's.
      const linked = yield* executableOfBuildCarrying()
      yield* fileSystem.symlink(build, linked)
      assert.isTrue(
        (yield* SessionPool.buildLibrary(linked, library)).every((entry) => entry.device.browserVersion === library)
      )
      // A link to it in a folder with no library, as one on PATH: the build's own is read.
      const onPath = path.join(yield* fileSystem.makeTempDirectoryScoped(), "xrio-browser")
      yield* fileSystem.symlink(build, onPath)
      assert.isTrue(
        (yield* SessionPool.buildLibrary(onPath, newer)).every((entry) => entry.device.browserVersion === newer)
      )
      // A file with no library beside it, which is no link: refused, naming the folder looked for.
      const bare = path.join(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
      yield* fileSystem.writeFileString(bare, "")
      const refused = yield* Effect.flip(SessionPool.buildLibrary(bare, library))
      // As the system resolves it: on macOS the temporary folder is behind a link.
      assert.strictEqual(refused.entry, path.join(yield* fileSystem.realPath(path.dirname(bare)), "personas"))
      assert.strictEqual(refused.reason, "there is no such folder")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a build's identifier from its archive's file beside it, as its library is found, or none", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const identifier = "0123456789abcdef"
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const build = path.join(folder, "chrome")
      yield* fileSystem.writeFileString(build, "")
      const buildFile = path.join(folder, "xrio-build.json")
      yield* fileSystem.writeFileString(buildFile, JSON.stringify({ version: "156.0.8078.80", build: identifier }))
      assert.strictEqual(yield* SessionPool.buildIdentifierOf(build), identifier)
      // A link to it in a folder with no such file, as one on PATH: the build's own is read.
      const onPath = path.join(yield* fileSystem.makeTempDirectoryScoped(), "xrio-browser")
      yield* fileSystem.symlink(build, onPath)
      assert.strictEqual(yield* SessionPool.buildIdentifierOf(onPath), identifier)
      // None where the file is not there, as for Chrome or a build run from its output directory, and none where it
      // is no JSON or gives no identifier of 16 lowercase hexadecimal digits.
      const bare = path.join(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
      yield* fileSystem.writeFileString(bare, "")
      assert.isUndefined(yield* SessionPool.buildIdentifierOf(bare))
      for (const text of ["not json", "{}", JSON.stringify({ build: identifier.toUpperCase() })]) {
        yield* fileSystem.writeFileString(buildFile, text)
        assert.isUndefined(yield* SessionPool.buildIdentifierOf(build), text)
      }
      // None where a file past the bound, or a folder, is in its place, as the file's own text is a few hundred bytes.
      yield* fileSystem.writeFileString(buildFile, JSON.stringify({ build: identifier, padding: " ".repeat(65_536) }))
      assert.isUndefined(yield* SessionPool.buildIdentifierOf(build))
      yield* fileSystem.remove(buildFile)
      yield* fileSystem.makeDirectory(buildFile)
      assert.isUndefined(yield* SessionPool.buildIdentifierOf(build))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A named pipe in a folder exists on macOS and Linux alone.
  it.effect.skipIf(process.platform === "win32")(
    "reads a named pipe in place of a build's file as no identifier, without waiting for a writer",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const build = `${folder}/chrome`
        yield* fileSystem.writeFileString(build, "")
        // No process opens it to write: a read that waits for one would wait until the test's time ends.
        yield* Effect.sync(() => execFileSync("mkfifo", [`${folder}/xrio-build.json`]))
        assert.isUndefined(yield* SessionPool.buildIdentifierOf(build))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("gives the identifier of the build a link names, and none where the link is changed while it starts", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { newer } = yield* versions
      // Two builds of `newer`, each with its library and the file that names its build.
      const buildOf = (identifier: string) =>
        Effect.gen(function*() {
          const executable = yield* executableOfBuildCarrying(forVersion(newer))
          yield* fileSystem.writeFileString(executable, "")
          yield* fileSystem.writeFileString(
            path.join(path.dirname(executable), "xrio-build.json"),
            JSON.stringify({ version: newer, build: identifier })
          )
          return executable
        })
      const [first, second] = ["1".repeat(16), "2".repeat(16)]
      const [firstBuild, secondBuild] = [yield* buildOf(first), yield* buildOf(second)]
      // A link to the first, as one on PATH.
      const link = path.join(yield* fileSystem.makeTempDirectoryScoped(), "xrio-browser")
      yield* fileSystem.symlink(firstBuild, link)
      assert.strictEqual((yield* poolOfXrioBrowser(link, newer)).browserBuild, first)
      // Changed to the second as the browser starts: which of the two runs cannot be told.
      const switched = yield* poolOfXrioBrowser(
        link,
        newer,
        (launch) => (options) =>
          Effect.andThen(
            Effect.andThen(fileSystem.remove(link), fileSystem.symlink(secondBuild, link)).pipe(Effect.orDie),
            launch(options)
          )
      )
      assert.isUndefined(switched.browserBuild)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a library for another version than the build's, and one this release cannot read", () =>
    Effect.gen(function*() {
      const { library, newer } = yield* versions
      // The Engine's own library, in a build of a newer version.
      const otherVersion = yield* Effect.flip(SessionPool.buildLibrary(yield* executableOfBuildCarrying(), newer))
      assert.include(otherVersion.reason, `the device is for Chrome ${library}, not ${newer}`)
      // A field this release does not know, as a later release's library may have.
      const unknownField = yield* executableOfBuildCarrying((entry) => ({ ...entry, laterField: true }))
      const unreadable = yield* Effect.flip(SessionPool.buildLibrary(unknownField, library))
      assert.deepStrictEqual([unreadable.reason, unreadable.content?.includes("laterField")], [
        "this release cannot read it",
        true
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses an empty library, with which Sessions would present no Persona", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { library } = yield* versions
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      yield* fileSystem.makeDirectory(path.join(folder, "personas"))
      const refused = yield* Effect.flip(SessionPool.buildLibrary(path.join(folder, "chrome"), library))
      // As the system resolves it: on macOS the temporary folder is behind a link.
      assert.strictEqual(refused.entry, path.join(yield* fileSystem.realPath(folder), "personas"))
      assert.strictEqual(refused.reason, "it holds no entries")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("finds it beside the build the system starts for a path with .. after a linked folder", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { library, newer } = yield* versions
      // The build of `newer`, with its own library and a folder inside it.
      const build = path.dirname(yield* executableOfBuildCarrying(forVersion(newer)))
      yield* fileSystem.writeFileString(path.join(build, "chrome"), "")
      yield* fileSystem.makeDirectory(path.join(build, "child"))
      // A folder with a library of another version, holding a link to the build's inner folder: `link/..` is the
      // build's folder to Linux and macOS, where reading the path as text, as Windows reads an ordinary path, would
      // give this folder.
      const work = path.dirname(yield* executableOfBuildCarrying())
      yield* fileSystem.symlink(path.join(build, "child"), path.join(work, "link"))
      // Windows reads a `..` in an ordinary path by the path's text, as it starts a program from it: there `link/..` is
      // this folder.
      const started = process.platform === "win32" ? library : newer
      const entries = yield* SessionPool.buildLibrary(`${work}/link/../chrome`, started)
      assert.isTrue(entries.every((entry) => entry.device.browserVersion === started))
      assert.notStrictEqual(newer, library)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Where Sessions present Personas.
  it.effect.skipIf(!SessionPool.presentsPersonasOn(process.platform))(
    "starts Xrio Browser with the library its build carries, not the Engine's own, and refuses a build with none",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { newer } = yield* versions
        // A newer build than the Engine's own library is for, which that library would not fit.
        const pool = yield* poolOfXrioBrowser(yield* executableOfBuildCarrying(forVersion(newer)), newer)
        assert.isTrue(pool.xrioBrowser)
        assert.strictEqual(pool.browserVersion, newer)
        // A build whose folder holds no library.
        const bare = path.join(yield* fileSystem.makeTempDirectoryScoped(), "chrome")
        const refused = yield* Effect.flip(poolOfXrioBrowser(bare, newer))
        assert.strictEqual(refused._tag, "PersonaLibraryError")
        assert.deepStrictEqual(
          refused._tag === "PersonaLibraryError" ? refused.entry : undefined,
          path.join(path.dirname(bare), "personas")
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("warnOfGpuSandbox", () => {
  it.effect("warns on Linux when the browser presents no Persona, as any but Xrio Browser", () =>
    Effect.gen(function*() {
      const [entry, ...others] = yield* logged("linux", false)
      assert.lengthOf(others, 0)
      assert.strictEqual(entry?.level, "Warn")
      assert.deepStrictEqual(entry?.message, ["WebGL and WebGPU are off: use Xrio Browser for them"])
      assert.include(String(entry?.reason), "not Xrio Browser")
    }))

  it.effect("stays quiet with Xrio Browser, and off Linux, where Chromium ignores the switch that stops the GPU process", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* logged("linux", true), [])
      assert.deepStrictEqual(yield* logged("macos", false), [])
      assert.deepStrictEqual(yield* logged("windows", false), [])
    }))
})

describe("presentation", () => {
  it.effect("presents Windows by default where there are Windows Personas, and otherwise the machine", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* SessionPool.presentation(undefined, "linux", ["windows"]), {
        os: "windows",
        persona: true
      })
      for (const machine of ["linux", "macos", "windows"] as const) {
        assert.deepStrictEqual(yield* SessionPool.presentation(undefined, machine, []), {
          os: machine,
          persona: false
        })
      }
    }))

  it.effect("presents what is asked for: with a Persona of it, or as the machine when it is the machine's own", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* SessionPool.presentation("windows", "linux", ["windows"]), {
        os: "windows",
        persona: true
      })
      assert.deepStrictEqual(yield* SessionPool.presentation("linux", "linux", ["windows"]), {
        os: "linux",
        persona: false
      })
      assert.deepStrictEqual(yield* SessionPool.presentation("macos", "macos", []), { os: "macos", persona: false })
    }))

  it.effect("presents the machine's own operating system with a Persona when the library holds it", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* SessionPool.presentation("linux", "linux", ["windows", "linux"]), {
        os: "linux",
        persona: true
      })
    }))

  it.effect.each<readonly [string, Parameters<typeof SessionPool.presentation>, string]>([
    [
      "a Persona the library has none of",
      ["windows", "linux", ["linux"]],
      "the Persona library has no Windows devices yet"
    ],
    ...([["windows"], ["windows", "macos"], []] as const).map((
      personas
    ): readonly [string, Parameters<typeof SessionPool.presentation>, string] => [
      `macOS on Linux, with a browser presenting Personas of ${personas.join(" and ") || "none"}`,
      ["macos", "linux", personas],
      macosOnLinux
    ]),
    [
      "a Persona in a browser that applies none",
      ["windows", "linux", []],
      "the browser is not Xrio Browser, so Sessions present this Linux machine"
    ],
    [
      "another operating system on macOS",
      ["windows", "macos", []],
      "Sessions present other operating systems only on Linux for now, so here they present this macOS machine"
    ]
  ])("refuses %s rather than presenting another", ([, [asked, machine, personas], reason]) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(SessionPool.presentation(asked, machine, personas))
      assert.deepStrictEqual([error._tag, error.os, error.reason], ["OsUnavailable", asked, reason])
    }))

  it.effect("refuses before the browser starts only what no browser on this machine can present", () =>
    Effect.gen(function*() {
      yield* SessionPool.checkOs(undefined)
      yield* SessionPool.checkOs(SessionPool.machineOs)
      const other = yield* Effect.exit(SessionPool.checkOs(SessionPool.machineOs === "windows" ? "macos" : "windows"))
      // On Linux, Xrio Browser may present it.
      assert.strictEqual(other._tag, SessionPool.machineOs === "linux" ? "Success" : "Failure")
    }))

  it.effect("refuses macOS on Linux alone with what a request asks, so that elsewhere a browser's own failure stands", () =>
    Effect.gen(function*() {
      const refused = yield* Effect.flip(SessionPool.refuseMacosOnLinux("macos", "linux"))
      assert.deepStrictEqual([refused._tag, refused.os, refused.reason], ["OsUnavailable", "macos", macosOnLinux])
      const others = [
        [undefined, "linux"],
        ["windows", "linux"],
        ["linux", "linux"],
        ["windows", "macos"],
        ["linux", "macos"],
        ["macos", "windows"],
        ["linux", "windows"]
      ] as const
      for (const [asked, machine] of others) yield* SessionPool.refuseMacosOnLinux(asked, machine)
    }))

  it.effect(
    "refuses macOS on Linux before the browser starts, with why",
    () =>
      Effect.gen(function*() {
        // Linux given as the machine's system, so that the case runs on every system.
        const error = yield* Effect.flip(SessionPool.checkOs("macos", "linux"))
        assert.deepStrictEqual([error._tag, error.os, error.reason], ["OsUnavailable", "macos", macosOnLinux])
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("checkHeaded", (it) => {
  // Its fixtures are POSIX paths, which a Linux PATH lists.
  it.effect.skipIf(process.platform === "win32")(
    "refuses a headed Session on Linux without Xvfb on the browser's PATH, and nothing else",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const empty = yield* fileSystem.makeTempDirectoryScoped()
        const withXvfb = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.writeFileString(`${withXvfb}/Xvfb`, "#!/bin/sh\n")
        yield* fileSystem.chmod(`${withXvfb}/Xvfb`, 0o755)
        const refused = yield* Effect.flip(SessionPool.checkHeaded(true, { PATH: empty }, "linux"))
        assert.strictEqual(refused._tag, "HeadedUnavailable")
        assert.include(refused.reason, "Xvfb")
        yield* SessionPool.checkHeaded(true, { PATH: withXvfb }, "linux")
        // A headless Session needs none, and elsewhere a headed one opens on the user's own display.
        yield* SessionPool.checkHeaded(false, { PATH: empty }, "linux")
        for (const platform of ["darwin", "win32"] as const) {
          yield* SessionPool.checkHeaded(true, { PATH: empty }, platform)
        }
      }).pipe(Effect.scoped)
  )
})

describe("routeFor", () => {
  it.effect("goes Direct without a Proxy Source, which cannot choose a country", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* SessionPool.routeFor(undefined, "a1", undefined), { _tag: "Direct" })
      const error = yield* Effect.flip(SessionPool.routeFor(undefined, "a1", countryCode("DE")))
      assert.strictEqual(error._tag, "CountryUnavailable")
    }))

  it.effect("gives each Session its own -session- value, and the country it asks for in the proxy's case", () =>
    Effect.gen(function*() {
      const source = { url: proxy }
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "a1", undefined), {
        _tag: "ProxySource",
        url: "http://user-country-us-session-a1:secret@proxy.example:8000/"
      })
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "b2", countryCode("DE")), {
        _tag: "ProxySource",
        url: "http://user-country-de-session-b2:secret@proxy.example:8000/"
      })
      const upper = { url: "http://user-session-abc-country-US:secret@proxy.example:8000" }
      assert.deepStrictEqual(yield* SessionPool.routeFor(upper, "c3", countryCode("GB")), {
        _tag: "ProxySource",
        url: "http://user-session-c3-country-GB:secret@proxy.example:8000/"
      })
      // A SOCKS5 source's user name too, which carries the session as an HTTP source's does.
      const socks = { url: "socks5://user-country-us-session-abc:secret@proxy.example:1080" }
      assert.deepStrictEqual(yield* SessionPool.routeFor(socks, "d4", countryCode("DE")), {
        _tag: "ProxySource",
        url: "socks5://user-country-de-session-d4:secret@proxy.example:1080"
      })
    }))

  it.effect("reads the last of each flag, after the account name, and keeps everything else as written", () =>
    Effect.gen(function*() {
      const source = { url: "http://acme-session-tools-country-us_ny-session-abc-city-x:secret@proxy.example:8000" }
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "a1", countryCode("DE")), {
        _tag: "ProxySource",
        url: "http://acme-session-tools-country-de-session-a1-city-x:secret@proxy.example:8000/"
      })
    }))

  it.effect.prop(
    "changes only the values of -session- and -country-, whatever the account name holds",
    [
      Schema.Array(Schema.Literals(["acme", "session", "country", "x1"])).check(Schema.isMinLength(1)),
      Schema.String.check(Schema.isPattern(/^[a-z0-9]{0,8}$/)),
      Schema.Boolean
    ],
    ([words, value, countryFirst]) =>
      Effect.gen(function*() {
        const account = words.join("-")
        const source = { url: `http://${account}${flags(countryFirst, value, value)}-zone-z:secret@proxy.example:8000` }
        const route = yield* SessionPool.routeFor(source, "id1", countryCode("DE"))
        assert.deepStrictEqual(route, {
          _tag: "ProxySource",
          url: `http://${account}${flags(countryFirst, "de", "id1")}-zone-z:secret@proxy.example:8000/`
        })
      })
  )

  it.effect("cannot choose a country without -country-, nor give a Session an exit without -session-", () =>
    Effect.gen(function*() {
      const noCountry = { url: "http://user-session-abc:secret@proxy.example:8000" }
      assert.strictEqual((yield* SessionPool.routeFor(noCountry, "a1", undefined))._tag, "ProxySource")
      const country = yield* Effect.flip(SessionPool.routeFor(noCountry, "a1", countryCode("DE")))
      assert.strictEqual(country._tag, "CountryUnavailable")
      const noSession = yield* Effect.flip(
        SessionPool.routeFor({ url: "http://user-country-us:secret@proxy.example:8000" }, "a1", undefined)
      )
      assert.strictEqual(noSession._tag, "InvalidProxySource")
    }))
})

/**
 * The country a Session's route asks the proxy for, when its request asks
 * for none, through a Proxy Source with the user name `user`: read from the
 * route `routeFor` gives, as the pool reads it.
 */
const countryAskedOf = (user: string) =>
  Effect.map(
    SessionPool.routeFor({ url: `http://${user}:secret@proxy.example:8000` }, "a1", undefined),
    SessionPool.routeCountry
  )

describe("routeCountry", () => {
  it.effect("reads the route's -country-, in either case, the last one counting", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* countryAskedOf("user-country-de-session-abc"), "DE")
      assert.strictEqual(yield* countryAskedOf("user-session-abc-country-US"), "US")
      assert.strictEqual(yield* countryAskedOf("country-fr-country-it-session-abc"), "IT")
      // A code a request's country takes, though ISO 3166 leaves it for private use.
      assert.strictEqual(yield* countryAskedOf("user-country-xk-session-abc"), "XK")
    }))

  it.effect("reads it as the proxy receives it, once the Relay has decoded the user name", () =>
    Effect.gen(function*() {
      // The value percent-encoded, the flag's dashes, or the dash after its value.
      assert.strictEqual(yield* countryAskedOf("user-country-%64%65-session-abc"), "DE")
      assert.strictEqual(yield* countryAskedOf("user%2Dcountry%2Dde-session-abc"), "DE")
      assert.strictEqual(yield* countryAskedOf("user-country-de%2Dzone-z-session-abc"), "DE")
      // A -country- inside the -session- value, which the Session's own name replaces: the proxy is asked for none.
      assert.isUndefined(yield* countryAskedOf("user-session-abc%2Dcountry%2Dde"))
    }))

  it.effect("reads no country from a value that is no country code, from no -country-, or from a Direct route", () =>
    Effect.gen(function*() {
      for (const user of ["user-country-any-session-abc", "user-country--session-abc", "user-country-d3-session-abc"]) {
        assert.isUndefined(yield* countryAskedOf(user), user)
      }
      assert.isUndefined(yield* countryAskedOf("user-session-abc"))
      assert.isUndefined(SessionPool.routeCountry({ _tag: "Direct" }))
    }))

  it.effect.prop(
    "reads two letters after the last -country-, in either case, plain or percent-encoded, whatever the account name holds, and nothing else",
    [
      Schema.Array(Schema.Literals(["acme", "session", "country", "x1"])).check(Schema.isMinLength(1)),
      Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{0,3}$/)),
      Schema.Boolean,
      Schema.Boolean
    ],
    ([words, value, countryFirst, encoded]) =>
      Effect.gen(function*() {
        // The value as written, or each of its bytes percent-encoded, which the proxy receives decoded.
        const written = encoded ? Buffer.from(value).toString("hex").replaceAll(/../g, "%$&") : value
        const user = `${words.join("-")}${flags(countryFirst, written, "abc")}-zone-z`
        assert.strictEqual(
          yield* countryAskedOf(user),
          /^[a-zA-Z]{2}$/.test(value) ? value.toUpperCase() : undefined,
          user
        )
      })
  )
})

/** The pool's other services: a Relay, a location database that holds `places`, and the content package. */
const servicesPlacing = (places: ReadonlyArray<Entry>) =>
  Effect.map(
    temporaryFile(maxMindDb(places)),
    (path) =>
      Layer.mergeAll(
        Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] }))),
        LocationDatabase.layer(path),
        Content.layer
      )
  )

/** The pool's other services, with a location database with nothing in it. */
const services = servicesPlacing([])

/** Builds a pool with a browser that does not exist, which only a wrong Proxy Source stops before it starts. */
const makePool = (proxySource: SessionPool.ProxySource) =>
  Effect.flatMap(services, (provided) =>
    SessionPool.make({
      browser: {
        executablePath: "/nonexistent/xrio-browser",
        screen: { width: 1, height: 1 },
        environment: {}
      },
      proxySource
    }).pipe(Effect.provide(provided)))

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool.make", (it) => {
  it.effect("refuses a Proxy Source it cannot use before starting the browser", () =>
    Effect.gen(function*() {
      const reasons = []
      for (
        const url of [
          "http://user-country-us:secret@proxy.example:8000",
          "proxy.example:8000",
          "https://user-session-abc:secret@proxy.example:8443",
          // Written without its scheme, the user name reads as one.
          "user-session-abc:secret@proxy.example:8000"
        ]
      ) {
        const error = yield* Effect.flip(makePool({ url }))
        reasons.push(error._tag === "InvalidProxySource" ? error.reason : error._tag)
      }
      // Each refused for its own fault: the Relay reads the address before -session- is looked for.
      const otherScheme = "it does not start with http: or socks5:, the only kinds of proxy supported"
      assert.deepStrictEqual(reasons, [
        "its user name has no -session-, with which each Session gets an Exit IP of its own",
        otherScheme,
        otherScheme,
        otherScheme
      ])
      // A usable one gets as far as starting the browser.
      assert.strictEqual((yield* Effect.flip(makePool({ url: proxy })))._tag, "BrowserLaunchError")
    }))

  it.effect("launches its browser with WebRTC confined to proxied connections, whatever options it is given", () =>
    Effect.gen(function*() {
      // A value of the driver's wider type carries the WebRTC policy past the Engine's own. The program is one there
      // is on every system, this test's own Node, which the launch reads before it starts it.
      const browser: Browser.LaunchOptions = {
        executablePath: process.execPath,
        headless: true,
        screen: { width: 1, height: 1 },
        webRtcPolicy: "default",
        environment: {}
      }
      // Browser.launch's own start, with a spawner that keeps the arguments of each program it is asked to start,
      // and starts none: what the browser would have received, read where it is handed to the system.
      const started: Array<ReadonlyArray<string>> = []
      const keeping = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (command._tag === "StandardCommand" && command.command === process.execPath) {
            started.push(command.args.map((word) => (typeof word === "string" ? word : Redacted.value(word))))
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "spawn",
              description: "kept, not started"
            })
          )
        })
      )
      const error = yield* Effect.flip(
        Effect.flatMap(services, (provided) =>
          SessionPool.make({ browser }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, keeping),
            Effect.provide(provided)
          ))
      )
      assert.strictEqual(error._tag, "BrowserLaunchError")
      assert.strictEqual(started.length, 1)
      assert.include(started[0] ?? [], "--webrtc-ip-handling-policy=disable_non_proxied_udp")
    }).pipe(Effect.scoped))

  it.effect(
    "fails its browser's start within the start's limit where a read of the build's files never answers",
    () =>
      Effect.gen(function*() {
        const reads = yield* heldReads
        let launched = false
        // The build's identifier, read before the launch, held.
        yield* Effect.scoped(Effect.gen(function*() {
          yield* reads.releasedAtEnd
          const error = yield* Effect.flip(startingOn({
            launch: () => {
              launched = true
              return Effect.die("launched")
            },
            buildReads: { identifierOf: () => reads.held(undefined), library: SessionPool.buildLibrary }
          }))
          assert.strictEqual(error.message, buildFilesRefused)
          assert.isFalse(launched, "the browser was launched")
        }))
        yield* reads.allFinished
      }),
    { timeout: 10_000 }
  )

  // On Linux, where a started Xrio Browser's library is read.
  it.effect.runIf(process.platform === "linux")(
    "fails its browser's start, and closes it, where a read of the build's files after the launch never answers",
    () =>
      Effect.gen(function*() {
        const reads = yield* heldReads
        yield* Effect.scoped(Effect.gen(function*() {
          yield* reads.releasedAtEnd
          const browser = yield* makeStandInBrowser(undefined, { xrioBrowser: true })
          // Each read after the launch in turn: the library, then the identifier read again once it is loaded.
          for (
            const buildReads of [
              { identifierOf: () => Effect.succeed("build-1"), library: () => reads.held([]) },
              {
                identifierOf: (() => {
                  let read = 0
                  return () => (read++ === 0 ? Effect.succeed("build-1") : reads.held("build-1"))
                })(),
                library: () => Effect.succeed([])
              }
            ]
          ) {
            let closed = false
            const error = yield* Effect.flip(startingOn({
              launch: (options) =>
                Effect.tap(
                  browser.launch(options),
                  () => Effect.addFinalizer(() => Effect.sync(() => (closed = true)))
                ),
              buildReads
            }))
            assert.strictEqual(error.message, buildFilesRefused)
            assert.isTrue(closed, "the launched browser was not closed")
          }
        }))
        yield* reads.allFinished
      }),
    { timeout: 10_000 }
  )
})

/** `value`, given after a while, as a read of a slow disk answers, so that reads asked for together run together. */
const slowly = <A>(value: A) => Effect.as(Effect.sleep("100 millis"), value)

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool.fresh, both browsers at once", (it) => {
  // On Linux, where a started Xrio Browser's library is read.
  it.effect.runIf(process.platform === "linux")(
    "starts its headless and its headed browser at once, each reading the build's files, none refused",
    () =>
      Effect.gen(function*() {
        // An Xvfb the browser's PATH holds, as a headed Session on Linux needs, which the stand-in never starts.
        const fileSystem = yield* FileSystem.FileSystem
        const withXvfb = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.writeFileString(`${withXvfb}/Xvfb`, "#!/bin/sh\n")
        yield* fileSystem.chmod(`${withXvfb}/Xvfb`, 0o755)
        let launches = 0
        const asked = { identifier: 0, library: 0 }
        const { pool } = yield* poolOn(firstOf(closesPages, echoing("ip=1.1.1.1")), undefined, {
          xrioBrowser: { executablePath: "/nonexistent/xrio-browser", version: "156.0.8078.80" },
          environment: { PATH: withXvfb },
          launchOf: (browser) => (options) =>
            Effect.tap(browser.launch(options), () => Effect.sync(() => (launches += 1))),
          buildReads: {
            identifierOf: () => Effect.andThen(Effect.sync(() => (asked.identifier += 1)), slowly("build-1")),
            library: () => Effect.andThen(Effect.sync(() => (asked.library += 1)), slowly([]))
          }
        })
        yield* Effect.all([pool.fresh({ checkMaxWait }), pool.fresh({ checkMaxWait, headed: true })], {
          concurrency: 2
        })
        assert.strictEqual(launches, 2)
        // Each start's three reads, or another's of the same file that it waited on with it.
        assert.isAtLeast(asked.identifier, 2)
        assert.isAtLeast(asked.library, 1)
      }).pipe(Effect.scoped),
    { timeout: 10_000 }
  )
})

/**
 * Reads of the build's files that, as on a share that stalls, do not answer
 * until released, and cannot be interrupted, as a read in Node's threads
 * cannot be. `held` is such a read, giving `value` once released;
 * `releasedAtEnd` releases them all as its scope closes, however the case
 * ends; and `allFinished`, after that, waits up to a second for every read
 * made to finish, and fails should one not.
 */
const heldReads = Effect.map(Deferred.make<void>(), (released) => {
  const finishes: Array<Deferred.Deferred<void>> = []
  return {
    held: <A>(value: A) =>
      Effect.flatMap(Deferred.make<void>(), (finished) => {
        finishes.push(finished)
        return Effect.uninterruptible(Deferred.await(released)).pipe(
          Effect.as(value),
          Effect.tap(() => Deferred.succeed(finished, undefined))
        )
      }),
    releasedAtEnd: Effect.addFinalizer(() => Deferred.succeed(released, undefined)),
    allFinished: Effect.suspend(() => Effect.forEach(finishes, Deferred.await)).pipe(Effect.timeout("1 second"))
  }
})

/** The error of a start whose read of the build's files did not answer within `startingOn`'s limit. */
const buildFilesRefused =
  "Could not start the browser at /nonexistent/xrio-browser: its build's files could not be read within 200ms"

/** Makes a pool, whose browser starts within 200 ms, with `options`' launch and reads, and gives why it failed. */
const startingOn = (options: Pick<SessionPool.SessionPoolOptions, "launch" | "buildReads">) =>
  Effect.flatMap(services, (provided) =>
    SessionPool.make({
      browser: {
        executablePath: "/nonexistent/xrio-browser",
        screen: { width: 1, height: 1 },
        environment: {},
        startTimeout: "200 millis"
      },
      ...options
    }).pipe(
      Effect.provide(provided),
      Effect.scoped,
      Effect.flip,
      Effect.map((error) => {
        assert.strictEqual(error._tag, "BrowserLaunchError")
        return error
      }),
      Effect.flip
    ))

/** An answer that holds the answers to the first `times` commands `matches` picks, until `release` runs. */
const holding = (matches: (command: Command) => boolean, times = 1) =>
  Effect.map(Deferred.make<void>(), (released) => {
    let left = times
    const answer: Answer = (command) => {
      if (left === 0 || !matches(command)) return Effect.succeed(undefined)
      left -= 1
      return Effect.as(Deferred.await(released), undefined)
    }
    return { answer, release: Deferred.succeed(released, undefined) }
  })

/** The first answer of `answers` that gives one, or else the stand-in's own. */
const firstOf = (...answers: ReadonlyArray<Answer>): Answer => (command, browser) =>
  Effect.reduce(
    answers,
    (): object | Refusal | undefined => undefined,
    (given, answer) => given === undefined ? answer(command, browser) : Effect.succeed(given)
  )

/** The IP echo endpoint the pools of `poolOn` ask: an address, which no name lookup precedes. */
const poolEndpoint = "https://1.1.1.1/cdn-cgi/trace"

/** How a pool on a stand-in differs from the default one. */
interface PoolOptions {
  /** Its browsers' limits, each one given in place of the default's. */
  readonly browserLimits?: BrowserHealth.BrowserLimitsSettings
  /** How it launches each browser, given the stand-in: the stand-in's own launch by default. */
  readonly launchOf?: (browser: StandInBrowser) => SessionPool.SessionPoolOptions["launch"]
  /** The stand-in as Xrio Browser of `version`, its build at `executablePath`: Chrome by default. */
  readonly xrioBrowser?: { readonly executablePath: string; readonly version: string }
  /** What its location database places: nothing by default. */
  readonly places?: ReadonlyArray<Entry>
  /** How it reads the build's files beside its browser: the pool's own way by default. */
  readonly buildReads?: SessionPool.BuildReads
  /** Its browser's environment: none by default. */
  readonly environment?: Readonly<Record<string, string>>
  /** How long a Direct Session reuses the last Direct Exit IP: the pool's default by default. */
  readonly directExitIpMaxAgeMs?: number
}

/**
 * A pool on a stand-in browser that answers as `answer` does, its Sessions
 * Direct or through `proxySource`, which leads nowhere: the stand-in's pages
 * reach no network. The check's endpoint is an address, which no name lookup
 * precedes. Its browsers are never checked while a test runs, so that the
 * stand-in's health is no part of it, unless `options` says otherwise.
 */
const poolOn = (answer: Answer, proxySource?: SessionPool.ProxySource, options: PoolOptions = {}) =>
  Effect.gen(function*() {
    const { xrioBrowser } = options
    const browser = yield* makeStandInBrowser(
      answer,
      xrioBrowser === undefined ? {} : { product: `HeadlessChrome/${xrioBrowser.version}`, xrioBrowser: true }
    )
    // Built in the test's scope, so that they outlive the pool's making.
    const provided = yield* Layer.build(yield* servicesPlacing(options.places ?? []))
    const pool = yield* SessionPool.make({
      browser: {
        executablePath: xrioBrowser?.executablePath ?? "/nonexistent/stand-in",
        screen: { width: 1, height: 1 },
        environment: options.environment ?? {}
      },
      launch: options.launchOf?.(browser) ?? browser.launch,
      echoEndpoint: poolEndpoint,
      browserLimits: { checkIntervalMs: 3_600_000, ...options.browserLimits },
      ...(proxySource === undefined ? {} : { proxySource }),
      ...(options.buildReads === undefined ? {} : { buildReads: options.buildReads }),
      ...(options.directExitIpMaxAgeMs === undefined ? {} : { directExitIpMaxAgeMs: options.directExitIpMaxAgeMs })
    }).pipe(Effect.provide(provided))
    return { browser, pool }
  })

/** The commands of `method` received so far. */
const receivedOf = (browser: StandInBrowser, method: string) =>
  browser.received().filter((command) => command.method === method)

/** The requests the browser was asked to send the IP echo endpoint so far. */
const echoRequests = (browser: StandInBrowser) =>
  receivedOf(browser, "Page.navigate").filter((command) => command.params["url"] === poolEndpoint).length

/**
 * How long each Session's check may take: long enough for an exit's whole
 * check against the stand-in on a busy machine, so that only an answer held
 * makes it run out.
 */
const checkMaxWait = Duration.seconds(2)

/**
 * A Session from `pool`, once its scope has closed; a defect if that has not
 * happened within half a second of its check's time, as when the Session
 * waited for an answer still held. Its preparing is not waited for to stop
 * then, which the answer held would hold too.
 */
const freshClosed = (pool: SessionPool.SessionPool["Service"], options: SessionPool.FreshOptions = {}) =>
  Effect.gen(function*() {
    const preparing = yield* Effect.forkDetach(pool.fresh({ checkMaxWait, ...options }).pipe(Effect.scoped))
    const ended = yield* Fiber.await(preparing).pipe(
      Effect.timeoutOption(Duration.sum(checkMaxWait, Duration.millis(500)))
    )
    if (Option.isNone(ended)) return yield* Effect.die(new Error("the Session waited past its check's time"))
    return yield* ended.value
  })

/** The BrowserContexts disposed of so far. */
const disposed = (browser: StandInBrowser) =>
  new Set(receivedOf(browser, "Target.disposeBrowserContext").map((command) => command.params["browserContextId"]))

/** Waits for a BrowserContext to be disposed of that `before` does not hold. */
const anotherDisposed = (browser: StandInBrowser, before: ReadonlySet<unknown>) =>
  browser.waitFor((command) =>
    command.method === "Target.disposeBrowserContext" && !before.has(command.params["browserContextId"])
  )

/** The proxy the BrowserContext of `command`, a `Target.createBrowserContext`, was made with. */
const proxyOf = (command: Command) => command.params["proxyServer"]

/** A Proxy Source whose exits are all on a closed port, which the stand-in's pages never use. */
const nowhereSource = { url: "http://user-country-us-session-abc123:secret@127.0.0.1:9" }

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, when the browser answers its check late",
  (it) => {
    it.effect(
      "hands out a Session by its check's time though the check's BrowserContext is not made yet, and disposes of that once it is",
      () =>
        Effect.gen(function*() {
          const hold = yield* holding((command) => command.method === "Target.createBrowserContext")
          const { browser, pool } = yield* poolOn(hold.answer)
          const session = yield* freshClosed(pool)
          assert.isUndefined(session.exitIp)
          // The Session's own BrowserContext, made after the check's was given up on, and disposed of with it.
          assert.strictEqual(receivedOf(browser, "Target.createBrowserContext").length, 2)
          assert.isTrue(disposed(browser).has(session.browserContext.id))
          const before = disposed(browser)
          yield* hold.release
          yield* anotherDisposed(browser, before)
        }).pipe(Effect.scoped)
    )

    it.effect(
      "hands out a Session by its check's time though the check's page is not open yet, and closes that once it is",
      () =>
        Effect.gen(function*() {
          // The check's page, and the page the browser's languages are read in beside it.
          const hold = yield* holding((command) => command.method === "Target.createTarget", Infinity)
          const { browser, pool } = yield* poolOn(hold.answer)
          const session = yield* freshClosed(pool)
          assert.isUndefined(session.exitIp)
          assert.lengthOf(receivedOf(browser, "Target.closeTarget"), 0)
          yield* hold.release
          yield* browser.waitFor((command) => command.method === "Target.closeTarget")
        }).pipe(Effect.scoped)
    )

    it.effect(
      "hands out the Exit IP its check learned, and closes, though the browser answers the close of every page and BrowserContext late",
      () =>
        Effect.gen(function*() {
          const closing = yield* holding(
            (command) => command.method === "Target.closeTarget" || command.method === "Target.disposeBrowserContext",
            Infinity
          )
          const { browser, pool } = yield* poolOn(firstOf(closing.answer, echoing("ip=1.1.1.1")))
          const session = yield* freshClosed(pool)
          assert.deepStrictEqual(session.exitIp, { address: "1.1.1.1", country: undefined })
          // All four asked for, the check's page and BrowserContext, the page the browser's languages were read
          // in beside the check, and the Session's BrowserContext, and none answered yet.
          assert.lengthOf(receivedOf(browser, "Target.closeTarget"), 2)
          assert.strictEqual(disposed(browser).size, 2)
          yield* closing.release
        }).pipe(Effect.scoped)
    )

    it.effect(
      "hands out the Exit IP its check learned though the browser's languages are not read by the check's time, and reads them again for the next Session, which reuses that Exit IP",
      () =>
        Effect.gen(function*() {
          // The world the languages are read in, which the Exit IP check does not use, answered only once released.
          const hold = yield* holding((command) => command.method === "Page.createIsolatedWorld")
          const { browser, pool } = yield* poolOn(firstOf(hold.answer, echoing("ip=1.1.1.1")))
          const session = yield* freshClosed(pool)
          assert.deepStrictEqual(session.exitIp, { address: "1.1.1.1", country: undefined })
          // No languages read, so nothing kept of the exit.
          assert.isUndefined(yield* pool.lastExit)
          const before = receivedOf(browser, "Page.createIsolatedWorld").length
          const contexts = receivedOf(browser, "Target.createBrowserContext").length
          const next = yield* freshClosed(pool)
          // Read again in the next Session's own BrowserContext, the one BrowserContext it made.
          assert.isAbove(receivedOf(browser, "Page.createIsolatedWorld").length, before)
          assert.strictEqual(receivedOf(browser, "Target.createBrowserContext").length, contexts + 1)
          // The first Session's Exit IP, with no request to the endpoint past the first Session's.
          assert.deepStrictEqual(next.exitIp, session.exitIp)
          assert.strictEqual(echoRequests(browser), 1)
          yield* hold.release
        }).pipe(Effect.scoped)
    )

    it.effect(
      "moves on from an exit that cannot reach the echo endpoint though the next exit's check runs out of time",
      () =>
        Effect.gen(function*() {
          // The second BrowserContext is the second exit's check's.
          let contexts = 0
          const hold = yield* holding((command) => command.method === "Target.createBrowserContext" && ++contexts === 2)
          const { browser, pool } = yield* poolOn(firstOf(hold.answer, unreachable), nowhereSource)
          const session = yield* freshClosed(pool)
          // The two exits' checks', and the Session's own.
          const [first, second, ...others] = receivedOf(browser, "Target.createBrowserContext")
          assert.lengthOf(others, 1)
          assert.isDefined(first)
          assert.isDefined(second)
          assert.notStrictEqual(proxyOf(first), proxyOf(second))
          // The Session leaves from the newer exit, as when its check ends in time and learns nothing.
          assert.strictEqual(browser.madeWith(session.browserContext.id)?.["proxyServer"], proxyOf(second))
          const before = disposed(browser)
          yield* hold.release
          yield* anotherDisposed(browser, before)
        }).pipe(Effect.scoped)
    )

    it.effect(
      "keeps a working exit in another country though the next exit's check runs out of time",
      () =>
        Effect.gen(function*() {
          let contexts = 0
          const hold = yield* holding((command) => command.method === "Target.createBrowserContext" && ++contexts === 2)
          const { browser, pool } = yield* poolOn(firstOf(hold.answer, echoing("ip=1.1.1.1\nloc=DE")), nowhereSource)
          const session = yield* freshClosed(pool, { country: countryCode("US") })
          assert.deepStrictEqual(session.exitIp, { address: "1.1.1.1", country: countryCode("DE") })
          assert.strictEqual(session.exitCountry, "DE")
          const [first, second, ...others] = receivedOf(browser, "Target.createBrowserContext")
          assert.lengthOf(others, 1)
          assert.isDefined(first)
          assert.isDefined(second)
          assert.notStrictEqual(proxyOf(first), proxyOf(second))
          // The Session leaves from the exit whose check learned its Exit IP.
          assert.strictEqual(browser.madeWith(session.browserContext.id)?.["proxyServer"], proxyOf(first))
          const before = disposed(browser)
          yield* hold.release
          yield* anotherDisposed(browser, before)
        }).pipe(Effect.scoped)
    )
  }
)

/** An answer that runs `then` as the first BrowserContext is made, the first exit's check's, and answers nothing. */
const asTheFirstCheckBegins = (then: () => void): Answer => {
  let contexts = 0
  return (command) => {
    if (command.method === "Target.createBrowserContext" && ++contexts === 1) then()
    return Effect.succeed(undefined)
  }
}

/**
 * An answer whose first page cannot reach the echo endpoint, which it says
 * once `after` has passed on the live clock, and whose later pages are
 * `later`'s.
 */
const firstUnreachable = (later: Answer, after: Duration.Input = 0): Answer => {
  let navigations = 0
  return (command, browser) =>
    command.method === "Page.navigate" && ++navigations === 1
      ? Effect.andThen(Effect.sleep(after), unreachable(command, browser))
      : later(command, browser)
}

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, when the wall clock steps while it checks its exits",
  (it) => {
    it.effect("goes on to its next exit though the wall clock steps an hour forward", () =>
      Effect.gen(function*() {
        const wall = steppedBy(yield* Clock.Clock, hour)
        const { browser, pool } = yield* poolOn(
          firstOf(asTheFirstCheckBegins(wall.step), firstUnreachable(echoing("ip=1.1.1.1"))),
          nowhereSource
        )
        const session = yield* freshClosed(pool).pipe(Effect.provideService(Clock.Clock, wall.clock))
        // The second exit's check ran, and the Session leaves from that exit, whose Exit IP it learned.
        const [first, second, ...others] = receivedOf(browser, "Target.createBrowserContext")
        assert.lengthOf(others, 1)
        assert.isDefined(first)
        assert.isDefined(second)
        assert.notStrictEqual(proxyOf(first), proxyOf(second))
        assert.strictEqual(browser.madeWith(session.browserContext.id)?.["proxyServer"], proxyOf(second))
        assert.deepStrictEqual(session.exitIp, { address: "1.1.1.1", country: undefined })
      }).pipe(Effect.scoped))

    it.effect("ends its next exit's check by its time though the wall clock steps an hour back", () =>
      Effect.gen(function*() {
        const wall = steppedBy(yield* Clock.Clock, -hour)
        // The second BrowserContext is the second exit's check's, held until the test ends.
        let contexts = 0
        const hold = yield* holding((command) => command.method === "Target.createBrowserContext" && ++contexts === 2)
        // The first exit's check takes a second of the two, so that the second
        // exit's has only the one left: one given its own two seconds, or the
        // hour the step added, would hold the Session past its check's time.
        const { browser, pool } = yield* poolOn(
          firstOf(asTheFirstCheckBegins(wall.step), hold.answer, firstUnreachable(echoing("ip=1.1.1.1"), "1 second")),
          nowhereSource
        )
        // A defect if the Session waits past its check's time.
        const session = yield* freshClosed(pool).pipe(Effect.provideService(Clock.Clock, wall.clock))
        assert.isUndefined(session.exitIp)
        const before = disposed(browser)
        yield* hold.release
        yield* anotherDisposed(browser, before)
      }).pipe(Effect.scoped))

    it.effect(
      "hands out the Exit IP its check learned by the check's time though the wall clock steps an hour back while the browser's languages are read",
      () =>
        Effect.gen(function*() {
          const wall = steppedBy(yield* Clock.Clock, -hour)
          // The read of the languages in the world, answered only once
          // released. Its time left is read on the wall clock after the step,
          // so that it waits the hour too, as would a wait for it timed so.
          const hold = yield* holding((command) =>
            command.method === "Runtime.callFunctionOn" && command.params["awaitPromise"] === true
          )
          // The check's page read only once the world has been asked for, so
          // that the step falls while the check runs, not after it answered.
          const worldAskedFor = yield* Deferred.make<void>()
          // The world the languages are read in, the wall clock stepped an
          // hour back as it is asked for.
          const world: Answer = (command) => {
            switch (command.method) {
              case "Page.createIsolatedWorld":
                wall.step()
                return Effect.as(Deferred.succeed(worldAskedFor, undefined), { executionContextId: 1 })
              case "Runtime.evaluate":
                return Effect.succeed(
                  command.params["contextId"] === 1 ? { result: { type: "object", objectId: "G1" } } : undefined
                )
              // Its console's routing, and its runner, made as it is created.
              case "Runtime.callFunctionOn":
                return Effect.succeed({ result: { type: "function", objectId: "W1" } })
              case "DOM.getOuterHTML":
                return Effect.as(Deferred.await(worldAskedFor), undefined)
              default:
                return Effect.succeed(undefined)
            }
          }
          const { pool } = yield* poolOn(firstOf(hold.answer, world, echoing("ip=1.1.1.1")))
          // A defect if the Session waits past its check's time.
          const session = yield* freshClosed(pool).pipe(Effect.provideService(Clock.Clock, wall.clock))
          assert.deepStrictEqual(session.exitIp, { address: "1.1.1.1", country: undefined })
          yield* hold.release
        }).pipe(Effect.scoped)
    )
  }
)

/**
 * Answers the read of the browser's own languages in an isolated world, as a
 * browser whose languages are US English: its world, its global object, its
 * runner, and the value the expression gives, as the world writes it.
 */
const ownLanguages: Answer = (command) => {
  switch (command.method) {
    case "Page.createIsolatedWorld":
      return Effect.succeed({ executionContextId: 1 })
    case "Runtime.evaluate":
      return Effect.succeed(
        command.params["contextId"] === 1 ? { result: { type: "object", objectId: "G1" } } : undefined
      )
    case "Runtime.callFunctionOn":
      return Effect.succeed(
        command.params["awaitPromise"] === true
          ? { result: { type: "string", value: JSON.stringify(["en-US"]) } }
          : { result: { type: "function", objectId: "W1" } }
      )
    default:
      return Effect.succeed(undefined)
  }
}

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, of Direct Sessions one after another",
  (it) => {
    it.effect(
      "reuses the Exit IP an earlier Direct check learned, and what follows from it, with no check of its own",
      () =>
        Effect.gen(function*() {
          const { browser, pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), undefined, {
            places: [["1.1.1.0/24", berlin]]
          })
          const first = yield* freshClosed(pool)
          assert.deepStrictEqual(first.exitIp, { address: "1.1.1.1", country: undefined })
          assert.deepStrictEqual(yield* pool.lastExit.pipe(Effect.map((exit) => exit?.languages)), ["en-US"])
          assert.deepStrictEqual(yield* pool.lastExit.pipe(Effect.map((exit) => exit?.route)), { _tag: "Direct" })
          const contexts = receivedOf(browser, "Target.createBrowserContext").length
          const second = yield* freshClosed(pool)
          assert.deepStrictEqual(second.exitIp, first.exitIp)
          assert.strictEqual(second.exitCountry, "DE")
          assert.strictEqual(second.location.timezone, "Europe/Berlin")
          // Its own BrowserContext alone, and no request to the endpoint past the first Session's.
          assert.strictEqual(receivedOf(browser, "Target.createBrowserContext").length, contexts + 1)
          assert.strictEqual(echoRequests(browser), 1)
        }).pipe(Effect.scoped)
    )

    it.effect("checks every Direct Session with 0", () =>
      Effect.gen(function*() {
        const { browser, pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), undefined, {
          directExitIpMaxAgeMs: 0
        })
        yield* freshClosed(pool)
        const second = yield* freshClosed(pool)
        assert.deepStrictEqual(second.exitIp, { address: "1.1.1.1", country: undefined })
        assert.strictEqual(echoRequests(browser), 2)
      }).pipe(Effect.scoped))

    it.effect("checks again once the Exit IP learned is as old as the time it is reused for", () =>
      Effect.gen(function*() {
        const { browser, pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), undefined, {
          directExitIpMaxAgeMs: 100
        })
        yield* freshClosed(pool)
        yield* Effect.sleep("150 millis")
        yield* freshClosed(pool)
        assert.strictEqual(echoRequests(browser), 2)
      }).pipe(Effect.scoped))

    it.effect("never reuses a check that learned no Exit IP, and reuses the next that learns one", () =>
      Effect.gen(function*() {
        let echoed = "no address here"
        const { browser, pool } = yield* poolOn(
          firstOf(ownLanguages, (command, standIn) => echoing(echoed)(command, standIn))
        )
        assert.isUndefined((yield* freshClosed(pool)).exitIp)
        echoed = "ip=1.1.1.1"
        assert.deepStrictEqual((yield* freshClosed(pool)).exitIp, { address: "1.1.1.1", country: undefined })
        assert.deepStrictEqual((yield* freshClosed(pool)).exitIp, { address: "1.1.1.1", country: undefined })
        assert.strictEqual(echoRequests(browser), 2)
      }).pipe(Effect.scoped))

    it.effect("checks again once the wall clock says the Exit IP learned is as old, as after the machine slept", () =>
      Effect.gen(function*() {
        // The monotonic clock stands still while the machine sleeps; the wall clock goes on, here by an hour.
        const wall = steppedBy(yield* Clock.Clock, hour)
        const { browser, pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")))
        yield* freshClosed(pool).pipe(Effect.provideService(Clock.Clock, wall.clock))
        wall.step()
        yield* freshClosed(pool).pipe(Effect.provideService(Clock.Clock, wall.clock))
        assert.strictEqual(echoRequests(browser), 2)
      }).pipe(Effect.scoped))

    it.effect("says until when the exit a reused Exit IP shows is the exit's own, and nothing of it for a Session that checked", () =>
      Effect.gen(function*() {
        const { pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), undefined, {
          directExitIpMaxAgeMs: 60_000
        })
        yield* freshClosed(pool)
        const checked = yield* pool.lastExit
        assert.isDefined(checked)
        assert.notProperty(checked, "until")
        yield* freshClosed(pool)
        const reused = yield* pool.lastExit
        // A minute from the first Session's check, which came before that Session was made, and still ahead, on each clock.
        const until = reused?.until
        assert.isAtMost(until?.now ?? Infinity, (checked?.at ?? 0) + 60_000)
        assert.isAbove(until?.now ?? 0, reused?.at ?? Infinity)
        assert.isAtMost(until?.wallNow ?? Infinity, (checked?.wallAt ?? 0) + 60_000)
        assert.isAbove(until?.wallNow ?? 0, reused?.wallAt ?? Infinity)
      }).pipe(Effect.scoped))

    it.effect("counts the Exit IP's age from the check's answer, not from the end of the wait for the browser's languages", () =>
      Effect.gen(function*() {
        // The languages read, held past the reuse's 300 ms until the first Session's check's time runs out.
        const hold = yield* holding((command) =>
          command.method === "Runtime.callFunctionOn" && command.params["awaitPromise"] === true
        )
        const { browser, pool } = yield* poolOn(firstOf(hold.answer, ownLanguages, echoing("ip=1.1.1.1")), undefined, {
          directExitIpMaxAgeMs: 300
        })
        const first = yield* freshClosed(pool)
        assert.deepStrictEqual(first.exitIp, { address: "1.1.1.1", country: undefined })
        yield* freshClosed(pool)
        assert.strictEqual(echoRequests(browser), 2)
        yield* hold.release
      }).pipe(Effect.scoped))

    it.effect("reuses the Exit IP for a Direct Session made while the Session whose check learned it still reads the browser's languages", () =>
      Effect.gen(function*() {
        // The first Session's languages read, held until its check's time runs out.
        const hold = yield* holding((command) => command.method === "Page.createIsolatedWorld")
        const { browser, pool } = yield* poolOn(firstOf(hold.answer, ownLanguages, echoing("ip=1.1.1.1")))
        const first = yield* Effect.forkScoped(freshClosed(pool))
        // Its check answered, which the stand-in does at once, while its languages are still read.
        yield* until(() => echoRequests(browser) === 1)
        yield* Effect.sleep("500 millis")
        const second = yield* freshClosed(pool)
        assert.deepStrictEqual(second.exitIp, { address: "1.1.1.1", country: undefined })
        assert.strictEqual(echoRequests(browser), 1)
        assert.deepStrictEqual((yield* Fiber.join(first)).exitIp, second.exitIp)
        yield* hold.release
      }).pipe(Effect.scoped))

    it.effect("hands out a Session that reuses an Exit IP by its check's time though the page its languages are read in is not open yet", () =>
      Effect.gen(function*() {
        // The first Session's languages read, held, so that the next reads them; then every page's opening.
        const read = yield* holding((command) => command.method === "Page.createIsolatedWorld")
        let opensHeld = false
        const opening = yield* holding((command) => opensHeld && command.method === "Target.createTarget", Infinity)
        const { browser, pool } = yield* poolOn(
          firstOf(read.answer, opening.answer, ownLanguages, echoing("ip=1.1.1.1"))
        )
        const first = yield* freshClosed(pool)
        opensHeld = true
        const second = yield* freshClosed(pool)
        assert.deepStrictEqual(second.exitIp, first.exitIp)
        assert.strictEqual(echoRequests(browser), 1)
        yield* read.release
        yield* opening.release
      }).pipe(Effect.scoped))

    it.effect("keeps the browser's languages one Session read though another that read them beside it ends with none", () =>
      Effect.gen(function*() {
        // The first Session's read, and the second's, each held until its check's time runs out.
        const hold = yield* holding((command) => command.method === "Page.createIsolatedWorld", 2)
        const { browser, pool } = yield* poolOn(firstOf(hold.answer, ownLanguages, echoing("ip=1.1.1.1")))
        const worlds = () => receivedOf(browser, "Page.createIsolatedWorld").length
        yield* freshClosed(pool)
        const unread = yield* Effect.forkScoped(freshClosed(pool))
        yield* until(() => worlds() === 2)
        // The third reads them while the second still waits.
        yield* freshClosed(pool)
        assert.deepStrictEqual(yield* pool.lastExit.pipe(Effect.map((exit) => exit?.languages)), ["en-US"])
        yield* Fiber.join(unread)
        const before = worlds()
        yield* freshClosed(pool)
        assert.strictEqual(worlds(), before)
        assert.deepStrictEqual(yield* pool.lastExit.pipe(Effect.map((exit) => exit?.languages)), ["en-US"])
        yield* hold.release
      }).pipe(Effect.scoped))

    it.effect("keeps what a Session through a Proxy Source showed of its exit with its Route, its own sticky session, and nothing of one asked for a country", () =>
      Effect.gen(function*() {
        const { pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), nowhereSource)
        const session = yield* freshClosed(pool)
        const shown = yield* pool.lastExit
        // The browser's own languages, as a Session that presents the machine shows them through a proxy too.
        assert.deepStrictEqual(shown?.languages, ["en-US"])
        assert.deepStrictEqual(shown?.route, {
          _tag: "ProxySource",
          url: `http://user-country-us-session-${session.id}:secret@127.0.0.1:9/`
        })
        // A Session asked for a country leaves where a request that names none would not.
        yield* freshClosed(pool, { country: countryCode("DE") })
        assert.strictEqual(yield* pool.lastExit, shown)
      }).pipe(Effect.scoped))

    it.effect("checks every Session through a Proxy Source, each on its own exit", () =>
      Effect.gen(function*() {
        const { browser, pool } = yield* poolOn(firstOf(ownLanguages, echoing("ip=1.1.1.1")), nowhereSource)
        yield* freshClosed(pool)
        const second = yield* freshClosed(pool)
        assert.deepStrictEqual(second.exitIp, { address: "1.1.1.1", country: undefined })
        assert.strictEqual(echoRequests(browser), 2)
      }).pipe(Effect.scoped))
  }
)

/**
 * The browser holding a new page of `browserContextId`, a pop-up of `openerId`
 * if given, for the browser's own auto-attach, as it does for every new page
 * once the driver follows targets; its channel is `S-<targetId>`, as the
 * stand-in names a page's.
 */
const pageOpened = (browser: StandInBrowser, browserContextId: string, targetId: string, openerId?: string) =>
  browser.emit(undefined, "Target.attachedToTarget", {
    sessionId: `S-${targetId}`,
    targetInfo: {
      targetId,
      type: "page",
      title: "",
      url: "",
      attached: true,
      canAccessOpener: openerId !== undefined,
      browserContextId,
      ...(openerId === undefined ? {} : { openerId })
    },
    waitingForDebugger: true
  })

/**
 * Answers a page's close as the browser does, reporting its channel detached,
 * so that a Session's close, which waits for its pages to go, ends at once.
 */
const closesPages: Answer = (command, browser) => {
  const targetId = command.params["targetId"]
  return command.method === "Target.closeTarget" && typeof targetId === "string"
    ? Effect.as(browser.emit(undefined, "Target.detachedFromTarget", { sessionId: `S-${targetId}` }), { success: true })
    : Effect.succeed(undefined)
}

/** A page's alert, as the browser reports one opening. */
const dialog = (frameId: string) => ({
  url: "",
  frameId,
  message: "",
  type: "alert",
  hasBrowserHandler: false,
  defaultPrompt: ""
})

/** Whether `command` answers a dialog of the page of `targetId`. */
const handled = (targetId: string) => (command: Command) =>
  command.method === "Page.handleJavaScriptDialog" && command.cdpSessionId === `S-${targetId}`

/** Whether `command` lets the page of `targetId` run. */
const resumes = (targetId: string) => (command: Command) =>
  command.method === "Runtime.runIfWaitingForDebugger" && command.cdpSessionId === `S-${targetId}`

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool.fresh, for a client outside the Engine", (it) => {
  it.effect("follows the Session's targets with another module's follower, which sets each up before it runs", () =>
    Effect.gen(function*() {
      const { browser, pool } = yield* poolOn(firstOf(closesPages, echoing("ip=1.1.1.1")))
      const session = yield* pool.fresh({ checkMaxWait })
      const setUp = yield* Deferred.make<string>()
      const release = yield* Deferred.make<void>()
      yield* session.follow({
        setUp: (target) => Effect.andThen(Deferred.succeed(setUp, target.targetId), Deferred.await(release))
      })
      yield* pageOpened(browser, session.browserContext.id, "P9")
      assert.strictEqual(yield* Deferred.await(setUp), "P9")
      // Held until the follower's set-up ends.
      assert.isFalse(browser.received().some(resumes("P9")))
      yield* Deferred.succeed(release, undefined)
      yield* browser.waitFor(resumes("P9"))
    }).pipe(Effect.scoped))

  it.effect("leaves its pop-ups' dialogs to another client when asked, and answers them otherwise", () =>
    Effect.gen(function*() {
      const { browser, pool } = yield* poolOn(firstOf(closesPages, echoing("ip=1.1.1.1")))
      const answered = yield* pool.fresh({ checkMaxWait })
      const left = yield* pool.fresh({ checkMaxWait, leavesDialogs: true })
      yield* pageOpened(browser, answered.browserContext.id, "A2", "A1")
      yield* pageOpened(browser, left.browserContext.id, "L2", "L1")
      yield* browser.waitFor(resumes("A2"))
      yield* browser.waitFor(resumes("L2"))
      // The Session that answers its pop-ups' dialogs enables the Page domain of each before it runs, to hear them.
      const pageEnabled = (targetId: string) =>
        browser.received().some((command) =>
          command.method === "Page.enable" && command.cdpSessionId === `S-${targetId}`
        )
      assert.isTrue(pageEnabled("A2"))
      assert.isFalse(pageEnabled("L2"))
      // A dialog of each, the one left to a client first: the Session answers its own in the order they opened.
      yield* browser.emit("S-L2", "Page.javascriptDialogOpening", dialog("L2"))
      yield* browser.emit("S-A2", "Page.javascriptDialogOpening", dialog("A2"))
      yield* browser.waitFor(handled("A2"))
      assert.isFalse(browser.received().some(handled("L2")))
    }).pipe(Effect.scoped))
})

/** What a fiber runs with of what a Fetch sets: the request id on its log lines, and whether it is traced. */
interface RunsWith {
  readonly requestId: unknown
  readonly traced: boolean
}

/** What the fiber running runs with. */
const runsWith = Effect.map(
  Effect.all([References.CurrentLogAnnotations, References.TracerEnabled]),
  ([annotations, traced]): RunsWith => ({ requestId: annotations["requestId"], traced })
)

/** What the pool's own fibers run with in these tests: no request id, and traced, as the pool was made. */
const poolsOwn: RunsWith = { requestId: undefined, traced: true }

/**
 * `effect` as a Fetch told that its URL is the caller's text runs it: with
 * its request id on its lines, and untraced.
 */
const asAToldFetch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.annotateLogs({ requestId: "the-fetch" }), Effect.withTracerEnabled(false))

/**
 * The stand-in's launch, which also records what the fiber that closes each
 * browser's scope runs with, in `closedIn`, by a finalizer that runs in that
 * fiber's context, and each browser's connection, in `connections`.
 */
const recording = (closedIn: Array<RunsWith>, connections: Array<Connection.Connection>) =>
(
  browser: StandInBrowser
): NonNullable<SessionPool.SessionPoolOptions["launch"]> =>
(options) =>
  Effect.gen(function*() {
    yield* Scope.addFinalizer(
      yield* Scope.Scope,
      Effect.flatMap(runsWith, (now) =>
        Effect.sync(() => {
          closedIn.push(now)
        }))
    )
    const launched = yield* browser.launch(options)
    connections.push(launched.connection)
    return launched
  })

/**
 * The executable path of a build of Xrio Browser, as `executableOfBuildCarrying`
 * makes it, whose library holds no device of this machine's operating system:
 * a Session of it that asks for this machine's presents the machine, on Linux
 * too, where Xrio Browser presents Personas.
 */
const executableOfBuildWithoutMachineDevices = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const executablePath = yield* executableOfBuildCarrying()
  const library = path.join(path.dirname(executablePath), "personas")
  for (const [name, entry] of yield* PersonaLibrary.read(library)) {
    if (entry.device.operatingSystem.name === SessionPool.machineOs) yield* fileSystem.remove(path.join(library, name))
  }
  return executablePath
})

/** A location database's record of Berlin, where it places an Exit IP's timezone. */
const berlin = {
  city: { names: { en: "Berlin" } },
  country: { iso_code: "DE" },
  location: { latitude: 52.5244, longitude: 13.4105 }
}

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, in Xrio Browser, of a Session that presents the machine",
  (it) => {
    it.effect(
      "makes it and its check by the Session's own command, with no Persona and no languages, its timezone and whether its proxy carries UDP in the command",
      () =>
        Effect.gen(function*() {
          const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
          const { browser, pool } = yield* poolOn(firstOf(closesPages, echoing("ip=1.1.1.1")), undefined, {
            xrioBrowser: { executablePath: yield* executableOfBuildWithoutMachineDevices, version },
            places: [["1.1.1.0/24", berlin]]
          })
          const session = yield* pool.fresh({ checkMaxWait, os: SessionPool.machineOs })
          assert.isTrue(pool.xrioBrowser)
          assert.strictEqual(session.os, SessionPool.machineOs)
          assert.isUndefined(session.personaId)
          // Direct, whose route carries UDP, on the Relay's port.
          const made = browser.madeWith(session.browserContext.id)
          const proxyServer = made?.["proxyServer"]
          assert.match(String(proxyServer), /^http:\/\/127\.0\.0\.1:\d+$/)
          assert.strictEqual(browser.madeBy(session.browserContext.id), "Xrio.createSessionContext")
          assert.deepStrictEqual(made, {
            proxyServer,
            proxyBypassList: "<-loopback>",
            timezone: "Europe/Berlin",
            proxyCarriesUdp: true
          })
          // Its check's, made just before it on the same route, with nothing in it to present.
          const contexts = browser.browserContexts()
          const check = contexts[contexts.indexOf(session.browserContext.id) - 1] ?? ""
          assert.strictEqual(browser.madeBy(check), "Xrio.createSessionContext")
          assert.deepStrictEqual(browser.madeWith(check), { proxyServer, proxyBypassList: "<-loopback>" })
          // The browser sets its timezone, which DevTools then does not give.
          assert.deepStrictEqual(receivedOf(browser, "Emulation.setTimezoneOverride"), [])
        }).pipe(Effect.scoped)
    )

    it.effect(
      "makes each Session as the browser that hosts it can, when a later launch starts another browser than the first",
      () =>
        Effect.gen(function*() {
          const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
          const answer = firstOf(closesPages, echoing("ip=1.1.1.1"))
          const chrome = yield* makeStandInBrowser(answer)
          // Xrio Browser first, then Chrome, then Xrio Browser again: each
          // browser serves one Session, and is then replaced by the next.
          let launches = 0
          const { browser: xrio, pool } = yield* poolOn(answer, undefined, {
            xrioBrowser: { executablePath: yield* executableOfBuildWithoutMachineDevices, version },
            browserLimits: { sessionsPerBrowser: 1 },
            launchOf: (first) => (options) => (++launches % 2 === 1 ? first : chrome).launch(options)
          })
          const options = { os: SessionPool.machineOs }
          const first = yield* freshClosed(pool, options)
          const second = yield* freshClosed(pool, options)
          const third = yield* freshClosed(pool, options)
          assert.strictEqual(launches, 3)
          assert.strictEqual(xrio.madeBy(first.browserContext.id), "Xrio.createSessionContext")
          assert.strictEqual(chrome.madeBy(second.browserContext.id), "Target.createBrowserContext")
          assert.strictEqual(xrio.madeBy(third.browserContext.id), "Xrio.createSessionContext")
        }).pipe(Effect.scoped)
    )

    it.effect(
      "tells each Session whether its own browser sends a navigation through a page, when a later launch's cannot",
      () =>
        Effect.gen(function*() {
          const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
          const answer = firstOf(closesPages, echoing("ip=1.1.1.1"))
          // An Xrio Browser before Xrio.navigateThrough, as an earlier build at the same path would be.
          const earlier = yield* makeStandInBrowser(answer, {
            product: `HeadlessChrome/${version}`,
            xrioBrowser: true,
            lacks: ["Xrio.navigateThrough"]
          })
          let launches = 0
          const { pool } = yield* poolOn(answer, undefined, {
            xrioBrowser: { executablePath: yield* executableOfBuildWithoutMachineDevices, version },
            browserLimits: { sessionsPerBrowser: 1 },
            launchOf: (first) => (options) => (++launches % 2 === 1 ? first : earlier).launch(options)
          })
          const options = { os: SessionPool.machineOs }
          const sessions = [
            yield* freshClosed(pool, options),
            yield* freshClosed(pool, options),
            yield* freshClosed(pool, options)
          ]
          assert.deepStrictEqual([launches, ...sessions.map((session) => session.navigatesThrough)], [
            3,
            true,
            false,
            true
          ])
        }).pipe(Effect.scoped)
    )
  }
)

/** A log line's message, the request id and the reason it was annotated with, and its cause, rendered. */
interface Line {
  readonly message: string
  readonly requestId: unknown
  readonly reason: unknown
  readonly cause: string
}

/** `effect` with every line logged, its own fibers' and those they fork, kept in `lines`. */
const keepingLines = (lines: Array<Line>) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Logger.layer([
    Logger.make((options) => {
      const annotations = options.fiber.getRef(References.CurrentLogAnnotations)
      lines.push({
        message: String(options.message),
        requestId: annotations["requestId"],
        reason: annotations["reason"],
        cause: Cause.pretty(options.cause)
      })
    })
  ])))

/** Waits, on the live clock, until `done` holds. */
const until = (done: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() => done() ? Effect.void : Effect.andThen(Effect.sleep(Duration.millis(10)), until(done)))

/** The lines of `lines` whose message is `message`. */
const linesOf = (lines: ReadonlyArray<Line>, message: string) => lines.filter((line) => line.message === message)

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool, its browsers' fibers, whichever Fetch's Session started them",
  (it) => {
    it.effect("closes a browser in the pool's context, not that of the Fetch whose Session ended last on it", () =>
      Effect.gen(function*() {
        const closedIn: Array<RunsWith> = []
        const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
          browserLimits: { sessionsPerBrowser: 1 },
          launchOf: recording(closedIn, [])
        })
        // Its one Session retires the browser the pool started, and its end closes it.
        yield* asAToldFetch(freshClosed(pool))
        yield* until(() => closedIn.length === 1)
        assert.deepStrictEqual(closedIn, [poolsOwn])
      }).pipe(Effect.scoped))

    it.effect("stops, in the pool's context, a browser launched for a Session that gave up as it ended", () =>
      Effect.gen(function*() {
        const closedIn: Array<RunsWith> = []
        let launches = 0
        let givingUp: Fiber.Fiber<unknown, unknown> | undefined
        // The second browser's connection gives up its Session as the launch's last step begins, the pool's
        // listening to every target's events, which the launch then ends without waiting on: so it ends with the
        // browser, which no Session takes, before the fiber the Session left to stop it runs.
        const launchOf = (browser: StandInBrowser): SessionPool.SessionPoolOptions["launch"] => (options) =>
          Effect.map(recording(closedIn, [])(browser)(options), (launched) => {
            if (++launches !== 2) return launched
            const { connection } = launched
            const listenEverywhere = <const E extends Connection.EventName>(events: ReadonlyArray<E>) =>
              Effect.andThen(Effect.sync(() => givingUp?.interruptUnsafe()), connection.listenEverywhere(events))
            return { ...launched, connection: { ...connection, listenEverywhere } }
          })
        const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
          browserLimits: { sessionsPerBrowser: 1 },
          launchOf
        })
        yield* freshClosed(pool)
        yield* until(() => closedIn.length === 1)
        givingUp = yield* Effect.forkDetach(asAToldFetch(pool.fresh({ checkMaxWait }).pipe(Effect.scoped)))
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(givingUp)))
        yield* until(() => closedIn.length === 2)
        assert.deepStrictEqual(closedIn, [poolsOwn, poolsOwn])
      }).pipe(Effect.scoped))

    it.effect("checks a browser in the pool's context, not that of the Fetch whose Session launched it", () => {
      const lines: Array<Line> = []
      return Effect.gen(function*() {
        let unanswered = false
        const answer: Answer = (command, browser) =>
          unanswered && command.method === "Browser.getVersion" ? Effect.never : echoing("ip=1.1.1.1")(command, browser)
        const { pool } = yield* poolOn(answer, undefined, {
          browserLimits: { sessionsPerBrowser: 1, checkIntervalMs: 50, answerTimeoutMs: 50 }
        })
        // The browser the pool started is retired and closed; the next Session, a Fetch's, launches another.
        yield* freshClosed(pool)
        yield* asAToldFetch(pool.fresh({ checkMaxWait }))
        unanswered = true
        const stopped = "The browser stopped answering; replacing it and discarding its Sessions"
        yield* until(() => linesOf(lines, stopped).length > 0)
        assert.deepStrictEqual(linesOf(lines, stopped).map((line) => line.requestId), [undefined])
      }).pipe(Effect.scoped, keepingLines(lines))
    })

    it.effect("hears a browser's connection close in the pool's context, not that of the Fetch whose Session launched it", () => {
      const lines: Array<Line> = []
      return Effect.gen(function*() {
        const connections: Array<Connection.Connection> = []
        const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
          browserLimits: { sessionsPerBrowser: 1 },
          launchOf: recording([], connections)
        })
        yield* freshClosed(pool)
        yield* asAToldFetch(pool.fresh({ checkMaxWait }))
        // The stand-in gives every launch the same connection: the browser the pool started has closed already.
        assert.lengthOf(connections, 2)
        yield* connections[1]!.abandon("The test closed the connection")
        const closed = "The browser connection closed; discarding its Sessions"
        yield* until(() => linesOf(lines, closed).length > 0)
        assert.deepStrictEqual(linesOf(lines, closed).map((line) => line.requestId), [undefined])
      }).pipe(Effect.scoped, keepingLines(lines))
    })
  }
)

/** As a Fetch told that its URL is the caller's text names what it reaches. */
const namedAsCallerText = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, UrlNaming.Current, UrlNaming.callerText("https://search.example"))

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, for a Fetch whose texts hold none but the Engine's own",
  (it) => {
    it.effect("leaves the address the IP echo endpoint gave out of its warning, which other Fetches keep", () => {
      const lines: Array<Line> = []
      return Effect.gen(function*() {
        // An address that is not public, which the endpoint chose.
        const { pool } = yield* poolOn(echoing("ip=192.0.2.17"))
        yield* namedAsCallerText(freshClosed(pool))
        yield* freshClosed(pool)
        const unlearned = "The Session's Exit IP could not be learned, so it keeps the browser's own timezone"
        assert.deepStrictEqual(linesOf(lines, unlearned).map((line) => line.reason), [
          "the endpoint saw an address that is not public",
          "the endpoint saw 192.0.2.17, which is not a public address"
        ])
      }).pipe(Effect.scoped, keepingLines(lines))
    })

    it.effect("leaves what the browser said out of the line of a target it could not set up, which other Fetches keep", () => {
      const lines: Array<Line> = []
      return Effect.gen(function*() {
        const browserSaid = "a text the page could have chosen"
        // The browser refuses to follow what a page starts, which every page's set-up asks.
        const refusing: Answer = (command) =>
          Effect.succeed(
            command.method === "Target.setAutoAttach" && command.cdpSessionId !== undefined
              ? new Refusal(browserSaid)
              : undefined
          )
        const { browser, pool } = yield* poolOn(firstOf(refusing, closesPages, echoing("ip=1.1.1.1")))
        const told = yield* namedAsCallerText(pool.fresh({ checkMaxWait }))
        yield* pageOpened(browser, told.browserContext.id, "P1")
        yield* Effect.flip(told.failed)
        const other = yield* pool.fresh({ checkMaxWait })
        yield* pageOpened(browser, other.browserContext.id, "P2")
        yield* Effect.flip(other.failed)
        const notSetUp = linesOf(lines, "Setting up the page failed, so the page is closed rather than run")
        assert.lengthOf(notSetUp, 2)
        assert.notInclude(notSetUp[0]?.cause, browserSaid)
        assert.include(notSetUp[1]?.cause, browserSaid)
      }).pipe(Effect.scoped, keepingLines(lines))
    })
  }
)

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, for an operating system no browser here presents",
  (it) => {
    // A pool takes the machine's own system: on macOS a Session for macOS presents the machine itself, and on Windows
    // the macOS and Windows case below holds what the pool does.
    it.effect.skipIf(process.platform !== "linux")(
      "refuses macOS on Linux, with why, before it launches a browser",
      () =>
        Effect.gen(function*() {
          let launches = 0
          const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
            browserLimits: { sessionsPerBrowser: 1 },
            launchOf: (browser) => (options) =>
              Effect.andThen(
                Effect.sync(() => {
                  launches += 1
                }),
                browser.launch(options)
              )
          })
          // Its one Session retires the browser the pool started, so that the next Session would launch another.
          yield* freshClosed(pool)
          const error = yield* Effect.flip(pool.fresh({ os: "macos", checkMaxWait }).pipe(Effect.scoped))
          assert.deepStrictEqual([error._tag, error._tag === "OsUnavailable" ? error.reason : "", launches], [
            "OsUnavailable",
            macosOnLinux,
            1
          ])
        }).pipe(Effect.scoped)
    )
  }
)

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, where the library of a browser it launches is refused",
  (it) => {
    // On Linux, where a started Xrio Browser's library is read.
    it.effect.runIf(SessionPool.presentsPersonasOn(process.platform))(
      "fails with the entry refused and why, which the library's error gives in place of a message, its secrets cut",
      () =>
        Effect.gen(function*() {
          // A library folder beside a browser whose path holds a secret, as the library's errors name it: as the
          // entry where the folder is refused, and in the reason where an entry's file cannot be read.
          const folder = "/builds/xrio?token=1/personas"
          // And a library whose entries hold a key this release does not know, named as a credential, which the
          // decoder quotes as it refuses them.
          const leaking = yield* executableOfBuildCarrying((entry) => ({ ...entry, sk_live_abc123: true }))
          const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
          const refusals = [
            Effect.fail(new PersonaLibrary.PersonaLibraryError({ entry: folder, reason: "it holds no entries" })),
            Effect.fail(
              new PersonaLibrary.PersonaLibraryError({ entry: "a.json", reason: `${folder}/a.json cannot be read` })
            ),
            SessionPool.buildLibrary(leaking, version)
          ]
          let reads = 0
          const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
            xrioBrowser: { executablePath: "/nonexistent/xrio-browser", version: "156.0.8078.80" },
            browserLimits: { sessionsPerBrowser: 1 },
            buildReads: {
              identifierOf: () => Effect.succeed(undefined),
              // The pool's first browser's library is read; each next browser's is refused, in turn.
              library: () => Effect.suspend(() => refusals[reads++ - 1] ?? Effect.succeed([]))
            }
          })
          // Its one Session retires the browser the pool started, so that the next Session launches another.
          yield* freshClosed(pool)
          const reasons: Array<string> = []
          for (const _ of refusals) {
            const error = yield* Effect.flip(pool.fresh({ checkMaxWait }).pipe(Effect.scoped))
            reasons.push(error._tag === "CdpConnectionClosed" ? error.reason : error._tag)
          }
          const [noEntries, unreadable, undecodable = ""] = reasons
          assert.deepStrictEqual([noEntries, unreadable], [
            "Could not start a browser for the Session: the Persona library's "
            + `/builds/xrio ${urlSecretsLeftOut} does not fit this browser: it holds no entries`,
            "Could not start a browser for the Session: the Persona library's a.json does not fit this browser: "
            + `/builds/xrio ${urlSecretsLeftOut}`
          ])
          // The entry and the Engine's own reason, without what the decoder said of the file.
          assert.match(
            undecodable,
            /^Could not start a browser for the Session: the Persona library's [^ ]+\.json does not fit this browser: this release cannot read it$/
          )
        }).pipe(Effect.scoped)
    )
  }
)

layer(NodeServices.layer, { excludeTestServices: true })(
  "SessionPool.fresh, on macOS or Windows, for another system whose headed browser cannot start",
  (it) => {
    // On Linux, the case is macOS's, which is refused before any launch.
    it.effect.skipIf(process.platform === "linux")(
      "fails with the browser's start, as a launch that fails does",
      () =>
        Effect.gen(function*() {
          const failing = new Browser.BrowserLaunchError({
            message: "the headed browser did not start",
            stderr: "",
            cause: undefined
          })
          const { pool } = yield* poolOn(echoing("ip=1.1.1.1"), undefined, {
            launchOf: (browser) => (options) => options.headless ? browser.launch(options) : Effect.fail(failing)
          })
          const other = process.platform === "darwin" ? "windows" : "macos"
          const error = yield* Effect.flip(pool.fresh({ os: other, headed: true, checkMaxWait }).pipe(Effect.scoped))
          assert.strictEqual(
            error._tag === "CdpConnectionClosed" ? error.reason : error._tag,
            "Could not start a browser for the Session: the headed browser did not start"
          )
        }).pipe(Effect.scoped)
    )
  }
)
