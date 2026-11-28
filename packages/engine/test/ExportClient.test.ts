// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Exit, Fiber, Layer, Logger, Redacted, Schema, Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { createServer, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import * as ExportClient from "../src/ExportClient.ts"
import * as Telemetry from "../src/Telemetry.ts"
import { listen } from "./Servers.ts"

/**
 * One request a stand-in collector received: its path, its body, its
 * `Authorization` header, if any, and the status it answered, if any.
 */
interface Received {
  readonly path: string
  readonly body: string
  readonly authorization: string | undefined
  status: number | undefined
}

/** How a stand-in collector answers a request. */
type Answer =
  | {
    readonly status: number
    readonly headers?: Record<string, string>
    /** Whether only the head is sent, the body never ending. */
    readonly stall?: boolean
    /** Whether the answer waits until the test releases it. */
    readonly held?: boolean
  }
  | "none"

/**
 * A stand-in collector at 127.0.0.1 that keeps each request it receives and
 * answers as `answer` says at the time: a status with its headers, at once,
 * with its head alone and a body that never ends, or once the test calls
 * `release`; or none, keeping the connection open without an answer, as a
 * collector that has stopped does.
 */
const standIn = (answer: () => Answer) =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    const unanswered: Array<ServerResponse> = []
    const held: Array<() => void> = []
    const server = createServer((req, res) => {
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk: string) => {
        body += chunk
      })
      req.on("end", () => {
        const given = answer()
        const request: Received = {
          path: req.url ?? "",
          body,
          authorization: req.headers.authorization,
          status: undefined
        }
        received.push(request)
        if (given === "none") {
          unanswered.push(res)
          return
        }
        const send = () => {
          request.status = given.status
          res.writeHead(given.status, { "content-type": "application/json", ...given.headers })
          if (given.stall === true) {
            res.flushHeaders()
            unanswered.push(res)
            return
          }
          res.end("{}")
        }
        if (given.held === true) held.push(send)
        else send()
      })
    })
    const port = yield* listen(server, connections)
    const release = () => held.splice(0).forEach((send) => send())
    return {
      endpoint: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(`http://127.0.0.1:${port}`),
      received,
      release
    }
  })

/** Waits on the wall clock, which a test's clock does not move, for the stand-in's sockets to be read. */
const realWait = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

/** Waits on the wall clock, up to `ms`, until `ready` holds. */
const until = (ready: () => boolean, ms = 10_000) =>
  Effect.gen(function*() {
    for (let waited = 0; !ready() && waited < ms; waited += 20) yield* realWait(20)
  })

/** How many spans the traces `received` hold, of those the collector took. */
const spansTaken = (received: ReadonlyArray<Received>) =>
  received
    .filter((sent) => sent.path === "/v1/traces" && sent.status === 200)
    .map((sent) => JSON.stringify(JSON.parse(sent.body)).split("\"spanId\"").length - 1)
    .reduce((sum, spans) => sum + spans, 0)

/** How many exports of traces `received` holds. */
const tracesSent = (received: ReadonlyArray<Received>) => received.filter((sent) => sent.path === "/v1/traces").length

/** Records `batches` batches of 1,000 spans, the size at which the exporter sends one, each sent on its own. */
const spanBatches = (batches: number) =>
  Effect.gen(function*() {
    for (let batch = 0; batch < batches; batch++) {
      for (let span = 0; span < 1_000; span++) yield* Effect.void.pipe(Effect.withSpan(`batch-${batch}`))
      yield* Effect.yieldNow
      yield* realWait(20)
    }
  })

/**
 * A fiber that moves the test's clock a second at a time once `start` runs,
 * for the telemetry's Layer to close as it would, its exporters' last
 * exports waiting on that clock; `stop` ends it.
 */
const clockMovingForClose = () => {
  let ticking: Fiber.Fiber<unknown, unknown> | undefined
  return {
    start: Effect.gen(function*() {
      ticking = yield* Effect.forkDetach(Effect.forever(TestClock.adjust("1 second").pipe(Effect.andThen(realWait(5)))))
    }),
    stop: Effect.suspend(() => ticking === undefined ? Effect.void : Fiber.interrupt(ticking))
  }
}

