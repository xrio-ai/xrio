// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode } from "@xrio/contract"
import { Page } from "@xrio/driver"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as StorageRecovery from "../src/StorageRecovery.ts"
import * as StorageState from "../src/StorageState.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { makeFakeProxy, makeStalledSite, makeTextSite } from "./Servers.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const browserVersion = process.env["XRIO_BROWSER_VERSION"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && browserPath !== "" && fixtureRoot !== undefined
const options = {
  ownerPath,
  browser: {
    executablePath: browserPath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    environment: { LANG: "C" }
  }
}
const credentials = (user: string) => `Proxy-Authorization: Basic ${Buffer.from(`${user}:secret`).toString("base64")}`
const site = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n", headers: { "set-cookie": "echo=1; Max-Age=3600" } },
  "/timezone": {
    status: 200,
    type: "text/html",
    body: `<!DOCTYPE html><p id="timezone"></p><script>
    document.getElementById("timezone").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone
    </script>`
  }
})
const support = Effect.fn("OwnedSessionPool.test.support")(function*() {
  const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", {
    city: { names: { en: "Berlin" } },
    country: { iso_code: "DE" },
    location: { latitude: 52.5244, longitude: 13.4105 }
  }]]))
  return Layer.mergeAll(
    Relay.layer().pipe(Layer.provide(Guard.layer({ allow: ["127.0.0.1"] }))),
    LocationDatabase.layer(database),
    Content.layer
  )
})
const missing = Effect.fn("OwnedSessionPool.test.missing")((path: string) =>
  Effect.promise(() =>
    stat(path).then(
      () => false,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
    )
  )
)

