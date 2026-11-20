// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode, type PersonaOs } from "@xrio/contract"
import type { Browser } from "@xrio/driver"
import { Effect, FileSystem, Layer, Logger, Path, References, Schema } from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"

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
          "https://user-session-abc:secret@proxy.example:8443"
        ]
      ) {
        const error = yield* Effect.flip(makePool({ url }))
        reasons.push(error._tag === "InvalidProxySource" ? error.reason : error._tag)
      }
      // Each with its own reason: the Relay reads the address before -session- is looked for.
      assert.deepStrictEqual(reasons, [
        "its user name has no -session-, with which each Session gets an Exit IP of its own",
        "proxy.example: proxies are not supported, only http: and socks5:",
        "https: proxies are not supported, only http: and socks5:"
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
