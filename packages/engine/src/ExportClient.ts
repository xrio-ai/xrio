// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Duration, Effect, Option, Result, Semaphore } from "effect"
import { Headers, HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"

// The HTTP client the telemetry's exporters send with, which bounds what an
// Engine holds while a collector does not take its exports.
//
// Effect's exporters retry an export the collector answers with a status it
// may take later, such as 503, three times, each after at least the wait the
// response's `Retry-After` names, however long, and send each batch of a
// thousand spans or log records from an export of its own. So a collector
// that answers `Retry-After: 86400` keeps every batch in memory for one to
// three days. One that takes a connection and never answers keeps each for
// about twenty minutes, since Node's `fetch` waits five minutes for an
// answer's head, and the exporter tries four times. One that sends a head and
// then its body a byte at a time keeps each for as long as it likes. In that
// time an Engine holds all it records.
//
// This client is the one seam Effect gives without a patch: the exporters
// take their client from the context. It sends at most `exportsAtOnce`
// exports of one signal at once, each at most `attemptsPerExport` times. An
// attempt waits at most `attemptTimeout` for the answer's head and as long
// again for its body, and between attempts the client waits the collector's
// `Retry-After`, at most `longestRetryAfter`, or a second without one. An
// export it cannot send now, since as many of its signal are being sent, or
// that runs out of attempts, is dropped, and the client answers it itself as
// taken, so that the exporter, which retries what the collector may take
// later, does not retry it and hold it again. A status the collector will not
// take later, such as 401, is passed on, for the exporter to stop exporting
// for a minute, as it does.
//
// An answer whose body does not end in time is read as its head says, with no
// body, so that a 429's `Retry-After` and a 401 still count; one whose status
// no answer can be built with, past 599, counts as an attempt the collector
// did not answer.
//
// So at most two exports of each signal are held while they are sent, each
// one batch, beside the batch the exporter is filling: about 3,000 spans,
// 3,000 log records, and two metrics snapshots, as the last export at
// shutdown may meet one being sent. Each export ends within four attempts of
// 10 s for the head and 10 s for the body, and three waits of at most 30 s.
// It also bounds what a slow collector takes: two exports of a signal every
// time it takes to answer one, so a collector that answers in 5 s takes at
// most 400 spans a second, and the rest is dropped. Answering a dropped
// metrics export as taken loses no count or timing as long as the collector
// takes a later snapshot of the same Layer, since the metrics are sent
// cumulative, each snapshot holding all counts and timings so far; a last
// snapshot dropped at the stop loses what it alone held. A dropped snapshot
// also loses a gauge's value at that moment, such as the Sessions open then.
// With delta temporality it would lose that snapshot's counts for good.
//
// A drop is told as a warning when drops of a signal begin, saying why, and
// once more when exports of it are sent again, with how many were dropped
// since the last such line, naming neither the collector nor any header. At
// most one warning that drops began is given for a signal in a minute, and
// after each, one line that exports are sent again. Drops no warning told,
// since they began within a minute of the last, are counted, and so is an
// export cut off while it is being sent, as the Engine stops. While the
// Engine runs, a count is told only by a later export of its signal: a
// warning on the first drop a minute after the last warning, or a line on the
// first export taken a minute after the last line that exports are sent
// again, whichever comes first. What is still counted when the client closes,
// as the Engine stops, is told by a last line then. An export the collector
// refuses with a status it will not change, such as 401 for credentials it
// does not take, is told too: once when that begins, or when the status it
// refuses with changes, naming the status and the signal and no collector or
// header, and once when the collector takes one of the signal again, since
// the exporter's own pause after it is logged only at `Debug`. Each is told
// as the answer's head comes, so that an earlier answer whose body ends late
// cannot read as the collector taking exports again, and a refusal at the
// stop, whose body the stop does not wait for, is still told.

/** How many exports of one signal, such as traces, the client sends at once. */
export const exportsAtOnce = 2

/** How many times the client sends one export before it drops it. */
export const attemptsPerExport = 4

/** How long an attempt waits for the answer's head, and again for its body, so that it ends. */
export const attemptTimeout = Duration.seconds(10)

/** The longest wait between two attempts that a collector's `Retry-After` can ask for. */
export const longestRetryAfter = Duration.seconds(30)

/** The wait between two attempts when the collector names none. */
const retryDelay = Duration.seconds(1)

/** How long after a warning that drops of a signal began another may be given. */
const warningInterval = Duration.minutes(1)

/** Why an export is dropped. */
type DropCause = "busy" | "not taken"

/** What the client keeps for each signal, by its path, such as `/v1/traces`. */
interface Signal {
  /** The last segment of its path, `traces`, `metrics` or `logs`, which the warnings name. */
  readonly name: string
  readonly sending: Semaphore.Semaphore
  /** The exports dropped since the last line that said exports are sent again. */
  dropped: number
  /** Whether a warning that drops began was given since that line. */
  told: boolean
  /** When the last warning that drops began was given, or none. */
  warnedAt: number | undefined
  /** When the last line that exports are sent again was given, or none. */
  reportedAt: number | undefined
  /**
   * The status the collector last refused an export of the signal with, one
   * it will not change, such as 401, which was told, when no answer since
   * took an export of it; or none.
   */
  refusedWith: number | undefined
}

/** Whether {@link warningInterval} has passed since `at`, or there was no `at`. */
const intervalPassed = (at: number | undefined, now: number) =>
  at === undefined || now - at >= Duration.toMillis(warningInterval)

/** The wait before the next attempt after `response`: its `Retry-After`, at most {@link longestRetryAfter}. */
const waitAfter = (response: HttpClientResponse.HttpClientResponse | undefined) =>
  Effect.gen(function*() {
    const header = response?.headers["retry-after"]
    const retryAfter = header === undefined ? undefined : Headers.parseRetryAfter(header)
    if (retryAfter === undefined || Result.isFailure(retryAfter)) return retryDelay
    const asked = Headers.retryAfterDelay(retryAfter.success, yield* Clock.currentTimeMillis)
    return Duration.min(asked, longestRetryAfter)
  })

/**
 * What the head of an answer says, read the same way everywhere: taken, for
 * a 2xx; to be sent again, for a status the collector may take later
 * (`HttpClient.isTransientResponse`); refused, for any other status, a
 * redirect, which is not followed, among them; or no answer, for a status
 * no `Response` can be built with, below 200 or past 599.
 */
const heard = (response: HttpClientResponse.HttpClientResponse): "taken" | "retried" | "refused" | "unanswered" => {
  const { status } = response
  if (status < 200 || status > 599) return "unanswered"
  if (HttpClient.isTransientResponse(response)) return "retried"
  return status < 300 ? "taken" : "refused"
}

/**
 * `response` with its body read, within {@link attemptTimeout}; or, when
 * the body does not end in time, the same answer as its head gives it, with
 * no body, so that its status and `Retry-After` still count and the
 * exporter's own read of it ends. The response keeps what it read, for the
 * exporter's read. One {@link heard} as no answer fails as an answer that
 * did not come in time, whether or not its body ends.
 */
const withBodyRead = (request: HttpClientRequest.HttpClientRequest, response: HttpClientResponse.HttpClientResponse) =>
  Effect.timeoutOption(Effect.ignore(response.arrayBuffer), attemptTimeout).pipe(
    Effect.flatMap((read) => {
      if (heard(response) === "unanswered") {
        return Effect.fail(new Cause.TimeoutError("The collector's answer has a status no answer can have"))
      }
      if (Option.isSome(read)) return Effect.succeed(response)
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: response.status, headers: response.headers }))
      )
    })
  )