it.live.skipIf(!available)(
  "gives concurrent owned Fresh Sessions separate actual Browser processes and joined cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-processes-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const firstReady = yield* Deferred.make<void>()
      const secondReady = yield* Deferred.make<void>()
      const firstInspected = yield* Deferred.make<void>()
      const secondInspected = yield* Deferred.make<void>()
      const results = yield* Effect.all(
        [
          ["first", firstReady, secondReady, firstInspected, secondInspected] as const,
          ["second", secondReady, firstReady, secondInspected, firstInspected] as const
        ].map(([name, ready, otherReady, inspected, otherInspected]) =>
          SessionPool.useFresh({ ...options, echoEndpoint: `${origin}/trace` }, (session) =>
            Effect.gen(function*() {
              const { connection, id } = session.browserContext
              assert.strictEqual((yield* connection.send("Browser.getVersion")).product, `Chrome/${browserVersion}`)
              assert.deepStrictEqual(
                (yield* connection.send("Storage.getCookies", { browserContextId: id })).cookies,
                []
              )
              yield* connection.send("Storage.setCookies", {
                browserContextId: id,
                cookies: [{ name: "owned", value: name, url: origin }]
              })
              yield* Deferred.succeed(ready, undefined)
              yield* Deferred.await(otherReady)
              const records = yield* state.list()
              assert.strictEqual(records.length, 2)
              assert.isTrue(records.every((record) => record.phase === "LaunchRequested"))
              const processInfo = yield* connection.send("SystemInfo.getProcessInfo")
              const browser = processInfo.processInfo.find((process) => process.type === "browser")
              assert.isDefined(browser)
              assert.isAbove(browser?.id ?? 0, 0)
              assert.strictEqual(
                (yield* connection.send("Storage.getCookies", { browserContextId: id })).cookies[0]?.value,
                name
              )
              yield* Deferred.succeed(inspected, undefined)
              yield* Deferred.await(otherInspected)
              return { sessionId: session.id, browserPid: browser?.id, runIds: records.map((record) => record.runId) }
            })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
        ),
        { concurrency: "unbounded" }
      )
      const [first, second] = results
      if (first === undefined || second === undefined) {
        return yield* Effect.die("Two owned Fresh Session results were required")
      }
      assert.notStrictEqual(first.value.browserPid, second.value.browserPid)
      assert.notStrictEqual(first.value.sessionId, second.value.sessionId)
      assert.strictEqual(first.browserStatus, 0)
      assert.strictEqual(second.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
      for (const runId of first.value.runIds) {
        assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
        assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
      }
      return undefined
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const proxySource of [undefined, { url: "http://user-session-old:secret@127.0.0.1:1" }]) {
  it.live.skipIf(!available)(
    `refuses an unavailable owned Fresh Session country on ${
      proxySource === undefined ? "Direct" : "fixed-country Proxy Source"
    } before native allocation`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-country-`))
        const state = yield* StorageState.make({ directory })
        const services = yield* support()
        const country = yield* Schema.decodeEffect(CountryCode)("DE")
        let invoked = false
        const result = yield* SessionPool.useFresh({
          ...options,
          country,
          ...(proxySource === undefined ? {} : { proxySource })
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(
            Effect.provide(services),
            Effect.provideService(StorageState.StorageState, state),
            Effect.result
          )
        assert.strictEqual(result._tag, "Failure")
        if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "CountryUnavailable")
        assert.isFalse(invoked)
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(state.root.rootPath))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

for (
  const invalid of [
    { name: "zero Exit IP wait", input: { ...options, checkMaxWaitMillis: 0 } },
    { name: "excessive Exit IP wait", input: { ...options, checkMaxWaitMillis: 300_001 } },
    { name: "fractional Exit IP wait", input: { ...options, checkMaxWaitMillis: 1.5 } },
    { name: "caller WebRTC policy", input: { ...options, browser: { ...options.browser, webRtcPolicy: "default" } } },
    { name: "caller profile", input: { ...options, userDataDirectory: "/unowned" } },
    { name: "unvalidated duration", input: { ...options, checkMaxWait: "50 millis" } }
  ]
) {
  it.live.skipIf(!available)(
    `refuses owned Fresh ${invalid.name} before native allocation`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-invalid-`))
        const state = yield* StorageState.make({ directory })
        const services = yield* support()
        let invoked = false
        const result = yield* SessionPool.useFresh(invalid.input, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(
            Effect.provide(services),
            Effect.provideService(StorageState.StorageState, state),
            Effect.result
          )
        assert.strictEqual(result._tag, "Failure")
        if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "SessionPoolConfigurationError")
        assert.isFalse(invoked)
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(state.root.rootPath))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "keeps owned Fresh country routing and mandatory native WebRTC policy",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-policy-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const proxy = yield* makeFakeProxy()
      const country = yield* Schema.decodeEffect(CountryCode)("DE")
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      const result = yield* SessionPool.useFresh({
        ...options,
        country,
        echoEndpoint: `${origin}/trace`,
        ownerPath: fileURLToPath(new URL("./OwnedSessionPoolPeer.py", import.meta.url)),
        proxySource: { url: `http://user-country-us-session-old:secret@127.0.0.1:${proxy.port}` }
      }, (session) =>
        Effect.gen(function*() {
          assert.include(
            proxy.received.flatMap((request) => request.headers),
            credentials(`user-country-de-session-${session.id}`)
          )
          const { connection, id } = session.browserContext
          assert.deepStrictEqual((yield* connection.send("Target.getBrowserContexts")).browserContextIds, [id])
          const argumentsObserved = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Array(Schema.String))
          )(
            yield* Effect.promise(() => readFile(`${directory}/observed-launch`, "utf8"))
          )
          assert.deepStrictEqual(
            argumentsObserved.filter((argument) => argument.startsWith("--webrtc-ip-handling-policy=")),
            [
              "--webrtc-ip-handling-policy=disable_non_proxied_udp"
            ]
          )
          return "owned country route"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "owned country route")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "bounds a stalled owned Fresh Exit IP check before handing out a blank Session",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-echo-wait-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* makeStalledSite("ip=93.184.216.34\nloc=de\n")
      const services = yield* support()
      const result = yield* SessionPool.useFresh({
        ...options,
        echoEndpoint: origin,
        checkMaxWaitMillis: 50,
        workTimeoutMillis: 3_000
      }, (session) =>
        Effect.gen(function*() {
          assert.isUndefined(session.exitIp)
          assert.deepStrictEqual(session.location, { country: undefined, city: undefined, timezone: undefined })
          const { connection, id } = session.browserContext
          assert.deepStrictEqual((yield* connection.send("Storage.getCookies", { browserContextId: id })).cookies, [])
          return "ready without Exit IP"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "ready without Exit IP")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "prepares actual Fresh Sessions under one owned Browser and joins native cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      let runId = ""
      const result = yield* SessionPool.use({ ...options, echoEndpoint: `${origin}/trace` }, (pool) =>
        Effect.gen(function*() {
          const records = yield* state.list()
          assert.strictEqual(records.length, 1)
          assert.strictEqual(records[0]?.phase, "LaunchRequested")
          runId = records[0]?.runId ?? ""
          const session = yield* pool.fresh()
          const germany = yield* Schema.decodeEffect(CountryCode)("DE")
          assert.deepStrictEqual(session.exitIp, { address: "93.184.216.34", country: germany })
          assert.deepStrictEqual(session.location, { country: germany, city: "Berlin", timezone: "Europe/Berlin" })
          const { connection, id } = session.browserContext
          assert.strictEqual((yield* connection.send("Browser.getVersion")).product, `Chrome/${browserVersion}`)
          assert.include((yield* connection.send("Target.getBrowserContexts")).browserContextIds, id)
          assert.deepStrictEqual((yield* connection.send("Storage.getCookies", { browserContextId: id })).cookies, [])
          const page = yield* session.openPage
          yield* Page.navigate(page, `${origin}/timezone`, { maxWait: "10 seconds" })
          assert.include(yield* Page.content(page), "<p id=\"timezone\">Europe/Berlin</p>")
          assert.isAbove(yield* session.transferred, 0)
          return "owned Session Pool"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "owned Session Pool")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(result.close, { _tag: "Requested" })
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
      assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
    })).pipe(Effect.provide(NodeServices.layer))
)

class OperationFailed extends Schema.TaggedError<OperationFailed>()("OperationFailed", { reason: Schema.String }) {}

it.live.skipIf(!available)(
  "keeps successful owned Fresh scope release outside the work budget",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-slow-release-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const result = yield* SessionPool.useFresh({
        ...options,
        echoEndpoint: `${origin}/trace`,
        workTimeoutMillis: 2_000
      }, () =>
        Effect.gen(function*() {
          yield* Effect.addFinalizer(() => Effect.sleep(2_500))
          return "slow released Session"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "slow released Session")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const ending of ["failure", "timeout", "interruption"] as const) {
  it.live.skipIf(!available)(
    `joins owned Fresh Session scope and native cleanup after ${ending}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-ending-`))
        const state = yield* StorageState.make({ directory })
        const { origin } = yield* site
        const services = yield* support()
        const ready = yield* Deferred.make<void>()
        let released = false
        let runId = ""
        const work = SessionPool.useFresh({
          ...options,
          echoEndpoint: `${origin}/trace`,
          ...(ending === "timeout" ? { workTimeoutMillis: 2_000 } : {})
        }, (session) =>
          Effect.gen(function*() {
            runId = (yield* state.list())[0]?.runId ?? ""
            const page = yield* session.openPage
            yield* Page.navigate(page, `${origin}/timezone`, { maxWait: "10 seconds" })
            assert.include(yield* Page.content(page), "<p id=\"timezone\">Europe/Berlin</p>")
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                released = true
              })
            )
            yield* Deferred.succeed(ready, undefined)
            return yield* ending === "failure" ? new OperationFailed({ reason: "fixture" }) : Effect.never
          })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
        const result = yield* ending === "interruption"
          ? Effect.gen(function*() {
            const running = yield* Effect.forkChild(work)
            yield* Deferred.await(ready)
            yield* Fiber.interrupt(running)
            return yield* Fiber.await(running)
          })
          : Effect.exit(work)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          if (ending === "interruption") assert.isTrue(Cause.hasInterruptsOnly(result.cause))
          else {
            assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
              ending === "failure" ? "OperationFailed" : "BrowserRunWorkTimeoutError"
            ])
          }
        }
        assert.isTrue(released)
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
        assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "joins owned Fresh cleanup after work expires during Exit IP preparation",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/fresh-preparation-timeout-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* makeStalledSite("ip=93.184.216.34\nloc=de\n")
      const services = yield* support()
      let invoked = false
      const result = yield* SessionPool.useFresh({
        ...options,
        echoEndpoint: origin,
        workTimeoutMillis: 2_000
      }, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(
          Effect.provide(services),
          Effect.provideService(StorageState.StorageState, state),
          Effect.exit
        )
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
        assert.deepStrictEqual(failures.map((error) => error._tag), ["BrowserRunWorkTimeoutError"])
        const failure = failures[0]
        if (failure?._tag === "BrowserRunWorkTimeoutError") {
          assert.isTrue(yield* missing(`${state.root.rootPath}/${failure.run.runId}`))
          assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${failure.run.runId}`))
        }
      }
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const lifetime of ["Session Pool", "Fresh Session"] as const) {
  for (const outcome of ["success", "failure", "timeout"] as const) {
    it.live.skipIf(!available)(
      `retains actual removal failure alongside owned ${lifetime} callback ${outcome}`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-retained-`))
          const state = yield* StorageState.make({ directory })
          const { origin } = yield* site
          const services = yield* support()
          let runId = ""
          let locked = ""
          yield* Effect.addFinalizer(() =>
            locked === "" ?
              Effect.void :
              missing(locked).pipe(
                Effect.flatMap((absent) => absent ? Effect.void : Effect.promise(() => chmod(locked, 0o700)))
              )
          )
          const work = Effect.gen(function*() {
            runId = (yield* state.list())[0]?.runId ?? ""
            locked = `${state.root.rootPath}/${runId}/profile/locked`
            yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
            yield* Effect.promise(() => writeFile(`${locked}/record`, "recoverable Session payload", { mode: 0o600 }))
            yield* Effect.promise(() => chmod(locked, 0o500))
            if (outcome === "failure") return yield* new OperationFailed({ reason: "fixture" })
            if (outcome === "timeout") return yield* Effect.never
            return "withheld callback value"
          })
          const settings = {
            ...options,
            echoEndpoint: `${origin}/trace`,
            ...(outcome === "timeout" ? { workTimeoutMillis: 2_000 } : {})
          }
          const using = lifetime === "Session Pool"
            ? SessionPool.use(settings, (pool) => pool.fresh().pipe(Effect.andThen(work)))
            : SessionPool.useFresh(settings, () => work)
          const result = yield* using.pipe(
            Effect.provide(services),
            Effect.provideService(StorageState.StorageState, state),
            Effect.exit
          )
          assert.isTrue(Exit.isFailure(result))
          if (Exit.isFailure(result)) {
            const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
            assert.deepStrictEqual(
              failures.map((error) => error._tag),
              outcome === "success"
                ? ["BrowserRunRetainedError"]
                : [outcome === "failure" ? "OperationFailed" : "BrowserRunWorkTimeoutError", "BrowserRunRetainedError"]
            )
            const retained = failures.find((error) => error._tag === "BrowserRunRetainedError")
            assert.isDefined(retained)
            if (retained?._tag === "BrowserRunRetainedError") {
              assert.strictEqual(retained.phase, "removal")
              assert.strictEqual(retained.run.runId, runId)
            }
          }
          assert.strictEqual((yield* state.list())[0]?.phase, "LaunchRequested")
          assert.strictEqual(
            yield* Effect.promise(() => readFile(`${locked}/record`, "utf8")),
            "recoverable Session payload"
          )
          yield* Effect.promise(() => chmod(locked, 0o700))
          assert.deepStrictEqual(
            yield* StorageRecovery.run({ ownerPath }).pipe(
              Effect.provideService(StorageState.StorageState, state)
            ),
            [{ _tag: "Resolved", run: { ...state.root, runId }, browserStatus: 0 }]
          )
          assert.deepStrictEqual(yield* state.list(), [])
          assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
        })).pipe(Effect.provide(NodeServices.layer))
    )
  }
}

