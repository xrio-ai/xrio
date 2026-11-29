// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode, type PersonaOs } from "@xrio/contract"
import type { Browser } from "@xrio/driver"
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  References,
  Schema
} from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import type { Refusal } from "./StandIn.ts"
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
  it.effect("runs the Persona library's version alone where Personas are presented, and its major version elsewhere", () =>
    Effect.gen(function*() {
      const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
      const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)
      const sameMajor = `${major}.${minor}.${build}.${patch + 1}`
      const laterMajor = `${major + 1}.0.0.0`
      const onLinux = yield* SessionPool.runnableBuilds("linux")
      assert.deepStrictEqual(onLinux, { madeFor: library, alone: true })
      const onMacOS = yield* SessionPool.runnableBuilds("darwin")
      assert.deepStrictEqual(onMacOS, { madeFor: library, alone: false })
      assert.deepStrictEqual([library, sameMajor, laterMajor].map(runs(onLinux)), [true, false, false])
      assert.deepStrictEqual([library, sameMajor, laterMajor].map(runs(onMacOS)), [true, true, false])
    }).pipe(Effect.provide(NodeServices.layer)))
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
      ["macos", "linux", ["windows"]],
      "the Persona library has no macOS devices yet"
    ],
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
      const machine = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
      yield* SessionPool.checkOs(undefined)
      yield* SessionPool.checkOs(machine)
      const other = yield* Effect.exit(SessionPool.checkOs(machine === "windows" ? "macos" : "windows"))
      // On Linux, Xrio Browser may present it.
      assert.strictEqual(other._tag, machine === "linux" ? "Success" : "Failure")
    }))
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

/** The pool's other services: a Relay, a location database with nothing in it, and the content package. */
const services = Effect.map(
  temporaryFile(maxMindDb([])),
  (path) =>
    Layer.mergeAll(
      Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] }))),
      LocationDatabase.layer(path),
      Content.layer
    )
)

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
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // A browser that prints the switches it was given and exits.
      const executablePath = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
      yield* fileSystem.writeFileString(executablePath, "#!/bin/sh\nprintf '%s\\n' \"$@\" >&2\nexit 1\n")
      yield* fileSystem.chmod(executablePath, 0o755)
      // A value of the driver's wider type carries the WebRTC policy past the Engine's own.
      const browser: Browser.LaunchOptions = {
        executablePath,
        headless: true,
        screen: { width: 1, height: 1 },
        webRtcPolicy: "default",
        environment: {}
      }
      const error = yield* Effect.flip(
        Effect.flatMap(services, (provided) => SessionPool.make({ browser }).pipe(Effect.provide(provided)))
      )
      assert.strictEqual(error._tag, "BrowserLaunchError")
      const stderr = error._tag === "BrowserLaunchError" ? error.stderr : ""
      assert.include(stderr, "--webrtc-ip-handling-policy=disable_non_proxied_udp")
    }).pipe(Effect.scoped))
})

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

/**
 * A pool on a stand-in browser that answers as `answer` does, its Sessions
 * Direct or through `proxySource`, which leads nowhere: the stand-in's pages
 * reach no network. The check's endpoint is an address, which no name lookup
 * precedes.
 */
const poolOn = (answer: Answer, proxySource?: SessionPool.ProxySource) =>
  Effect.gen(function*() {
    const browser = yield* makeStandInBrowser(answer)
    // Built in the test's scope, so that they outlive the pool's making.
    const provided = yield* Layer.build(yield* services)
    const pool = yield* SessionPool.make({
      browser: { executablePath: "/nonexistent/stand-in", screen: { width: 1, height: 1 }, environment: {} },
      launch: browser.launch,
      echoEndpoint: "https://1.1.1.1/cdn-cgi/trace",
      // Never checked while a test runs, so that the stand-in's health is no part of it.
      browserLimits: { checkIntervalMs: 3_600_000 },
      ...(proxySource === undefined ? {} : { proxySource })
    }).pipe(Effect.provide(provided))
    return { browser, pool }
  })

/** The commands of `method` received so far. */
const receivedOf = (browser: StandInBrowser, method: string) =>
  browser.received().filter((command) => command.method === method)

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
          const hold = yield* holding((command) => command.method === "Target.createTarget")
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
          // All three asked for, the check's page and BrowserContext and the Session's BrowserContext,
          // and none answered yet.
          assert.lengthOf(receivedOf(browser, "Target.closeTarget"), 1)
          assert.strictEqual(disposed(browser).size, 2)
          yield* closing.release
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
