// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { ErrorBody, PlaybookResetResponse, PlaybookResponse } from "@xrio/contract"
import { Playbook, Site } from "@xrio/engine"
import { exportedAt, isolated, makeCollector } from "@xrio/engine/test/Collector"
import { Effect, Layer, Schema } from "effect"
import { EngineConnection, EngineNotReached } from "../src/EngineConnection.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { idleEngineWith } from "./IdleEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerPort, listening } from "./RestClient.ts"
import { standIn } from "./StandInEngine.ts"
import { xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

const readPlaybook = Schema.decodeUnknownEffect(Schema.fromJsonString(PlaybookResponse))
const readReset = Schema.decodeUnknownEffect(Schema.fromJsonString(PlaybookResetResponse))
const readError = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))

/** The spans of the traces a collector received, as `exportedAt` gives them, each with its kind and attributes. */
const readSpans = (traces: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({
    resourceSpans: Schema.Array(Schema.Struct({
      scopeSpans: Schema.Array(Schema.Struct({
        spans: Schema.Array(Schema.Struct({
          kind: Schema.Number,
          attributes: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown }))
        }))
      }))
    }))
  }))))(traces).flatMap((sent) =>
    sent.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  )

/** The client span's kind, as OTLP's JSON writes it. */
const clientKind = 3

/** The text value of a span's attribute `name`, if it has one. */
const textOf = (span: ReturnType<typeof readSpans>[number], name: string) => {
  const value = span.attributes.find((attribute) => attribute.key === name)?.value
  return typeof value === "object" && value !== null && "stringValue" in value ? value.stringValue : undefined
}

/** `site` as the Engine keeps a Site, for a test to record an attempt at it: each test has a Site of its own. */
const keptAs = (site: string) => Site.Site.make(site)