it.live.skipIf(!available)(
  "passes mandatory Relay WebRTC policy to actual native launch and isolates concurrent Sessions",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-policy-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      const result = yield* SessionPool.use({
        ...options,
        ownerPath: fileURLToPath(new URL("./OwnedSessionPoolPeer.py", import.meta.url)),
        echoEndpoint: `${origin}/trace`
      }, (pool) =>
        Effect.gen(function*() {
          const sessions = yield* Effect.all([pool.fresh(), pool.fresh()], { concurrency: "unbounded" })
          const [first, second] = sessions
          assert.notStrictEqual(first.id, second.id)
          assert.notStrictEqual(first.browserContext.id, second.browserContext.id)
          assert.strictEqual(first.browserContext.connection, second.browserContext.connection)
          const connection = first.browserContext.connection
          yield* connection.send("Storage.setCookies", {
            browserContextId: first.browserContext.id,
            cookies: [{ name: "first", value: "owned", url: origin }]
          })
          assert.deepStrictEqual(
            (yield* connection.send("Storage.getCookies", { browserContextId: second.browserContext.id })).cookies,
            []
          )
          assert.strictEqual(
            (yield* connection.send("Storage.getCookies", { browserContextId: first.browserContext.id })).cookies[0]
              ?.value,
            "owned"
          )
          const frames = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(
            yield* Effect.promise(() => readFile(`${directory}/observed-launch`, "utf8"))
          )
          assert.strictEqual(frames[0], "--owned-run")
          assert.deepStrictEqual(frames.filter((argument) => argument.startsWith("--webrtc-ip-handling-policy=")), [
            "--webrtc-ip-handling-policy=disable_non_proxied_udp"
          ])
          assert.strictEqual((yield* state.list()).length, 1)
          return "isolated owned Sessions"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "isolated owned Sessions")
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "keeps each actual proxy route's Session and requested country under owned lifetime",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-route-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const proxy = yield* makeFakeProxy()
      const result = yield* SessionPool.use({
        ...options,
        echoEndpoint: `${origin}/trace`,
        proxySource: { url: `http://user-country-us-session-old:secret@127.0.0.1:${proxy.port}` }
      }, (pool) =>
        Effect.gen(function*() {
          const germany = yield* Schema.decodeEffect(CountryCode)("DE")
          const asked = yield* pool.fresh({ country: germany })
          const unasked = yield* pool.fresh()
          const headers = proxy.received.flatMap((request) => request.headers)
          assert.include(headers, credentials(`user-country-de-session-${asked.id}`))
          assert.include(headers, credentials(`user-country-us-session-${unasked.id}`))
          assert.notStrictEqual(asked.id, unasked.id)
          assert.isUndefined(asked.exitIp)
          return "owned routes"
        })).pipe(Effect.provide(services), Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "owned routes")
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const mode of ["invalid route", "invalid configuration"] as const) {
  it.live.skipIf(!available)(`refuses ${mode} before native allocation`, () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-invalid-`))
      const state = yield* StorageState.make({ directory })
      const services = yield* support()
      let invoked = false
      const rejected = mode === "invalid route"
        ? { ...options, proxySource: { url: "http://user:secret@127.0.0.1:1" } }
        : { ...options, browser: { ...options.browser, webRtcPolicy: "default" } }
      const result = yield* SessionPool.use(rejected, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(
          Effect.provide(services),
          Effect.provideService(StorageState.StorageState, state),
          Effect.result
        )
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") {
        assert.strictEqual(
          result.failure._tag,
          mode === "invalid route" ? "InvalidProxySource" : "SessionPoolConfigurationError"
        )
      }
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(state.root.rootPath))
    })).pipe(Effect.provide(NodeServices.layer)))
}

it.live.skipIf(!available)(
  "preserves callback failure after actual Session and owned Browser cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-failed-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const result = yield* SessionPool.use(
        { ...options, echoEndpoint: `${origin}/trace` },
        (pool) => pool.fresh().pipe(Effect.andThen(Effect.fail(new OperationFailed({ reason: "fixture" }))))
      ).pipe(
        Effect.provide(services),
        Effect.provideService(StorageState.StorageState, state),
        Effect.exit
      )
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "OperationFailed"
        ])
      }
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "preserves cancellation while joining owned Session Pool cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/session-pool-interrupt-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const services = yield* support()
      const ready = yield* Deferred.make<void>()
      const operation = yield* SessionPool.use(
        { ...options, echoEndpoint: `${origin}/trace` },
        (pool) => pool.fresh().pipe(Effect.andThen(Deferred.succeed(ready, undefined)), Effect.andThen(Effect.never))
      ).pipe(
        Effect.provide(services),
        Effect.provideService(StorageState.StorageState, state),
        Effect.forkChild
      )
      yield* Deferred.await(ready)
      assert.strictEqual((yield* state.list())[0]?.phase, "LaunchRequested")
      yield* Fiber.interrupt(operation)
      const result = yield* Fiber.await(operation)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)