/**
 * A logger that keeps the message of each warning or worse it is given, and
 * as `lines` each such line whole, as a logger writes it, its annotations
 * and spans included.
 */
const warningsKept = () => {
  const warnings: Array<string> = []
  const lines: Array<string> = []
  const logger = Logger.make<unknown, void>((options) => {
    const { logLevel, message } = options
    if (logLevel === "Warn" || logLevel === "Error" || logLevel === "Fatal") {
      warnings.push((Array.isArray(message) ? message : [message]).map(String).join(" "))
      lines.push(Logger.formatLogFmt.log(options))
    }
  })
  return { warnings, lines, layer: Logger.layer([logger]) }
}

/** The `warnings` about exports of traces. */
const aboutTraces = (warnings: ReadonlyArray<string>) => warnings.filter((warning) => warning.includes("of traces"))

const dropsBegin = `An export of traces is dropped, since ${ExportClient.exportsAtOnce} are already being sent to the `
  + "collector, which has not taken them yet, as is every export of it the Engine records faster than the collector "
  + "takes them"

const notTaken = "The collector did not take an export of traces, which is dropped, as is every export of it until "
  + "the collector takes one again"

const stopsWith = (dropped: number) =>
  `Exports of traces dropped since the last report, as the telemetry stops: ${dropped}`

/** The warning that the collector refuses exports of `signal` with `status`, with what its pause loses. */
const refused = (status: number, signal = "traces") =>
  `The collector refuses exports of ${signal} with ${status}, which sending again does not change: exports of ${signal} `
  + "then stop for a minute, "
  + (signal === "metrics"
    ? "and the counters and histograms keep their totals for the first export after that minute, which a stop "
      + "before then does not make; a gauge's values meanwhile, but its last, are lost"
    : "and what is recorded meanwhile is dropped")

const takenAgainAfter = (status: number) =>
  `The collector takes exports of traces again, after refusing them with ${status}`

const sentAgain = (dropped: number) =>
  `Exports of traces are sent again: exports of it dropped since the last report: ${dropped}`

/**
 * Runs `body`, given a view of the warnings about exports of traces kept so
 * far, inside the telemetry's Layer for `collector`, with `options` beside
 * it, and moves the test's clock as the Layer closes, however `body` ends.
 * Gives those warnings, as `all` every warning kept, and as `lines` each
 * warning's line whole.
 */
const withTelemetry = (
  collector: { readonly endpoint: Telemetry.CollectorUrl },
  body: (told: () => ReadonlyArray<string>) => Effect.Effect<void>,
  options: Omit<Telemetry.TelemetryOptions, "collector"> = {}
) =>
  Effect.gen(function*() {
    const kept = warningsKept()
    const clock = clockMovingForClose()
    yield* body(() => aboutTraces(kept.warnings)).pipe(
      Effect.ensuring(clock.start),
      Effect.provide(Telemetry.layer({ ...options, collector: collector.endpoint })),
      Effect.ensuring(clock.stop),
      Effect.provide(kept.layer)
    )
    return { warnings: aboutTraces(kept.warnings), all: kept.warnings, lines: kept.lines }
  })

/**
 * Records a batch of spans and moves the test's clock through `attempts`
 * attempts to export it to a collector that does not take it, a second at a
 * time, as each answer comes back on the wall clock or each attempt runs
 * out, until the next attempt has come, so that a wait the client starts
 * late still ends.
 */
const throughRefusals = (received: ReadonlyArray<Received>, attempts: number) =>
  Effect.gen(function*() {
    const before = tracesSent(received)
    yield* spanBatches(1)
    yield* until(() => tracesSent(received) > before, 3_000)
    for (let attempt = 2; attempt <= attempts; attempt++) {
      for (let step = 0; tracesSent(received) < before + attempt && step < 100; step++) {
        yield* TestClock.adjust("1 second")
        yield* realWait(250)
      }
    }
    yield* realWait(300)
  })

