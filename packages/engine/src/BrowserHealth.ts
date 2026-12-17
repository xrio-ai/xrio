// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpBrowserError } from "@xrio-ai/driver"
import * as BrowserMemory from "@xrio-ai/driver/BrowserMemory"
import * as Connection from "@xrio-ai/driver/Connection"
import { Cause, Clock, Duration, Effect, Exit, Option, Schema } from "effect"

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
   * How long a browser, and then its network service, each have to answer a
   * check before it is taken to hang: 30,000 ms by default, as long as any
   * other command of the Engine's waits, and as long again each time it sent
   * a piece of a long message meanwhile, which its answer comes after (see
   * `check`). A browser taken to hang, or whose network service is, is
   * replaced at once, and its open Sessions fail.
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
   * Fetches they took up to 3.8 GiB more. Each process's memory is its
   * system's measure of it (`BrowserMemory.ProcessMemory`): on Linux, its
   * proportional set size, which the figures above are; on macOS, its
   * physical footprint; on Windows, its private bytes.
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
  /**
   * It answered, and its network service did not, within the same time: the
   * process that loads every Session's pages, which the browser's own
   * answers say nothing of.
   */
  | { readonly _tag: "NetworkServiceUnanswered" }
  /** Its connection has closed, which the Session Pool sees by itself. */
  | { readonly _tag: "Disconnected" }

/**
 * Whether a browser's process of `type`, as `SystemInfo.getProcessInfo`
 * names it, counts against its memory limit: every one except its
 * renderers (`BrowserLimits.maxMemoryMiB`).
 */
export const counts = (type: string): boolean => type !== "renderer"

/**
 * `ask`, given each time how long it may take, asked again each time it
 * timed out while some of a long message came, which its answer comes
 * after: so an answer a long message holds up has as long again once that
 * message has ended, however slowly it came. Its waiting is bounded twice:
 * it is not asked again once `longMessagesBound` bytes of long messages
 * have come since it was first asked, a count read as each ask ends, so
 * that the ask under way when the count passes it runs out its time; and
 * by `longMessagesTime`, or the first ask's own time when that is longer,
 * which no ask's own time runs past. So a browser
 * whose pipe stops reaches the next ask's deadline, and one that sends one
 * message without end, quickly or slowly, reaches a bound.
 */
const pastLongMessages = Effect.fn("BrowserHealth.pastLongMessages")(function*<A, E, R>(
  connection: Connection.Connection,
  timeout: Duration.Duration,
  ask: (timeout: Duration.Duration) => Effect.Effect<A, E, R>
) {
  const first = connection.longBytesReceived()
  // On the monotonic clock, which a step of the system's clock does not move;
  // never shorter than the first ask's own time, however long it is set.
  const until = (yield* Clock.monotonicTimeNanos) +
    Duration.toNanosUnsafe(Duration.max(longMessagesTime, timeout))
  for (;;) {
    const before = connection.longBytesReceived()
    const left = Duration.nanos(until - (yield* Clock.monotonicTimeNanos))
    const exit = yield* Effect.exit(ask(Duration.min(timeout, Duration.max(left, Duration.zero))))
    const timedOut = Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), isTimeout)
    const now = connection.longBytesReceived()
    const timeLeft = until - (yield* Clock.monotonicTimeNanos) > 0n
    if (!timedOut || now === before || now - first >= longMessagesBound || !timeLeft) return yield* exit
  }
})

/**
 * How much of long messages a health check asks again past, for an answer
 * they hold up, in bytes: once this many have come, it asks no more, though
 * the ask under way may see more before its time runs out. A bound on its
 * waiting, not on a message, which the pipe drains whatever its length.
 * Chrome sends no message near this long: its longest, the base64 of a body
 * read whole, ended the browser at 1 GiB of body, so more than this still
 * coming is a browser that does not answer.
 */
const longMessagesBound = 2 * 1024 * 1024 * 1024

/**
 * How long each command of a health check waits, at most, for an answer
 * long messages hold up, from its first ask: long enough for the longest
 * Chrome sends to come at a few MiB a second, far slower than its pipe
 * goes, and short enough that a browser that drips one without end is
 * found. Each command waits this long, or its first ask's own time when
 * that is longer. A check of a browser's memory sends three commands one
 * after the other, its version, its network service's cookies and then its
 * processes, each with that wait of its own, so such a check can wait up to
 * three times it: thirty minutes, or forty-five with a first ask of fifteen.
 */
const longMessagesTime = Duration.minutes(10)

/**
 * Asks the browser's network service, given how long it may take, for an
 * answer only it gives: the cookies of the browser's default context, which
 * no Session uses, so that the list is empty and asks the service for no
 * work. The browser's own process answers `Browser.getVersion` while its
 * network service, a process of its own on most systems, may not: one whose
 * thread stopped serving left every Session's page waiting, the Exit IP
 * check's among them, while the browser answered every check.
 */
