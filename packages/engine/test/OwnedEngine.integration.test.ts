// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { FetchRequest, FetchResponse } from "@xrio/contract"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import * as BrowserRun from "../src/BrowserRun.ts"
import { DiagnosticOptions, DiagnosticResult } from "../src/Diagnostic.ts"
import * as Engine from "../src/Engine.ts"
import * as StorageState from "../src/StorageState.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { makeTextSite } from "./Servers.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && browserPath !== "" && fixtureRoot !== undefined
const options = {
  ownerPath,
  browser: {
    executablePath: browserPath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    environment: { LANG: "C" }
  },
  allow: ["127.0.0.1"]
}
const paragraph = "The river passes towns, farms and stone bridges before reaching the sea. ".repeat(12)
const site = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
  "/article": {
    status: 200,
    type: "text/html",
    body: `<!DOCTYPE html><title>Rivers</title><article><h1>Owned Engine</h1><p>${paragraph}</p></article>`
  }
})
const database = () =>
  temporaryFile(maxMindDb([["93.184.216.0/24", {
    city: { names: { en: "Berlin" } },
    country: { iso_code: "DE" },
    location: { latitude: 52.5244, longitude: 13.4105 }
  }]]))
const missing = Effect.fn("OwnedEngine.test.missing")((path: string) =>
  Effect.promise(() =>
    stat(path).then(
      () => false,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
    )
  )
)

