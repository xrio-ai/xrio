// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserMemory, Connection } from "@xrio/driver"
import { Duration, Effect, Schema } from "effect"

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

// Each default applies to a limit the settings leave out.
const defaultCheckIntervalMs = Effect.succeed(10_000)
const defaultAnswerTimeoutMs = Effect.succeed(Duration.toMillis(Connection.defaultTimeout))
const defaultSessionsPerBrowser = Effect.succeed(1_000)
const defaultMaxMemoryMiB = Effect.succeed(2_048)

/**
 * When the Session Pool replaces a browser: at once when it stops answering,
 * and, once its open Sessions end, after it has started a number of
 * Sessions or when it has grown past a memory size. A browser that serves
 * Fetches for weeks otherwise keeps growing: each Session leaves an empty
 * file where its storage was, in the browser's user data directory, which
 * only the browser's end removes. The memory limit guards against growth of
 * Chromium's own, which 1,200 Fetches did not show (`sessionsPerBrowser`).
 */
export const BrowserLimits = Schema.Struct({
  /** How often each browser is checked: every 10,000 ms by default. */
  checkIntervalMs: Milliseconds.pipe(Schema.withDecodingDefault(defaultCheckIntervalMs)),
  /**
   * How long a browser has to answer a check before it is taken to hang:
   * 30,000 ms by default, as long as any other command of the Engine's
   * waits. It is then replaced at once, and its open Sessions fail.
   */
  answerTimeoutMs: Milliseconds.pipe(Schema.withDecodingDefault(defaultAnswerTimeoutMs)),
  /**
   * How many Sessions a browser starts before new ones go to a
   * replacement: 1,000 by default. A Fetch leaves about two empty files, its
   * Session's and its Exit IP check's, so a browser holds about 2,000 at
   * most, and its replacement costs one launch per 1,000 Sessions. Measured
   * over 1,200 Fetches of public sites, eight at once, a browser's memory
   * outside its renderers did not grow, so the limit is for the files, and
   * for growth slower than that.
   */
  sessionsPerBrowser: Count.pipe(Schema.withDecodingDefault(defaultSessionsPerBrowser)),
  /**
   * The memory, in MiB, that a browser's processes except its renderers may
   * take together before new Sessions go to a replacement: 2,048 by
   * default, more than twice the most measured while it served Fetches of
   * public sites eight at once, 896 MiB, so that work alone does not pass
   * it. Its renderers hold its Sessions' pages and end with them, so they
   * tell how much work it has, not how far it has grown: in the same
   * Fetches they took up to 3.8 GiB more. Only on Linux, where the memory
   * can be read (`BrowserMemory.measurable`).
   */
  maxMemoryMiB: Count.pipe(Schema.withDecodingDefault(defaultMaxMemoryMiB))
})
export type BrowserLimits = typeof BrowserLimits.Type

/** The browser limits as settings give them, each one left out taking its default. */
export type BrowserLimitsSettings = typeof BrowserLimits.Encoded

/** The browser limits in the settings cannot be used. */
export class InvalidBrowserLimits extends Schema.TaggedError<InvalidBrowserLimits>()("InvalidBrowserLimits", {
  reason: Schema.String
}) {}

/** The limits the settings give, each one left out taking its default. */
export const decodeLimits = (
  settings: BrowserLimitsSettings = {}
): Effect.Effect<BrowserLimits, InvalidBrowserLimits> =>
  Schema.decodeEffect(BrowserLimits)(settings).pipe(
    Effect.mapError((error) => new InvalidBrowserLimits({ reason: error.message }))
  )

/** What a check of a browser found. */
export type Health =
  /** It answered, within its memory limit or with its memory unread. */
  | { readonly _tag: "Healthy" }
  /** It answered, and its processes except its renderers take more memory than the limit. */
  | { readonly _tag: "Grown"; readonly bytes: number }
  /** It did not answer within the time it has. */
  | { readonly _tag: "Unanswered" }
  /** Its connection has closed, which the Session Pool sees by itself. */
  | { readonly _tag: "Disconnected" }

/**
 * Whether a browser's process of `type`, as `SystemInfo.getProcessInfo`
 * names it, counts against its memory limit: every one except its
 * renderers (`BrowserLimits.maxMemoryMiB`).
 */
export const counts = (type: string): boolean => type !== "renderer"

/**
 * Checks the browser on `connection`: whether it answers within
 * `answerTimeoutMs`, and, if `memory` and where it can be read, whether it
 * has grown past `maxMemoryMiB`, reading only the processes that `counts`.
 * Its list of processes, which the memory is read from, must come within
 * `answerTimeoutMs` too. Memory that cannot be read, from that list, which
 * the browser may refuse, or from `/proc`, tells nothing of whether the
 * browser works, and leaves it healthy, with a debug log; the memory limit
 * then does not apply to that check.
 */
export const check = Effect.fn("BrowserHealth.check")(function*(
  connection: Connection.Connection,
  limits: BrowserLimits,
  memory: boolean
) {
  const timeout = Duration.millis(limits.answerTimeoutMs)
  const answer = yield* connection.send("Browser.getVersion", {}, { timeout }).pipe(
    Effect.as("answered" as const),
    Effect.catchTags({
      CdpTimeout: () => Effect.succeed("unanswered" as const),
      CdpConnectionClosed: () => Effect.succeed("disconnected" as const),
      // The browser answered, if only to refuse.
      CdpProtocolError: () => Effect.succeed("answered" as const)
    })
  )
  if (answer === "unanswered") return { _tag: "Unanswered" } satisfies Health
  if (answer === "disconnected") return { _tag: "Disconnected" } satisfies Health
  if (!memory || !BrowserMemory.measurable) return { _tag: "Healthy" } satisfies Health
  // The browser lists its processes as it answers any other command, so a
  // list that does not come in time is a hang too, found within the same
  // interval and timeout as one before the first command.
  return yield* BrowserMemory.processes(connection, timeout, counts).pipe(
    Effect.map((processes): Health => {
      const bytes = processes.reduce((total, process) => total + process.bytes, 0)
      return bytes > limits.maxMemoryMiB * 1024 * 1024 ? { _tag: "Grown", bytes } : { _tag: "Healthy" }
    }),
    Effect.catchTags({
      CdpTimeout: () => Effect.succeed<Health>({ _tag: "Unanswered" }),
      CdpConnectionClosed: () => Effect.succeed<Health>({ _tag: "Disconnected" })
    }),
    Effect.catch((error) =>
      Effect.as(Effect.logDebug("Could not read the browser's memory", error), { _tag: "Healthy" } satisfies Health)
    )
  )
})
