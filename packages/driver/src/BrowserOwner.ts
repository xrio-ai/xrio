// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema, Stream } from "effect"

const Operation = Schema.Literals([
  "absoluteExecutable",
  "privateDescriptor",
  "nonblockingReport",
  "subreaper",
  "verifySubreaper",
  "processIdentityCapability",
  "childDiscoveryCapability",
  "forkBrowser",
  "openBrowserIdentity",
  "discoverChildren",
  "parseChildren",
  "childCapacity",
  "openChildIdentity",
  "signalChild",
  "nonterminalChild",
  "waitChildren",
  "readStopSignal",
  "pollControl",
  "readControl"
])

const Message = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("ready"),
    browserPid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))
  }),
  Schema.Struct({ event: Schema.Literal("retiring") }),
  Schema.Struct({ event: Schema.Literal("error"), operation: Operation, errno: Schema.Natural }),
  Schema.Struct({
    event: Schema.Literal("writersStopped"),
    browserStatus: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
    faulted: Schema.Boolean
  })
])

/** One validated message from the native Linux browser lifetime owner. */
export type Report = typeof Message.Type

/** The owner's report stream was malformed, truncated or outside its bound. */
export class BrowserOwnerReportError extends Schema.TaggedError<BrowserOwnerReportError>()("BrowserOwnerReportError", {
  reason: Schema.String
}) {}

/** The reports and terminal owner result do not establish successful completion. */
export class BrowserOwnerCompletionError extends Schema.TaggedError<BrowserOwnerCompletionError>()(
  "BrowserOwnerCompletionError",
  { reason: Schema.String }
) {}

const invalidSequence = () => new BrowserOwnerCompletionError({ reason: "The owner report sequence is invalid" })

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Message), { onExcessProperty: "error" })
const maximumFrameBytes = 1_024

/**
 * Reads newline-delimited reports with bounded buffering and strict UTF-8/Schema
 * validation. EOF inside a frame fails. This validates frames; the lifetime
 * owner must separately check their sequence and the helper's terminal status.
 */
export const readReports = Effect.fn("BrowserOwner.readReports")(function*<A, E1, R1, E2, R2>(
  bytes: Stream.Stream<Uint8Array, E1, R1>,
  consume: (report: Report) => Effect.Effect<A, E2, R2>
) {
  let pending: Array<number> = []
  yield* bytes.pipe(Stream.runForEach(
    Effect.fn("BrowserOwner.readChunk")(function*(chunk) {
      for (const byte of chunk) {
        if (byte === 10) {
          const text = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(pending)),
            catch: () => new BrowserOwnerReportError({ reason: "The report is not valid UTF-8" })
          })
          const report = yield* decode(text).pipe(
            Effect.mapError(() =>
              new BrowserOwnerReportError({ reason: "The report does not match the owner protocol" })
            )
          )
          pending = []
          yield* consume(report)
        } else {
          if (pending.length === maximumFrameBytes) {
            return yield* new BrowserOwnerReportError({ reason: "The report exceeds 1024 bytes" })
          }
          pending.push(byte)
        }
      }
      return yield* Effect.void
    })
  ))
  if (pending.length !== 0) {
    return yield* new BrowserOwnerReportError({ reason: "The report stream ends inside a frame" })
  }
  return yield* Effect.void
})

/**
 * Admit the native ancestry barrier from its private report stream and the
 * matching helper's terminal result. Browser failure remains a separate result.
 * `onReady` observes the validated initial PID; it does not establish CDP
 * readiness or completion. This does not launch an owner, retire writers or
 * authorize storage deletion.
 */
export const confirmCompletion = Effect.fn("BrowserOwner.confirmCompletion")(function*<E1, R1, E2, R2>(
  bytes: Stream.Stream<Uint8Array, E1, R1>,
  terminal: Effect.Effect<number, E2, R2>,
  onReady: (browserPid: number) => Effect.Effect<void> = () => Effect.void
) {
  const completion: {
    phase: "waiting" | "ready" | "retiring" | "complete"
    browserPid?: number
    browserStatus?: number
  } = { phase: "waiting" }
  yield* readReports(
    bytes,
    Effect.fn("BrowserOwner.admitReport")(function*(report) {
      switch (report.event) {
        case "ready":
          if (completion.phase !== "waiting") return yield* invalidSequence()
          completion.browserPid = report.browserPid
          completion.phase = "ready"
          yield* onReady(report.browserPid)
          break
        case "retiring":
          if (completion.phase !== "ready") return yield* invalidSequence()
          completion.phase = "retiring"
          break
        case "writersStopped":
          if (completion.phase !== "retiring") return yield* invalidSequence()
          if (report.faulted) {
            return yield* new BrowserOwnerCompletionError({ reason: "The owner reports faulted writer shutdown" })
          }
          completion.browserStatus = report.browserStatus
          completion.phase = "complete"
          break
        case "error":
          return yield* new BrowserOwnerCompletionError({
            reason: `The owner reports a fault in ${report.operation} (errno ${report.errno})`
          })
      }
      return yield* Effect.void
    })
  )
  const { browserPid, browserStatus } = completion
  if (browserPid === undefined || browserStatus === undefined) {
    return yield* new BrowserOwnerCompletionError({ reason: "The owner did not report complete writer shutdown" })
  }
  const exitCode = yield* terminal
  if (exitCode !== 0) {
    return yield* new BrowserOwnerCompletionError({
      reason: `The owner terminated without successful completion (exit ${exitCode})`
    })
  }
  return { browserPid, browserStatus }
})
