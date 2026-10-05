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