/**
 * Sends `attempt`, an export's `request` of `signal`, at most
 * {@link attemptsPerExport} times, telling, as each head comes, a refusal or
 * the collector taking exports again ({@link tellHead}), each waiting at
 * most {@link attemptTimeout} for the answer's head and as long again for
 * its body: the collector's answer, unless it may take the export later; or
 * none, for an export the collector did not take. A
 * failure the collector cannot answer later, such as a URL that does not
 * parse, is passed on. The body is read here, since the exporter reads it
 * only once this client has answered, and a body that never ends would hold
 * the export past every bound.
 */
const sendWithRetries = <E, R>(
  signal: Signal,
  request: HttpClientRequest.HttpClientRequest,
  attempt: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>
) =>
  Effect.gen(function*() {
    const read = Effect.timeout(attempt, attemptTimeout).pipe(
      Effect.tap((response) => tellHead(signal, response)),
      Effect.flatMap((response) => withBodyRead(request, response))
    )
    for (let sent = 1;; sent++) {
      const outcome = yield* Effect.result(read)
      if (Result.isSuccess(outcome) && heard(outcome.success) !== "retried") {
        return Option.some(outcome.success)
      }
      if (Result.isFailure(outcome) && !Cause.isTimeoutError(outcome.failure)) {
        if (!HttpClient.isTransientError(outcome.failure)) return yield* Effect.fail(outcome.failure)
      }
      if (sent === attemptsPerExport) return Option.none<HttpClientResponse.HttpClientResponse>()
      yield* Effect.sleep(yield* waitAfter(Result.isSuccess(outcome) ? outcome.success : undefined))
    }
  })

