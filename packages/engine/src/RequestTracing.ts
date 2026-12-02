// SPDX-License-Identifier: AGPL-3.0-only
import { Array as Arr, Effect, Layer, References } from "effect"
import { debuglog } from "node:util"
import { isMainThread } from "node:worker_threads"

/**
 * Node's own trace category that records the HTTP requests the process
 * makes: each that gets an answer, with its target, path and query
 * included. Only this name turns it on: `node`, `node.*` and the categories
 * `--trace-events-enabled` turns on record no request.
 */
const httpCategory = "node.http"

/**
 * Node's own debugging sections of its HTTP and HTTPS clients: `http` writes
 * each connection's host and port, and `https` an HTTPS request's headers.
 */
const debugSections = ["http", "https"] as const

/** One of Node's own diagnostics that records the requests the process makes, by a fixed name. */
export type RequestRecorder = `trace category ${typeof httpCategory}` | `NODE_DEBUG ${typeof debugSections[number]}`

/**
 * What each diagnostic records of the requests the Engine makes, in fixed
 * words that name no value: the trace holds a request's path and query
 * and no header, and only `https`'s debugging writes headers.
 */
const records: { readonly [Recorder in RequestRecorder]: string } = {
  "trace category node.http":
    "the trace file holds the path and query of each request that gets an answer, a webhook URL's among them",
  "NODE_DEBUG http": "the process's standard error holds each connection's host and port",
  "NODE_DEBUG https":
    "the process's standard error holds each HTTPS request's headers, a webhook delivery's signature among them"
}

/** What is on, each with what it records. */
const eachRecords = (on: Arr.NonEmptyReadonlyArray<RequestRecorder>) =>
  on.map((recorder) => `${recorder} is on, so ${records[recorder]}`).join("; ")

/** What Node says of its own tracing and debugging in this process. */
export interface Diagnostics {
  /**
   * The trace categories on, separated by commas, as
   * `trace_events.getEnabledCategories` gives them, whether by the process's
   * arguments or by `NODE_OPTIONS`; none when tracing is off, or where Node
   * does not give them, as in a worker thread.
   */
  readonly traceCategories: string | undefined
  /** Whether `NODE_DEBUG` names a section, by Node's own reading of it (`util.debuglog`). */
  readonly debugEnabled: (section: string) => boolean
}

/**
 * Of Node's own tracing and debugging, what is on in `diagnostics` and
 * records the requests the process makes, each by a fixed name, so that
 * none holds a value of the process's settings.
 */
export const requestRecordersIn = (diagnostics: Diagnostics): ReadonlyArray<RequestRecorder> => [
  ...(diagnostics.traceCategories?.split(",").includes(httpCategory) === true
    ? [`trace category ${httpCategory}` as const]
    : []),
  ...debugSections.filter((section) => diagnostics.debugEnabled(section)).map((section) =>
    `NODE_DEBUG ${section}` as const
  )
]

/** The warning `warn` writes when Node's own tracing or debugging of requests is on: what is, and what each records. */
export const warning = (on: Arr.NonEmptyReadonlyArray<RequestRecorder>): string =>
  `Node's own tracing or debugging of requests is on: ${eachRecords(on)}`

/**
 * The one warning `warn` writes in a worker thread, also when nothing is on:
 * that the Engine cannot tell whether Node traces its requests, and whether
 * `NODE_DEBUG` names `http` or `https`, each with what it records.
 */
export const workerWarning = (on: ReadonlyArray<RequestRecorder>): string =>
  `In a worker thread the Engine cannot tell whether Node traces its requests, since Node gives a worker no API of its own for the process's trace categories; when the trace category ${httpCategory} is on, ${
    records[`trace category ${httpCategory}`]
  }. ${Arr.isReadonlyArrayNonEmpty(on) ? eachRecords(on) : "NODE_DEBUG names neither http nor https"}`

/**
 * Warns when Node's own tracing or debugging of requests is on in this
 * process: the trace category `node.http`, given by the process's arguments
 * or `NODE_OPTIONS`, or turned on by code in the process before the Engine
 * starts, which writes each request that gets an answer, with its target,
 * its query included, to the trace file; or `NODE_DEBUG` naming `http`,
 * which writes the host and port of each connection, or `https`, which
 * writes an HTTPS request's headers, a webhook delivery's signature among
 * them, to the process's standard error. Xrio never turns either on; nothing
 * the Engine sends can be kept from them, since Node records a request
 * inside its own HTTP client. The warning names which is on and what each
 * records, and no value of a request or a setting. It is written whatever
 * minimum level the logs are given, as with `xrio --log-level error`, so
 * that a level chosen for other lines does not hide it.
 *
 * In a worker thread Node gives no API of the worker's own for the trace
 * categories, which are the process's, and traces the worker's requests as
 * the process's; nor can the worker read them from its own options, which
 * whoever starts it may give apart from the process's. So there `warn`
 * writes one warning at each start, also when nothing is on
 * (`workerWarning`): that it cannot tell, erring to the side of warning,
 * and whether `NODE_DEBUG` is on, which is the thread's own, read by its
 * HTTP clients as by `util.debuglog`.
 */
export const warn = Effect.fn("RequestTracing.warn")(function*() {
  // None where Node does not give them, as when the module cannot be loaded.
  const traceCategories = isMainThread
    ? yield* Effect.tryPromise(() => import("node:trace_events")).pipe(
      Effect.map((traceEvents) => traceEvents.getEnabledCategories()),
      Effect.orElseSucceed(() => undefined)
    )
    : undefined
  const on = requestRecordersIn({ traceCategories, debugEnabled: (section) => debuglog(section).enabled })
  const message = isMainThread ? (Arr.isReadonlyArrayNonEmpty(on) ? warning(on) : undefined) : workerWarning(on)
  if (message === undefined) return
  yield* Effect.logWarning(message).pipe(
    Effect.annotateLogs(Arr.isReadonlyArrayNonEmpty(on) ? { on: on.join(", ") } : {}),
    Effect.provideService(References.MinimumLogLevel, "Warn")
  )
})

/** Warns, as the Engine starts, when Node's own tracing or debugging of requests is on: see `warn`. */
export const layer = Layer.effectDiscard(warn())