const fixture = Effect.fn("OwnedEngine.test.fixture")(function*(prefix: string) {
  const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/${prefix}-`))
  const state = yield* StorageState.make({ directory })
  const { origin } = yield* site
  const locationDatabase = yield* database()
  const configuration = { ...options, locationDatabase, echoEndpoint: `${origin}/trace` }
  const request = yield* Schema.decodeUnknownEffect(FetchRequest)({ url: `${origin}/article`, formats: ["text"] })
  return { state, configuration, request }
})
const allocate = Effect.fn("OwnedEngine.test.allocate")(function*(state: StorageState.StorageState["Service"]) {
  yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
  const run = yield* state.reserve()
  yield* NodeStorageOwnership.execute({ ownerPath, request: { ...run, action: "create-run" } })
  yield* Effect.promise(() =>
    writeFile(`${run.rootPath}/${run.runId}/profile/keep`, "prior owned payload", { mode: 0o600 })
  )
  return run
})

it.live.skipIf(!available)(
  "joins owned Engine cleanup before exposing a configured Browser work timeout",
  () =>
    Effect.scoped(
      Effect.gen(function*() {
        const { state, configuration } = yield* fixture("engine-work-timeout")
        let runId = ""
        const result = yield* Effect.exit(
          Engine.use({ ...configuration, workTimeoutMillis: 2_000 }, () =>
            Effect.gen(function*() {
              runId = (yield* state.list())[0]?.runId ?? ""
              return yield* Effect.never
            })).pipe(Effect.provideService(StorageState.StorageState, state))
        )
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
            "BrowserRunWorkTimeoutError"
          ])
        }
        assert.notStrictEqual(runId, "")
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
        assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
      }).pipe(Effect.provide(NodeServices.layer))
    )
)

it.live.skipIf(!available)(
  "runs actual Engine Fetch and diagnostic operations before joined native cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/engine-`))
      const state = yield* StorageState.make({ directory })
      const { origin } = yield* site
      const locationDatabase = yield* database()
      const request = yield* Schema.decodeUnknownEffect(FetchRequest)({ url: `${origin}/article`, formats: ["text"] })
      let runId = ""
      const result = yield* Engine.use({ ...options, locationDatabase, echoEndpoint: `${origin}/trace` }, (fetcher) =>
        Effect.gen(function*() {
          const records = yield* state.list()
          assert.strictEqual(records.length, 1)
          assert.strictEqual(records[0]?.phase, "LaunchRequested")
          runId = records[0]?.runId ?? ""
          const fetched = yield* fetcher.fetch(request)
          yield* Schema.decodeUnknownEffect(FetchResponse)(fetched)
          assert.strictEqual(fetched.meta.status, 200)
          assert.strictEqual(fetched.meta.verdict, "ok")
          assert.strictEqual(fetched.meta.session.exitCountry, "DE")
          assert.include(fetched.data.text ?? "", "stone bridges")
          const diagnosed = yield* fetcher.diagnose(
            request,
            new DiagnosticOptions({
              loadTimeoutMs: 3_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          yield* Schema.decodeUnknownEffect(DiagnosticResult)(diagnosed)
          assert.strictEqual(diagnosed.status, 200)
          assert.include(diagnosed.html, "stone bridges")
          assert.isAbove(Buffer.from(diagnosed.screenshotBase64 ?? "", "base64").length, 0)
          assert.notStrictEqual(fetched.meta.session.id, diagnosed.session.id)
          return "actual owned Engine"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "actual owned Engine")
      assert.deepStrictEqual(result.recovery, [])
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(result.close, { _tag: "Requested" })
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
      assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "resolves positively admitted prior storage before actual Engine allocation",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request } = yield* fixture("engine-prior")
      const prior = yield* allocate(state)
      const result = yield* Engine.use(configuration, (fetcher) =>
        Effect.gen(function*() {
          const records = yield* state.list()
          assert.strictEqual(records.length, 1)
          assert.notStrictEqual(records[0]?.runId, prior.runId)
          assert.isTrue(yield* missing(`${prior.rootPath}/${prior.runId}`))
          assert.isTrue(yield* missing(`${prior.rootPath}/discarded-${prior.runId}`))
          return yield* fetcher.fetch(request)
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.deepStrictEqual(result.recovery, [{ _tag: "Discarded", run: prior }])
      assert.strictEqual(result.value.meta.status, 200)
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "retains an actual active Browser and refuses a new Engine allocation",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration } = yield* fixture("engine-active")
      const result = yield* BrowserRun.use({
        ownerPath,
        browser: { ...options.browser, webRtcPolicy: "disable_non_proxied_udp" }
      }, (browser) =>
        Effect.gen(function*() {
          const records = yield* state.list()
          let invoked = false
          const refusal = yield* Engine.use(configuration, () =>
            Effect.sync(() => {
              invoked = true
            })).pipe(Effect.result)
          assert.strictEqual(refusal._tag, "Failure")
          if (refusal._tag === "Failure") {
            assert.strictEqual(refusal.failure._tag, "EngineRecoveryRetainedError")
            if (refusal.failure._tag === "EngineRecoveryRetainedError") {
              assert.strictEqual(refusal.failure.outcomes.length, 1)
              const observation = refusal.failure.outcomes[0]
              assert.strictEqual(observation?._tag, "Retained")
              if (observation?._tag === "Retained") {
                assert.deepStrictEqual(observation.record, records[0])
                assert.strictEqual(observation.errorTag, "StorageOwnershipRetainedError")
              }
            }
          }
          assert.isFalse(invoked)
          assert.deepStrictEqual(yield* state.list(), records)
          assert.include((yield* browser.connection.send("Browser.getVersion")).product, "Chrome/")
          return "prior Browser still active"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "prior Browser still active")
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const partial of [false, true]) {
  it.live.skipIf(!available)(
    `refuses unproven prior allocation ${partial ? "with partial payload" : "without a Root"}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { state, configuration } = yield* fixture("engine-unproven")
        if (partial) {
          yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
        }
        const run = yield* state.reserve()
        const payload = `${run.rootPath}/${run.runId}/keep`
        if (partial) {
          yield* Effect.promise(() => mkdir(`${run.rootPath}/${run.runId}`, { mode: 0o700 }))
          yield* Effect.promise(() => writeFile(payload, "unproven construction", { mode: 0o600 }))
        }
        const records = yield* state.list()
        let invoked = false
        const refusal = yield* Engine.use(configuration, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(Effect.provideService(StorageState.StorageState, state), Effect.result)
        assert.strictEqual(refusal._tag, "Failure")
        if (refusal._tag === "Failure") {
          assert.strictEqual(
            refusal.failure._tag,
            partial ? "EngineRecoveryRetainedError" : "StorageOwnershipRetainedError"
          )
        }
        assert.isFalse(invoked)
        assert.deepStrictEqual(yield* state.list(), records)
        if (partial) assert.strictEqual(yield* Effect.promise(() => readFile(payload, "utf8")), "unproven construction")
        else assert.isTrue(yield* missing(run.rootPath))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "reports partial startup recovery without allocating past retained obligations",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration } = yield* fixture("engine-mixed")
      const owned = yield* allocate(state)
      const unproven = yield* state.reserve()
      const prior = yield* state.get(unproven.runId)
      if (prior === undefined) return yield* new OperationFailed({ reason: "fixture allocation was not recorded" })
      let invoked = false
      const result = yield* Engine.use(configuration, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(Effect.provideService(StorageState.StorageState, state), Effect.result)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure._tag, "EngineRecoveryRetainedError")
        if (result.failure._tag === "EngineRecoveryRetainedError") {
          assert.strictEqual(result.failure.outcomes.length, 2)
          assert.deepStrictEqual(result.failure.outcomes.find((outcome) => outcome._tag === "Discarded"), {
            _tag: "Discarded",
            run: owned
          })
          const retained = result.failure.outcomes.find((outcome) => outcome._tag === "Retained")
          assert.strictEqual(retained?._tag, "Retained")
          if (retained?._tag === "Retained") assert.deepStrictEqual(retained.record, prior)
        }
      }
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [prior])
      assert.isTrue(yield* missing(`${owned.rootPath}/${owned.runId}`))
      assert.isTrue(yield* missing(`${owned.rootPath}/discarded-${owned.runId}`))
      return undefined
    })).pipe(Effect.provide(NodeServices.layer))
)

class OperationFailed extends Schema.TaggedError<OperationFailed>()("OperationFailed", { reason: Schema.String }) {}

for (const outcome of ["success", "failure"] as const) {
  it.live.skipIf(!available)(
    `retains actual Engine removal failure with callback ${outcome} until startup retry`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { state, configuration, request } = yield* fixture("engine-retained")
        let runId = ""
        let locked = ""
        yield* Effect.addFinalizer(() =>
          locked === "" ?
            Effect.void :
            missing(locked).pipe(
              Effect.flatMap((absent) => absent ? Effect.void : Effect.promise(() => chmod(locked, 0o700)))
            )
        )
        const result = yield* Engine.use(configuration, (fetcher) =>
          Effect.gen(function*() {
            yield* fetcher.fetch(request)
            runId = (yield* state.list())[0]?.runId ?? ""
            locked = `${state.root.rootPath}/${runId}/profile/locked`
            yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
            yield* Effect.promise(() => writeFile(`${locked}/record`, "recoverable Engine payload", { mode: 0o600 }))
            yield* Effect.promise(() => chmod(locked, 0o500))
            if (outcome === "failure") return yield* new OperationFailed({ reason: "fixture" })
            return "withheld Engine result"
          })).pipe(Effect.provideService(StorageState.StorageState, state), Effect.exit)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
          assert.deepStrictEqual(
            failures.map((error) => error._tag),
            outcome === "success"
              ? ["BrowserRunRetainedError"]
              : ["OperationFailed", "BrowserRunRetainedError"]
          )
        }
        assert.strictEqual((yield* state.list())[0]?.phase, "LaunchRequested")
        assert.strictEqual(
          yield* Effect.promise(() => readFile(`${locked}/record`, "utf8")),
          "recoverable Engine payload"
        )
        yield* Effect.promise(() => chmod(locked, 0o700))
        const retry = yield* Engine.use(configuration, (fetcher) => fetcher.fetch(request)).pipe(
          Effect.provideService(StorageState.StorageState, state)
        )
        assert.deepStrictEqual(retry.recovery, [{ _tag: "Resolved", run: { ...state.root, runId }, browserStatus: 0 }])
        assert.strictEqual(retry.value.meta.status, 200)
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "joins actual Engine cancellation while preserving interruption",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request } = yield* fixture("engine-interrupted")
      const ready = yield* Deferred.make<void>()
      const operation = yield* Engine.use(
        configuration,
        (fetcher) =>
          fetcher.fetch(request).pipe(Effect.andThen(Deferred.succeed(ready, undefined)), Effect.andThen(Effect.never))
      ).pipe(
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

for (const mode of ["configuration", "route", "allow", "location"] as const) {
  it.live.skipIf(!available)(
    `refuses invalid Engine ${mode} before recovering existing payload`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { state, configuration } = yield* fixture("engine-invalid")
        const prior = yield* allocate(state)
        const records = yield* state.list()
        let invoked = false
        const refused = mode === "configuration"
          ? { ...configuration, recoveryPolicy: "Ignore" }
          : mode === "route"
          ? { ...configuration, proxySource: { url: "http://user:secret@127.0.0.1:1" } }
          : mode === "allow"
          ? { ...configuration, allow: ["127.0.0.1/33"] }
          : { ...configuration, locationDatabase: `${configuration.locationDatabase}-absent` }
        const result = yield* Engine.use(refused, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(Effect.provideService(StorageState.StorageState, state), Effect.result)
        assert.strictEqual(result._tag, "Failure")
        if (result._tag === "Failure") {
          assert.strictEqual(
            result.failure._tag,
            mode === "configuration"
              ? "EngineConfigurationError"
              : mode === "route"
              ? "InvalidProxySource"
              : mode === "allow"
              ? "InvalidAllowEntry"
              : "LocationDatabaseUnavailable"
          )
        }
        assert.isFalse(invoked)
        assert.deepStrictEqual(yield* state.list(), records)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(`${prior.rootPath}/${prior.runId}/profile/keep`, "utf8")),
          "prior owned payload"
        )
        yield* state.discard(prior.runId, ownerPath)
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "keeps the real Engine Guard secure by default under owned lifetime",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request } = yield* fixture("engine-guard")
      const result = yield* Engine.use(
        { ...configuration, allow: [] },
        (fetcher) => fetcher.fetch(request).pipe(Effect.result)
      ).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value._tag, "Failure")
      if (result.value._tag === "Failure") assert.strictEqual(result.value.failure._tag, "ForbiddenTarget")
      assert.deepStrictEqual(yield* state.list(), [])
    })).pipe(Effect.provide(NodeServices.layer))
)