/** The answer the client gives for an export it dropped, which the exporter reads as taken. */
const droppedAnswer = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))

/** The warning that drops of `signal` begin, for `cause`. */
const dropsBegin = (signal: Signal, cause: DropCause) =>
  cause === "busy"
    ? `An export of ${signal.name} is dropped, since ${exportsAtOnce} are already being sent to the collector, `
      + "which has not taken them yet, as is every export of it the Engine records faster than the collector "
      + "takes them"
    : `The collector did not take an export of ${signal.name}, which is dropped, `
      + "as is every export of it until the collector takes one again"

/**
 * Counts a drop of `signal`, for `cause`, and tells that drops began, once
 * since the last line that exports are sent again, and at most once in
 * {@link warningInterval}. The state is read and changed with no yield
 * between, so that two drops cannot both tell it.
 */
const countDrop = (signal: Signal, cause: DropCause) =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    signal.dropped += 1
    if (signal.told || !intervalPassed(signal.warnedAt, now)) return
    signal.told = true
    signal.warnedAt = now
    yield* Effect.logWarning(dropsBegin(signal, cause))
  })

/**
 * Tells, for an export of `signal` the collector took, that exports of it
 * are sent again, with how many were dropped since the last such line: when
 * drops were told since, or, at most once in {@link warningInterval}, when
 * any were dropped untold.
 */
const countTaken = (signal: Signal) =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const dropped = signal.dropped
    if (dropped === 0 || (!signal.told && !intervalPassed(signal.reportedAt, now))) return
    signal.dropped = 0
    signal.told = false
    signal.reportedAt = now
    yield* Effect.logWarning(
      `Exports of ${signal.name} are sent again: exports of it dropped since the last report: ${dropped}`
    )
  })

/**
 * Tells that the collector refuses the exports of `signal` with `status`,
 * one it will not change, such as 401 when it takes no credentials the
 * Engine sends: once, and again only when the status changes, as when a
 * token renewed for the wrong tenant meets a 403. The exporter then sends
 * nothing for a minute, and Effect logs that only at `Debug`. It names the
 * status and the signal, and no collector or header, and what the pause
 * loses ({@link lostInPause}). The state changes before the warning, with no
 * yield between, so that two refusals cannot both tell it.
 */
const tellRefused = (signal: Signal, status: number) =>
  Effect.suspend(() => {
    if (signal.refusedWith === status) return Effect.void
    signal.refusedWith = status
    return Effect.logWarning(
      `The collector refuses exports of ${signal.name} with ${status}, which sending again does not change: `
        + `exports of ${signal.name} then stop for a minute, ${lostInPause(signal.name)}`
    )
  })