/**
 * Records a burst of three batches while `collector` holds its answers, so
 * that two are sent and the third is dropped, then releases the answers and
 * waits until the two are taken: the `burst`th such, counted from 0.
 */
const burstWithDrop = (
  collector: { readonly received: ReadonlyArray<Received>; readonly release: () => void },
  holding: (held: boolean) => void,
  burst: number
) =>
  Effect.gen(function*() {
    holding(true)
    yield* spanBatches(3)
    yield* until(() => tracesSent(collector.received) >= (burst + 1) * ExportClient.exportsAtOnce)
    yield* realWait(300)
    holding(false)
    collector.release()
    yield* until(() => spansTaken(collector.received) >= (burst + 1) * 2_000)
    yield* realWait(200)
  })

describe("ExportClient", () => {
  it.effect(
    "holds at most two batches of spans while a collector answers 503 with Retry-After: 86400, and drops the rest",
    () =>
      Effect.gen(function*() {
        let down = true
        // Two batches of a thousand spans, as many as the client sends of one signal at once.
        const heldAtMost = ExportClient.exportsAtOnce * 1_000
        const collector = yield* standIn(() =>
          down ? { status: 503, headers: { "retry-after": "86400" } } : { status: 200 }
        )
        const { all, warnings } = yield* withTelemetry(
          collector,
          () =>
            Effect.gen(function*() {
              yield* spanBatches(5)
              // Each batch is sent at once; the collector answers each with a day's wait.
              yield* until(() => tracesSent(collector.received) >= ExportClient.exportsAtOnce)
              yield* realWait(200)
              down = false
              // The longest wait the client takes is 30 s, so the two batches it holds are sent again then.
              yield* TestClock.adjust(ExportClient.longestRetryAfter)
              yield* until(() => spansTaken(collector.received) >= heldAtMost)
              yield* realWait(200)
              assert.strictEqual(spansTaken(collector.received), heldAtMost)
              // A day later, the wait the collector asked for: nothing more is sent, since nothing more was held.
              yield* TestClock.adjust("1 day")
              yield* realWait(500)
            })
        )
        assert.strictEqual(spansTaken(collector.received), heldAtMost)
        // The drops are told once when they begin, and once when exports are sent again.
        assert.deepStrictEqual(warnings, [dropsBegin, sentAgain(3)])
        for (const warning of all) assert.notInclude(warning, "127.0.0.1")
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "drops an export that a collector which takes the connection never answers, after four attempts of 10 s",
    () =>
      Effect.gen(function*() {
        const collector = yield* standIn(() => "none")
        const sent = () => tracesSent(collector.received)
        const { warnings } = yield* withTelemetry(
          collector,
          () =>
            Effect.gen(function*() {
              yield* spanBatches(1)
              for (let attempt = 1; attempt <= ExportClient.attemptsPerExport; attempt++) {
                yield* until(() => sent() >= attempt, 3_000)
                assert.strictEqual(sent(), attempt)
                // Short of the attempt's 10 s, no other attempt is made.
                yield* TestClock.adjust(Duration.subtract(ExportClient.attemptTimeout, Duration.seconds(1)))
                yield* realWait(200)
                assert.strictEqual(sent(), attempt)
                yield* TestClock.adjust("1 second")
                yield* TestClock.adjust("1 second")
              }
              yield* realWait(200)
            })
        )
        assert.strictEqual(sent(), ExportClient.attemptsPerExport)
        // The drop is told when it begins, and counted again as the telemetry stops.
        assert.deepStrictEqual(warnings, [notTaken, stopsWith(1)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect("takes a 200 whose body never ends as taken, once its body has had its 10 s", () =>
    Effect.gen(function*() {
      const collector = yield* standIn(() => ({ status: 200, stall: true }))
      const { warnings } = yield* withTelemetry(
        collector,
        (told) =>
          Effect.gen(function*() {
            // Three batches: two are sent and wait for their bodies, and the third is dropped.
            yield* spanBatches(3)
            yield* until(() => tracesSent(collector.received) >= ExportClient.exportsAtOnce, 3_000)
            yield* realWait(300)
            assert.deepStrictEqual(told(), [dropsBegin])
            // Once the bodies have had their 10 s, an answer is taken, which the line that ends drops says.
            yield* TestClock.adjust(ExportClient.attemptTimeout)
            yield* until(() => told().length >= 2, 3_000)
            assert.deepStrictEqual(told(), [dropsBegin, sentAgain(1)])
            // Both permits are free by then: two more batches are both sent, not dropped.
            yield* spanBatches(2)
            yield* until(() => tracesSent(collector.received) >= 2 * ExportClient.exportsAtOnce, 3_000)
            assert.strictEqual(tracesSent(collector.received), 2 * ExportClient.exportsAtOnce)
            // And they too are taken after their bodies' 10 s, once their heads are read, so the stop cuts off none.
            yield* realWait(300)
            yield* TestClock.adjust(ExportClient.attemptTimeout)
            yield* realWait(300)
          })
      )
      assert.deepStrictEqual(warnings, [dropsBegin, sentAgain(1)])
    }).pipe(Effect.scoped), 30_000)

  it.effect("waits the Retry-After of a 429 whose body never ends, as its head says", () =>
    Effect.gen(function*() {
      const collector = yield* standIn(() => ({ status: 429, headers: { "retry-after": "30" }, stall: true }))
      const sent = () => tracesSent(collector.received)
      yield* withTelemetry(
        collector,
        () =>
          Effect.gen(function*() {
            yield* spanBatches(1)
            yield* until(() => sent() >= 1, 3_000)
            // The body's 10 s, then 29 s of the 30 the collector asked for: no other attempt yet.
            yield* TestClock.adjust(ExportClient.attemptTimeout)
            yield* TestClock.adjust("29 seconds")
            yield* realWait(300)
            assert.strictEqual(sent(), 1)
            yield* TestClock.adjust("1 second")
            yield* until(() => sent() >= 2, 3_000)
            assert.strictEqual(sent(), 2)
          })
      )
    }).pipe(Effect.scoped), 30_000)

  it.effect("tells a refusal of each signal with what its pause loses: traces' and logs' records, a gauge's values meanwhile", () =>
    Effect.gen(function*() {
      const kept = warningsKept()
      const refusing = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })))
      )
      yield* Effect.gen(function*() {
        const client = yield* ExportClient.bounded(refusing)
        for (const signal of ["traces", "logs", "metrics"]) {
          yield* client.execute(HttpClientRequest.post(`http://127.0.0.1:4318/v1/${signal}`))
        }
      }).pipe(Effect.scoped, Effect.provide(kept.layer))
      assert.deepStrictEqual(kept.warnings, [refused(401, "traces"), refused(401, "logs"), refused(401, "metrics")])
    }))

  it.effect(
    "passes on, once, an answer the collector will not change, such as 401, whether or not its body ends",
    () =>
      Effect.gen(function*() {
        for (const stall of [false, true]) {
          const collector = yield* standIn(() => ({ status: 401, stall }))
          const { warnings } = yield* withTelemetry(
            collector,
            () =>
              Effect.gen(function*() {
                yield* spanBatches(1)
                yield* until(() => tracesSent(collector.received) >= 1)
                // The exporter, given the 401, stops exporting for a minute, so a batch meanwhile is not sent.
                yield* TestClock.adjust(ExportClient.attemptTimeout)
                yield* realWait(300)
                yield* spanBatches(1)
                yield* TestClock.adjust("30 seconds")
                yield* realWait(300)
                assert.strictEqual(tracesSent(collector.received), 1, `stall: ${stall}`)
                // After its minute, it exports again.
                yield* TestClock.adjust("1 minute")
                yield* spanBatches(1)
                yield* until(() => tracesSent(collector.received) >= 2, 3_000)
                assert.strictEqual(tracesSent(collector.received), 2, `stall: ${stall}`)
                // Its body too has its 10 s, so that the close cuts off no export.
                yield* TestClock.adjust(ExportClient.attemptTimeout)
                yield* realWait(300)
              })
          )
          // The refusal is told once, though two exports met it.
          assert.deepStrictEqual(warnings, [refused(401)], `stall: ${stall}`)
        }
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "tells, once, that the collector refuses the credentials it is sent, again when the status changes, and once that it takes exports again",
    () =>
      Effect.gen(function*() {
        let status = 401
        const collector = yield* standIn(() => ({ status }))
        const headers = Redacted.make(Telemetry.CollectorHeaders.make({ Authorization: "Bearer TOKENSECRET5521" }))
        const { lines, warnings } = yield* withTelemetry(
          collector,
          (told) =>
            Effect.gen(function*() {
              // Two batches meet the 401 a minute apart, as the exporter's pause after the first lets the second
              // through: one warning.
              yield* spanBatches(1)
              yield* until(() => tracesSent(collector.received) >= 1)
              yield* realWait(300)
              yield* TestClock.adjust("61 seconds")
              yield* spanBatches(1)
              yield* until(() => tracesSent(collector.received) >= 2, 3_000)
              yield* realWait(300)
              assert.deepStrictEqual(told(), [refused(401)])
              // A token renewed for the wrong tenant meets a 403: told, since the status changed.
              status = 403
              yield* TestClock.adjust("61 seconds")
              yield* spanBatches(1)
              yield* until(() => tracesSent(collector.received) >= 3, 3_000)
              yield* realWait(300)
              assert.deepStrictEqual(told(), [refused(401), refused(403)])
              // The credentials renewed, the next export is taken, and that is told once.
              status = 200
              yield* TestClock.adjust("61 seconds")
              yield* spanBatches(2)
              yield* until(() => spansTaken(collector.received) >= 2_000, 3_000)
              yield* realWait(300)
            }),
          { headers }
        )
        assert.deepStrictEqual(warnings, [refused(401), refused(403), takenAgainAfter(403)])
        // The collector got the credentials, and no warning's line, its annotations included, names them or it.
        assert.strictEqual(collector.received[0]?.authorization, "Bearer TOKENSECRET5521")
        assert.isNotEmpty(lines)
        for (const line of lines) {
          for (const named of ["Authorization", "authorization", "TOKENSECRET5521", "127.0.0.1"]) {
            assert.notInclude(line, named)
          }
        }
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "tells a redirect as a refusal, with its status, and sends nothing to where it points",
    () =>
      Effect.gen(function*() {
        const elsewhere = yield* standIn(() => ({ status: 200 }))
        const collector = yield* standIn(() => ({
          status: 307,
          headers: { location: `${elsewhere.endpoint}/v1/traces` }
        }))
        const { warnings } = yield* withTelemetry(collector, () =>
          Effect.gen(function*() {
            yield* spanBatches(1)
            yield* until(() => tracesSent(collector.received) >= 1, 3_000)
            yield* realWait(300)
          }))
        assert.strictEqual(tracesSent(collector.received), 1)
        assert.deepStrictEqual(warnings, [refused(307)])
        assert.deepStrictEqual(elsewhere.received, [])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect("counts a status past 599 as no answer, though its body ends", () =>
    Effect.gen(function*() {
      const collector = yield* standIn(() => ({ status: 600 }))
      const { warnings } = yield* withTelemetry(
        collector,
        () => throughRefusals(collector.received, ExportClient.attemptsPerExport)
      )
      // Sent as often as an answer that did not come, then dropped, which is told.
      assert.strictEqual(tracesSent(collector.received), ExportClient.attemptsPerExport)
      assert.strictEqual(warnings[0], notTaken)
      assert.notInclude(warnings.join("\n"), "600")
    }).pipe(Effect.scoped), 30_000)

  it.effect(
    "tells no recovery when an answer taken before a refusal ends its body after it",
    () =>
      Effect.gen(function*() {
        let answers = 0
        // The first export is taken, its body never ending; the second is refused.
        const collector = yield* standIn(() => answers++ === 0 ? { status: 200, stall: true } : { status: 401 })
        const { warnings } = yield* withTelemetry(
          collector,
          (told) =>
            Effect.gen(function*() {
              yield* spanBatches(1)
              yield* until(() => tracesSent(collector.received) >= 1, 3_000)
              yield* realWait(300)
              yield* spanBatches(1)
              yield* until(() => tracesSent(collector.received) >= 2, 3_000)
              yield* realWait(300)
              assert.deepStrictEqual(told(), [refused(401)])
              // The first answer's body has its 10 s and is taken as its head said: no export was taken since the 401.
              yield* TestClock.adjust(ExportClient.attemptTimeout)
              yield* realWait(300)
            })
        )
        assert.deepStrictEqual(warnings, [refused(401)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "tells a refusal the last export meets at the stop, whose body the stop does not wait for",
    () =>
      Effect.gen(function*() {
        const collector = yield* standIn(() => ({ status: 401, stall: true }))
        // Fewer spans than a batch, so the exporter sends them only as the telemetry stops.
        const { warnings } = yield* withTelemetry(collector, () => Effect.void.pipe(Effect.withSpan("last")))
        assert.strictEqual(tracesSent(collector.received), 1)
        // The stop cut off the export while its body was read: the refusal, and then that drop.
        assert.deepStrictEqual(warnings, [refused(401), stopsWith(1)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "drops, and says so, what the Engine records faster than a collector that answers takes it",
    () =>
      Effect.gen(function*() {
        let holding = true
        const collector = yield* standIn(() => ({ status: 200, held: holding }))
        const { warnings } = yield* withTelemetry(
          collector,
          () =>
            Effect.gen(function*() {
              // Three batches while the collector holds its answers to the first two: the third is dropped.
              yield* spanBatches(3)
              yield* until(() => tracesSent(collector.received) >= ExportClient.exportsAtOnce)
              yield* realWait(300)
              holding = false
              collector.release()
              yield* until(() => spansTaken(collector.received) >= 2_000)
              // A later batch finds room, and is taken.
              yield* spanBatches(1)
              yield* until(() => spansTaken(collector.received) >= 3_000)
              yield* realWait(200)
            })
        )
        assert.strictEqual(spansTaken(collector.received), 3_000)
        assert.deepStrictEqual(warnings, [dropsBegin, sentAgain(1)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "tells drops that begin within a minute of the last warning once the minute has passed",
    () =>
      Effect.gen(function*() {
        let down = true
        const collector = yield* standIn(() => down ? { status: 503 } : { status: 200 })
        const { warnings } = yield* withTelemetry(
          collector,
          (told) =>
            Effect.gen(function*() {
              // Refused four times and dropped, which is told; then taken, which is told too.
              yield* throughRefusals(collector.received, ExportClient.attemptsPerExport)
              down = false
              yield* spanBatches(1)
              yield* until(() => spansTaken(collector.received) >= 1_000)
              yield* realWait(200)
              // Refused again within the minute: counted, not told yet.
              down = true
              yield* throughRefusals(collector.received, ExportClient.attemptsPerExport)
              assert.strictEqual(told().length, 2)
              // Past the minute, the next drop is told, though the collector never took an export meanwhile.
              yield* TestClock.adjust("1 minute")
              yield* throughRefusals(collector.received, ExportClient.attemptsPerExport)
              // And once it takes one, both are counted in the line that says so.
              down = false
              yield* spanBatches(1)
              yield* until(() => spansTaken(collector.received) >= 2_000)
              yield* realWait(200)
            })
        )
        assert.deepStrictEqual(warnings, [notTaken, sentAgain(1), notTaken, sentAgain(2)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "tells a drop no warning told on the first export taken once the minute has passed",
    () =>
      Effect.gen(function*() {
        let holding = true
        const collector = yield* standIn(() => ({ status: 200, held: holding }))
        const { warnings } = yield* withTelemetry(
          collector,
          () =>
            Effect.gen(function*() {
              // A burst: two sent, one dropped and told; then taken, which is told too.
              for (let burst = 0; burst < 2; burst++) {
                yield* burstWithDrop(collector, (held) => {
                  holding = held
                }, burst)
              }
              // The second burst's drop came within the minute, so it is told by the first export taken after it.
              yield* TestClock.adjust("1 minute")
              yield* spanBatches(1)
              yield* until(() => spansTaken(collector.received) >= 5_000)
              yield* realWait(200)
            })
        )
        assert.deepStrictEqual(warnings, [dropsBegin, sentAgain(1), sentAgain(1)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "counts a stalled answer whose status no answer can be built with as one that did not come",
    () =>
      Effect.gen(function*() {
        const collector = yield* standIn(() => ({ status: 600, stall: true }))
        const { warnings } = yield* withTelemetry(
          collector,
          () =>
            Effect.gen(function*() {
              yield* throughRefusals(collector.received, ExportClient.attemptsPerExport)
              // The last attempt's body has its 10 s too.
              yield* TestClock.adjust(ExportClient.attemptTimeout)
              yield* realWait(300)
            })
        )
        assert.strictEqual(tracesSent(collector.received), ExportClient.attemptsPerExport)
        assert.deepStrictEqual(warnings, [notTaken, stopsWith(1)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect("tells, as the telemetry stops, the drops no line has told", () =>
    Effect.gen(function*() {
      let holding = true
      const collector = yield* standIn(() => ({ status: 200, held: holding }))
      const { warnings } = yield* withTelemetry(
        collector,
        () =>
          Effect.gen(function*() {
            // Two bursts within a minute, each with a drop: the second is counted, and the Engine then stops.
            for (let burst = 0; burst < 2; burst++) {
              yield* burstWithDrop(collector, (held) => {
                holding = held
              }, burst)
            }
          })
      )
      assert.deepStrictEqual(warnings, [
        dropsBegin,
        sentAgain(1),
        stopsWith(1)
      ])
    }).pipe(Effect.scoped), 30_000)

  it.live(
    "stops within seconds while the collector asks for a day's wait, and counts what it cut off",
    () =>
      Effect.gen(function*() {
        const collector = yield* standIn(() => ({ status: 503, headers: { "retry-after": "86400" } }))
        const kept = warningsKept()
        const started = Date.now()
        yield* Effect.gen(function*() {
          yield* spanBatches(3)
          yield* until(() => tracesSent(collector.received) >= ExportClient.exportsAtOnce)
          yield* realWait(200)
        }).pipe(Effect.provide(Layer.provideMerge(Telemetry.layer({ collector: collector.endpoint }), kept.layer)))
        assert.isBelow(Date.now() - started, 10_000)
        // The third batch was dropped, and the two being sent were cut off by the stop: all three are told.
        assert.deepStrictEqual(aboutTraces(kept.warnings), [dropsBegin, stopsWith(3)])
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect(
    "gives each telemetry Layer a bound of its own, even when one memo map builds both",
    () =>
      Effect.gen(function*() {
        let holding = true
        const first = yield* standIn(() => ({ status: 200, held: holding }))
        const second = yield* standIn(() => ({ status: 200 }))
        const memo = yield* Layer.makeMemoMap
        const scope = yield* Scope.make()
        const clock = clockMovingForClose()
        // The Layers close however the test ends, the clock moving for their last exports.
        const closed = Effect.gen(function*() {
          holding = false
          first.release()
          yield* clock.start
          yield* Scope.close(scope, Exit.void)
          yield* clock.stop
        })
        yield* Effect.gen(function*() {
          const toFirst = yield* Layer.buildWithMemoMap(memo, scope)(Telemetry.layer({ collector: first.endpoint }))
          const toSecond = yield* Layer.buildWithMemoMap(memo, scope)(Telemetry.layer({ collector: second.endpoint }))
          // Two batches being sent to the first collector take no room from the second's.
          yield* spanBatches(2).pipe(Effect.provide(toFirst))
          yield* until(() => tracesSent(first.received) >= ExportClient.exportsAtOnce)
          yield* spanBatches(1).pipe(Effect.provide(toSecond))
          yield* until(() => spansTaken(second.received) >= 1_000, 3_000)
          assert.strictEqual(spansTaken(second.received), 1_000)
        }).pipe(Effect.ensuring(closed))
      }).pipe(Effect.scoped),
    30_000
  )
})