const askNetworkService = (connection: Connection.Connection) => (within: Duration.Duration) =>
  connection.send("Storage.getCookies", {}, { timeout: within })

const isTimeout = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "CdpTimeout"

/**
 * Whether the browser answered `ask` within `timeout`, asked again past
 * long messages (`pastLongMessages`): `disconnected` once its connection
 * has closed.
 */
const answerOf = (
  connection: Connection.Connection,
  timeout: Duration.Duration,
  ask: (within: Duration.Duration) => Effect.Effect<unknown, CdpBrowserError>
) =>
  pastLongMessages(connection, timeout, ask).pipe(
    Effect.as("answered" as const),
    Effect.catchTags({
      CdpTimeout: () => Effect.succeed("unanswered" as const),
      CdpConnectionClosed: () => Effect.succeed("disconnected" as const),
      // The browser answered, if only to refuse, or at a length past reading.
      CdpProtocolError: () => Effect.succeed("answered" as const),
      CdpMessageTooLarge: () => Effect.succeed("answered" as const)
    })
  )

/**
 * How long the network service has to answer when a request's page got no
 * answer at all (`recheckNetworkService`): long enough for a service that
 * works, which answers in a few milliseconds even while it loads many
 * Sessions' pages, and short enough that a request it fails does not wait
 * much past its own time.
 */
export const networkServiceRecheck = Duration.seconds(5)

/**
 * Asks the browser's network service again, outside the periodic check, as
 * `check` does but within `networkServiceRecheck`: for a page that got no
 * answer at all, which a network service that stopped serving gives every
 * Session's page alike, so that the request can tell the browser's stall
 * from the site's silence. How long it waited is in whole milliseconds on
 * the monotonic clock, past long messages included.
 */
export const recheckNetworkService = Effect.fn("BrowserHealth.recheckNetworkService")(function*(
  connection: Connection.Connection
) {
  const [took, answer] = yield* Effect.timed(
    answerOf(connection, networkServiceRecheck, askNetworkService(connection))
  )
  return { answer, waitedMs: Math.round(Duration.toMillis(took)) }
})

/**
 * Checks the browser on `connection`: whether it answers within
 * `answerTimeoutMs`; whether its network service, which loads every
 * Session's pages, answers within it too (`askNetworkService`); and, given a
 * `memory` reader, whether it has grown past
 * `maxMemoryMiB`, reading only the processes that `counts`. Its list of
 * processes, which the memory is read from, must come within
 * `answerTimeoutMs` too. Each command is asked again, with as long again,
 * each time it timed out while the browser sent pieces of a long message,
 * which its answer comes after (`pastLongMessages`). Memory that cannot be
 * read, from that list, which the browser may refuse, or from the system,
 * tells nothing of whether the browser works, and leaves it healthy, with a
 * debug log; the memory limit then does not apply to that check.
 */
export const check = Effect.fn("BrowserHealth.check")(function*(
  connection: Connection.Connection,
  limits: BrowserLimits,
  memory: BrowserMemory.Reader | undefined
) {
  const timeout = Duration.millis(limits.answerTimeoutMs)
  const answer = yield* answerOf(
    connection,
    timeout,
    (within) => connection.send("Browser.getVersion", {}, { timeout: within })
  )
  if (answer === "unanswered") return { _tag: "Unanswered" } satisfies Health
  if (answer === "disconnected") return { _tag: "Disconnected" } satisfies Health
  const networkAnswer = yield* answerOf(connection, timeout, askNetworkService(connection))
  if (networkAnswer === "unanswered") return { _tag: "NetworkServiceUnanswered" } satisfies Health
  if (networkAnswer === "disconnected") return { _tag: "Disconnected" } satisfies Health
  if (memory === undefined) return { _tag: "Healthy" } satisfies Health
  // The browser lists its processes as it answers any other command, so a
  // list that does not come in time is a hang too, found within the same
  // interval and timeout as one before the first command.
  return yield* pastLongMessages(
    connection,
    timeout,
    (within) => BrowserMemory.processes(connection, within, counts, memory)
  )
    .pipe(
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

/**
 * `check`, and how long it waited in all, in whole milliseconds on the
 * monotonic clock: each ask again past long messages included, so more
 * than `answerTimeoutMs` when it asked again.
 */
export const checkTimed = Effect.fn("BrowserHealth.checkTimed")(function*(
  connection: Connection.Connection,
  limits: BrowserLimits,
  memory: BrowserMemory.Reader | undefined
) {
  const [took, health] = yield* Effect.timed(check(connection, limits, memory))
  return { health, waitedMs: Math.round(Duration.toMillis(took)) }
})

/** Why a browser is replaced that did not answer a check that waited `waitedMs` in all. */
export const unansweredReason = (waitedMs: number) => `did not answer in the ${waitedMs} ms its check waited`