/**
 * What a signal named `name` loses while its exporter pauses for a minute
 * after a refusal: a span or log record recorded meanwhile is dropped; the
 * metrics are read from their registry at each export, so their counters and
 * histograms, which are cumulative, keep their totals for the first export
 * after that minute, which a stop before then does not make, since the
 * exporter makes no last export at the close until it has started that
 * first one; of a gauge, only its value at that export is sent.
 */
const lostInPause = (name: string) =>
  name === "metrics"
    ? "and the counters and histograms keep their totals for the first export after that minute, which a stop "
      + "before then does not make; a gauge's values meanwhile, but its last, are lost"
    : "and what is recorded meanwhile is dropped"

/** Tells, once after a refusal was told, that the collector takes the exports of `signal` again. */
const tellTakenAgain = (signal: Signal) =>
  Effect.suspend(() => {
    const status = signal.refusedWith
    if (status === undefined) return Effect.void
    signal.refusedWith = undefined
    return Effect.logWarning(`The collector takes exports of ${signal.name} again, after refusing them with ${status}`)
  })

/**
 * Tells what the head of an answer to an export of `signal` says, as
 * {@link heard} reads it: that the collector takes exports of it again, or
 * that it refuses them. An answer to be sent again, or no answer, tells
 * neither.
 */
const tellHead = (signal: Signal, response: HttpClientResponse.HttpClientResponse) => {
  switch (heard(response)) {
    case "taken":
      return tellTakenAgain(signal)
    case "refused":
      return tellRefused(signal, response.status)
    default:
      return Effect.void
  }
}

/** Tells, as the client closes, the drops of `signal` counted since the last line that exports are sent again. */
const reportLeft = (signal: Signal) =>
  signal.dropped === 0
    ? Effect.void
    : Effect.logWarning(
      `Exports of ${signal.name} dropped since the last report, as the telemetry stops: ${signal.dropped}`
    )

/**
 * `client`, sending the telemetry's exports within the bounds above; when
 * the scope closes, it tells the drops still counted. Provided beneath the
 * exporters, it closes after them: by then an export they cut off at the
 * stop, while the client was sending it, is counted as dropped.
 */
export const bounded = <E, R>(client: HttpClient.HttpClient.With<E, R>) =>
  Effect.gen(function*() {
    const signals = new Map<string, Signal>()
    yield* Effect.addFinalizer(() => Effect.forEach(signals.values(), reportLeft, { discard: true }))
    return boundedWith(client, signals)
  })

/** `client`, sending within the bounds above, keeping each signal's state in `signals`. */
const boundedWith = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
  signals: Map<string, Signal>
): HttpClient.HttpClient.With<E, R> => {
  const signalOf = (request: HttpClientRequest.HttpClientRequest) => {
    // A URL that does not parse is named by no part of it, which could be the collector's.
    const path = URL.parse(request.url)?.pathname
    const key = path ?? ""
    const known = signals.get(key)
    if (known !== undefined) return known
    const made: Signal = {
      name: path?.split("/").at(-1) ?? "an unknown signal",
      sending: Semaphore.makeUnsafe(exportsAtOnce),
      dropped: 0,
      told: false,
      warnedAt: undefined,
      reportedAt: undefined,
      refusedWith: undefined
    }
    signals.set(key, made)
    return made
  }
  return HttpClient.transform(client, (attempt, request) =>
    Effect.gen(function*() {
      const signal = signalOf(request)
      // An export cut off while it is sent, as the exporters stop, is dropped: counted here, once.
      const sending = sendWithRetries(signal, request, attempt).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            signal.dropped += 1
          })
        )
      )
      const sent = yield* Semaphore.withPermitsIfAvailable(signal.sending, 1)(sending)
      const answer = Option.flatten(sent)
      if (Option.isSome(answer)) {
        if (heard(answer.value) === "taken") yield* countTaken(signal)
        return answer.value
      }
      yield* countDrop(signal, Option.isNone(sent) ? "busy" : "not taken")
      return droppedAnswer(request)
    }))
}