describe("xrio playbook, through an Engine's REST API", () => {
  layer(
    listening.pipe(Layer.provideMerge(idleEngineWith({ playbooks: { pinnedModes: { "pinned.example": "headed" } } }))),
    { excludeTestServices: true }
  )("of an Engine", (it) => {
    /** The Engine this test runs, as `xrio` is given it. */
    const engine = Effect.map(listenerPort, (port) => ({ engine: { url: `http://127.0.0.1:${port}`, key } }))

    it.effect("shows a Site's Playbook, resets it with a count of its attempts, and shows it again with none", () =>
      Effect.gen(function*() {
        const options = yield* engine
        const playbooks = yield* Playbook.Playbooks
        const site = keptAs("rivers.example")
        // Three attempts: two in headless that succeeded, one after a check that cleared in 1.5 s; one in http, blocked.
        yield* playbooks.record({ site, mode: "headless", verdict: "ok" })
        yield* playbooks.record({ site, mode: "headless", verdict: "ok", clearedAfterMs: 1_500 })
        yield* playbooks.record({ site, mode: "http", verdict: "blocked" })

        const shown = yield* xrio(["playbook", "show", "rivers.example"], options)
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.strictEqual(
          shown.stdout,
          "rivers.example: 3 attempts kept\n"
            + "http: 0 of 1 attempt succeeded\n"
            + "headless: 2 of 2 attempts succeeded\n"
            + "Checks: 1 attempt met one that cleared, in 1500 ms at the median and 1500 ms at the longest\n"
        )
        const shownJson = yield* xrio(["playbook", "show", "rivers.example", "--json"], options)
        assert.strictEqual(shownJson.code, 0, shownJson.stderr)
        const read = yield* readPlaybook(shownJson.stdout.trim())
        assert.deepStrictEqual(read.data, {
          site: "rivers.example",
          modes: {
            headless: { attempts: 2, succeeded: 2, successRate: 1 },
            http: { attempts: 1, succeeded: 0, successRate: 0 }
          },
          checks: { cleared: 1, medianMs: 1_500, longestMs: 1_500 }
        })
        assert.isString(read.meta.requestId)

        const reset = yield* xrio(["playbook", "reset", "rivers.example"], options)
        assert.strictEqual(reset.code, 0, reset.stderr)
        assert.strictEqual(
          reset.stdout,
          "rivers.example: forgot 3 attempts; its Playbook is learned again from its next attempts\n"
        )
        const again = yield* xrio(["playbook", "show", "rivers.example"], options)
        assert.strictEqual(again.stdout, "rivers.example: no attempts kept\n")
        // Nothing left to forget is no error: the Site ends with no attempts either way.
        const nothing = yield* xrio(["playbook", "reset", "rivers.example", "--json"], options)
        assert.strictEqual(nothing.code, 0, nothing.stderr)
        assert.deepStrictEqual((yield* readReset(nothing.stdout.trim())).data, { site: "rivers.example", forgotten: 0 })
        const nothingText = yield* xrio(["playbook", "reset", "rivers.example"], options)
        assert.strictEqual(
          nothingText.stdout,
          "rivers.example: no attempts to forget; its Playbook is learned again from its next attempts\n"
        )
      }))

    it.effect("shows the Mode the settings pin a Site to, which a reset keeps", () =>
      Effect.gen(function*() {
        const options = yield* engine
        const pinned = yield* xrio(["playbook", "show", "pinned.example"], options)
        assert.strictEqual(pinned.code, 0, pinned.stderr)
        assert.strictEqual(pinned.stdout, "pinned.example: no attempts kept\nPinned to start in headed\n")
        yield* (yield* Playbook.Playbooks).record({ site: keptAs("pinned.example"), mode: "headed", verdict: "ok" })
        const reset = yield* xrio(["playbook", "reset", "pinned.example", "--json"], options)
        assert.deepStrictEqual((yield* readReset(reset.stdout.trim())).data, { site: "pinned.example", forgotten: 1 })
        const kept = yield* xrio(["playbook", "show", "pinned.example", "--json"], options)
        assert.deepStrictEqual((yield* readPlaybook(kept.stdout.trim())).data, {
          site: "pinned.example",
          pinnedMode: "headed",
          modes: {}
        })
      }))

    it.effect("exits as an invalid request for a host inside a Site, as the Engine refuses it, under the Engine's id", () =>
      Effect.gen(function*() {
        const options = yield* engine
        for (const command of ["show", "reset"]) {
          const ran = yield* xrio(["playbook", command, "shop.rivers.example"], options)
          assert.strictEqual(ran.code, exitCodes.invalid_request, `${command}: ${ran.stderr}`)
          assert.match(ran.stderr, /^xrio: invalid_request: /, command)
          const json = yield* xrio(["playbook", command, "Rivers.example", "--json"], options)
          assert.strictEqual(json.code, exitCodes.invalid_request, `${command}: ${json.stderr}`)
          const body = yield* readError(json.stdout.trim())
          assert.strictEqual(body.error.type, "invalid_request", command)
          assert.isString(body.error.requestId, command)
        }
      }))

    it.effect("writes an Engine's refusal under the Engine's own id, and exports each request's span by its route, with no pasted Site's password", () =>
      Effect.gen(function*() {
        // A stand-in that refuses every request under an id of its own, in words that quote nothing of the request.
        const refusing = yield* standIn((_request, response) => {
          response.writeHead(400, { "content-type": "application/json" })
          response.end(JSON.stringify({
            error: { type: "invalid_request", message: "No Site", retryable: false, requestId: "the Engine's request" }
          }))
        })
        const collector = yield* makeCollector()
        // Text a caller pasted in place of a Site, which reads as a URL's user info with a password.
        const pasted = "reader:PWSECRET4471@example.com"
        for (const command of ["show", "reset"]) {
          const ran = yield* xrio(["playbook", command, pasted, "--json"], {
            engine: { url: refusing.url, key },
            env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
          })
          assert.strictEqual(ran.code, exitCodes.invalid_request, `${command}: ${ran.stderr}`)
          assert.strictEqual((yield* readError(ran.stdout.trim())).error.requestId, "the Engine's request", command)
        }
        assert.deepStrictEqual(refusing.taken.map(({ method }) => method), ["GET", "DELETE"])
        const traces = exportedAt(collector.received, "/v1/traces")
        assert.include(traces, "xrio.playbook.show")
        assert.include(traces, "xrio.playbook.reset")
        // A client span of each request, the GET of the show and the DELETE of the reset, its url.path the route's template alone.
        const routes = readSpans(traces).filter((span) => span.kind === clientKind).map((span) => [
          textOf(span, "http.request.method"),
          textOf(span, "url.path")
        ])
        assert.sameDeepMembers(routes, [["GET", "/v1/playbooks/{site}"], ["DELETE", "/v1/playbooks/{site}"]])
        assert.notInclude(JSON.stringify(collector.received), "PWSECRET4471")
      }).pipe(isolated))

    it.effect("refuses what the Engine's client would before reaching any Engine, with the code of an invalid request", () =>
      Effect.gen(function*() {
        // A connection that fails the test if asked: what is refused is refused before an Engine is looked for.
        const connection = EngineConnection.of({ connect: () => Effect.die("no Engine is to be reached") })
        for (const command of ["show", "reset"]) {
          for (const site of ["", ".", "..", `${"a".repeat(250)}.com`]) {
            const ran = yield* xrio(["playbook", command, site], { connection })
            assert.strictEqual(ran.code, exitCodes.invalid_request, `${command} ${site}: ${ran.stderr}`)
            assert.match(ran.stderr, /^xrio: invalid_request: /, `${command} ${site}`)
            const json = yield* xrio(["playbook", command, site, "--json"], { connection })
            assert.strictEqual(json.code, exitCodes.invalid_request, `${command} ${site}: ${json.stderr}`)
            assert.isString((yield* readError(json.stdout.trim())).error.requestId, `${command} ${site}`)
          }
        }
      }))

    it.effect("ends with engineUnavailable where no Engine can be reached, whichever command is asked, saying why", () =>
      Effect.gen(function*() {
        // A connection that reaches none, as the finder gives when no Engine answers and none can be started.
        const connection = EngineConnection.of({
          connect: () =>
            Effect.fail(new EngineNotReached({ reason: "No Engine could be reached on /a/state: it exited" }))
        })
        for (const command of ["show", "reset"]) {
          const ran = yield* xrio(["playbook", command, "rivers.example"], { connection })
          assert.strictEqual(ran.code, engineUnavailable, `${command}: ${ran.stderr}`)
          assert.include(ran.stderr, "No Engine could be reached on /a/state: it exited")
        }
      }))
  })
})
