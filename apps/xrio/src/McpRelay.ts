// SPDX-License-Identifier: AGPL-3.0-only
import { TelemetryExport } from "@xrio-ai/engine"
import { Deferred, Effect, Exit, Fiber, FiberSet, Option, Result, Schema, Semaphore } from "effect"
import { ErrorType, maxRequestBodyBytes } from "xrio-contract"
import type { ToolName } from "./McpParts.ts"

/**
 * How many messages from standard input the relay has in flight at once: one
 * past them waits for one to end, so that a client that writes without end
 * makes the relay hold no more, while a `ping` or a `notifications/cancelled`
 * is not held behind one long `fetch`. A cancellation stops the request it
 * names before it waits for room, which that stop frees, so that it is not
 * held behind the requests in flight, the one it cancels among them. A stated
 * limit: a cancellation behind a line that waits for room waits with it,
 * since standard input is read in order and not while a line waits, so it
 * is read once a room frees; MCP gives cancellation as best effort.
 */
export const maxInFlight = 16

/**
 * How long the relay waits, at its end, for the messages in flight, before it
 * stops them; and how long it then waits for the session's `DELETE`.
 */
const endWaitMs = 10_000
const deleteWaitMs = 2_000

/** What the relay's end is told to wait for at most, but by default: for tests. */
interface EndWaits {
  /** How long the end waits for the messages in flight: `endWaitMs`, 10 s. */
  readonly endWaitMs?: number
  /** How long the end waits for the session's `DELETE`: `deleteWaitMs`, 2 s. */
  readonly deleteWaitMs?: number
}

/**
 * The longest line the relay reads from standard input, its line break and a
 * carriage return before it not counted: the REST API's bound of a request's
 * body, which the Engine's `/mcp` keeps too. A longer one is answered with a
 * JSON-RPC parse error, with no id, and not sent.
 */
const maxLineBytes = maxRequestBodyBytes

/**
 * The JSON-RPC error code of the relay's own errors, of the range JSON-RPC
 * leaves to a server: a message it could not send, or not send again, an
 * answer it could not read, or one that held no JSON-RPC message.
 */
export const relayErrorCode = -32001

/** The header of the Streamable HTTP transport that names a session, as Node gives it, in lower case. */
const mcpSessionHeader = "mcp-session-id"

/** The header that names the revision of a session's messages. */
const mcpRevisionHeader = "mcp-protocol-version"

/** What the Engine's `/mcp` answered one message with. */
export interface Answer {
  readonly status: number
  /** Its headers, each name in lower case. */
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly body: string
}

/**
 * The Engine could not be reached, or stopped answering: `mayHaveArrived` says whether
 * the message may have reached it, so that only one that cannot have is sent
 * again, since a tool's call, as a `batch`'s or a `crawl`'s, may not be run twice.
 */
export class EngineGone extends Schema.TaggedError<EngineGone>()("EngineGone", {
  /** Why, in words for the person who runs `xrio`. */
  reason: Schema.String,
  mayHaveArrived: Schema.Boolean
}) {}

/**
 * An Engine was found, and its check refused it, as `xrio mcp`'s refuses one
 * whose settings differ from the command's: nothing is sent to it.
 */
export class EngineRefused extends Schema.TaggedError<EngineRefused>()("EngineRefused", {
  /** Why, in words for the person who runs `xrio`, naming no setting's value. */
  reason: Schema.String,
  /** The type of the error the Engine refused with, where it answered with one, as `engine_outdated`. */
  type: Schema.optionalKey(ErrorType)
}) {}

/** An answer longer than the relay reads of one, which it stopped reading. */
export class AnswerTooLong extends Schema.TaggedError<AnswerTooLong>()("AnswerTooLong", {
  /** The bound, in bytes. */
  maxBytes: Schema.Number
}) {}

/** The relay has begun to end, so it sends nothing more: a message not yet sent is not sent. */
class Ending extends Schema.TaggedError<Ending>()("Ending", {}) {}

/** Standard output cannot be written, as once the client has closed its end of it. */
export class OutputClosed extends Schema.TaggedError<OutputClosed>()("OutputClosed", {
  reason: Schema.String
}) {}

/** How the relay reaches the Engine's `/mcp`, with its key. */
export interface Exchange {
  /** Sends `body` as a `POST`, with `headers` beside the key's and the transport's own. */
  readonly post: (
    body: string,
    headers: Readonly<Record<string, string>>
  ) => Effect.Effect<Answer, EngineGone | AnswerTooLong>
  /** Sends a `DELETE` with `headers`, beside the key's and the transport's own, as `post` sends a `POST`. */
  readonly delete: (headers: Readonly<Record<string, string>>) => Effect.Effect<Answer, EngineGone | AnswerTooLong>
  /**
   * Which Engine it reaches, so that an exchange made anew with the same
   * Engine is told for it; with none, an exchange is its own Engine.
   */
  readonly engine?: EngineIdentity
}

/**
 * An Engine, as an exchange reaches it: its process, the URL it listens at,
 * and the id of its instance, so that an Engine started again on the same
 * address with its process's id used again is told apart; an Engine whose
 * record gives no instance has the empty one.
 */
interface EngineIdentity {
  readonly pid: number
  readonly url: string
  readonly instance: string
}

/** Whether `one` and `other` reach the same Engine. */
export const sameEngine = (one: Exchange, other: Exchange) =>
  one === other ||
  (one.engine !== undefined && other.engine !== undefined && one.engine.pid === other.engine.pid &&
    one.engine.url === other.engine.url && one.engine.instance === other.engine.instance)

/** What the relay needs: a way to reach the Engine, found or started, and to write a line to standard output. */
export interface RelayOptions extends EndWaits {
  readonly connect: Effect.Effect<Exchange, EngineGone | EngineRefused>
  readonly write: (line: string) => Effect.Effect<void, OutputClosed>
}

/**
 * One line of standard input, or the mark of one past `maxLineBytes`
 * (`TooLong`) or of one that is not UTF-8 (`NotText`), neither of which is
 * kept.
 */
export type ReadLine =
  | { readonly _tag: "Line"; readonly line: string }
  | { readonly _tag: "TooLong" }
  | { readonly _tag: "NotText" }

/**
 * All the relay reads of a message, the one list of it: its JSON-RPC
 * version, its method, its id and its params, of which it reads the name of
 * the tool a call names, whether the call's arguments hold `actions`, and a
 * cancellation's `requestId`, `reason` and `_meta`, so that only a valid one
 * stops a valid request. The version, the method and the params are read as
 * any value and narrowed where they are used, so that a request whose params
 * are not what a tool takes keeps its id, under which the relay answers it.
 */
const Envelope = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.Unknown),
  method: Schema.optionalKey(Schema.Unknown),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Null])),
  params: Schema.optionalKey(Schema.Unknown)
})

/** Whether `value` is a JSON object. */
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The name of the tool a message calls, when its params name one as text. */
const toolOf = (envelope: typeof Envelope.Type | undefined) =>
  isObject(envelope?.params) && typeof envelope.params["name"] === "string" ? envelope.params["name"] : undefined

/**
 * The id of the request a `notifications/cancelled` names, as a key of the
 * requests in flight (`idKey`), when the message is a valid one: JSON-RPC
 * 2.0, a notification with no id, its `requestId` a string or a finite
 * number, its `reason`, if it gives one, a string, and its `_meta`, if it
 * gives one, an object. Any other message of that method stops nothing, and
 * is the transport's to answer.
 */
const cancelledOf = (envelope: typeof Envelope.Type | undefined) => {
  if (
    envelope?.method !== "notifications/cancelled" || envelope.jsonrpc !== "2.0" || envelope.id !== undefined ||
    !isObject(envelope.params)
  ) {
    return undefined
  }
  const { requestId, reason, _meta } = envelope.params
  if (reason !== undefined && typeof reason !== "string") return undefined
  if (_meta !== undefined && !isObject(_meta)) return undefined
  // A number of JSON's past a double's range, as `1e400`, reads as Infinity, which the transport refuses.
  return typeof requestId === "string" || (typeof requestId === "number" && Number.isFinite(requestId))
    ? idKey(requestId)
    : undefined
}

/**
 * The key (`idKey`) under which a message can be cancelled, when its
 * envelope is a request's, other than the `initialize`'s: JSON-RPC 2.0, its
 * method text, its id a string or a number, and its params an object, or
 * none, `null` among them, which the transport takes for none. A response of
 * the client's, the `initialize`, which MCP's cancellation leaves out, and a
 * message whose envelope the transport refuses under its id, with no
 * `jsonrpc` (`-32600`) or params of another kind (`-32602`, or `-32601` for
 * a method it does not know), are not stopped by any cancellation, so that
 * the transport's error is written.
 *
 * A stated limit: a request the transport refuses for its method (`-32601`),
 * or for an object of params its method does not take (`-32602`), can still
 * be stopped, and its error is then not written. The relay keeps no copy of
 * the transport's methods and the params each takes, which would have to be
 * kept in step with the library's, and MCP asks that a cancelled request get
 * no response.
 */
const cancellableOf = (envelope: typeof Envelope.Type | undefined) => {
  if (envelope?.jsonrpc !== "2.0" || typeof envelope.method !== "string" || envelope.method === "initialize") {
    return undefined
  }
  const { id, params } = envelope
  if (params !== undefined && params !== null && !isObject(params)) return undefined
  return typeof id === "string" || typeof id === "number" ? idKey(id) : undefined
}

/**
 * Whether a message is the client's `notifications/initialized`: JSON-RPC
 * 2.0, that method, and no id. A message of that method with an id is a
 * request, which the transport answers under its id, and is relayed as one:
 * not kept for a reopening, nor left unsent as one a reopening sent.
 */
const isInitializedNotification = (envelope: typeof Envelope.Type | undefined) =>
  envelope?.jsonrpc === "2.0" && envelope.method === "notifications/initialized" && envelope.id === undefined

/** A request's id as a key: a string id and a number id of the same text are two requests. */
const idKey = (id: string | number) => `${typeof id}:${id}`

/** Whether a message's arguments, an object, hold `actions`. */
const actsOn = (envelope: typeof Envelope.Type) =>
  isObject(envelope.params) && isObject(envelope.params["arguments"]) &&
  envelope.params["arguments"]["actions"] !== undefined

/** The server's tool a message calls, by the name its params give, or none for any other name, a caller's text. */
const serverToolOf = (envelope: typeof Envelope.Type | undefined): ToolName | undefined => {
  const tool = toolOf(envelope)
  return TelemetryExport.mcpToolNames.find((name) => name === tool)
}

/**
 * The tools whose every call is safe to run twice: `search`, which reads
 * results pages, `map`, which reads sitemaps and pages for their links, and
 * `job`, whose reads and cancelling come to the same when run twice. Typed by
 * the server's tool names (`ToolName`), so that a name taken out of them does
 * not compile, and the tools the server lists are typed by the same names.
 */
const repeatable: ReadonlySet<ToolName> = new Set<ToolName>(["search", "map", "job"])

/** The tools whose call starts a job, which a call run twice would start twice. */
const startsJob: ReadonlySet<ToolName> = new Set<ToolName>(["batch", "crawl"])

/**
 * Whether a tool's call is safe to run twice, so that the relay sends it
 * again after the transport's `404` for an MCP session it no longer has,
 * when that `404` came from the Engine that opened the session, which may
 * have given it after the call reached the tool; a call whose `404` came from
 * another Engine, which cannot have had it, is sent again whatever its tool.
 * Safe to run twice: the `repeatable` tools, and `fetch` with no `actions`,
 * which reads pages and does nothing on them. Any other, `batch` and `crawl`,
 * whose call starts a job (`startsJob`), `fetch` with actions, which can
 * click and type on a page, and a tool the relay does not know, may have
 * run, and is not sent again.
 */
const safeToRepeat = (envelope: typeof Envelope.Type) => {
  const tool = serverToolOf(envelope)
  return tool !== undefined && (repeatable.has(tool) || (tool === "fetch" && !actsOn(envelope)))
}
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope))

/** Text as JSON, of any value. */
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** A JSON-RPC message, as the relay writes one: an object of JSON-RPC 2.0. */
const isJsonRpc = Schema.is(Schema.Struct({ jsonrpc: Schema.Literal("2.0") }))

/** A JSON-RPC error's message, as a refusal of the Engine's gives one in its body. */
const decodeErrorMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))
)

/** `text` as one line of a JSON-RPC message, or none when it is not one. */
const jsonRpcLine = (text: string): string | undefined =>
  Option.getOrUndefined(
    Option.map(Option.filter(decodeJson(text), (value) => !Array.isArray(value) && isJsonRpc(value)), (value) =>
      JSON.stringify(value))
  )

/** Whether `answer` is a stream of server-sent events. */
const isEventStream = (answer: Answer) => answer.headers["content-type"]?.startsWith("text/event-stream") === true

/**
 * The JSON-RPC messages an answer holds, each as one line: its body as JSON,
 * or each event's data of a stream of server-sent events, which the
 * transport writes one message an event; none for a `202`, an empty body, or
 * a body that is no JSON-RPC message, as the Engine's refusal of a key in the
 * contract's error shape.
 */
export const messagesOf = (answer: Answer): ReadonlyArray<string> => {
  if (answer.body.trim() === "") return []
  if (isEventStream(answer)) {
    return answer.body.split("\n")
      .filter((line) => line.startsWith("data:"))
      .flatMap((line) => {
        const message = jsonRpcLine(line.slice("data:".length))
        return message === undefined ? [] : [message]
      })
  }
  const message = jsonRpcLine(answer.body)
  return message === undefined ? [] : [message]
}

/**
 * The key (`idKey`) the answer to a message comes under, when the message is
 * a request: its method text, and its id a string or a number, which the
 * transport answers under, its refusal of the request too; none for a
 * notification, a response of the client's, or a line that is no request.
 */
const requestOf = (envelope: typeof Envelope.Type | undefined) =>
  typeof envelope?.method === "string" && (typeof envelope.id === "string" || typeof envelope.id === "number")
    ? idKey(envelope.id)
    : undefined

/**
 * A JSON-RPC response: its id, and either its `result`, any value, or its
 * `error`, an object with an integer `code` and a text `message`, never both
 * and never neither.
 */
const JsonRpcResponse = Schema.Union([
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Union([Schema.String, Schema.Number]),
    result: Schema.Unknown,
    error: Schema.optionalKey(Schema.Never)
  }),
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Union([Schema.String, Schema.Number]),
    error: Schema.Struct({ code: Schema.Int, message: Schema.String }),
    result: Schema.optionalKey(Schema.Never)
  })
])

/**
 * What the Engine's MCP server answers a message with, read once, whole: a
 * request's answer, `200` whose body is one JSON-RPC response; or a
 * notification's or a response's of the client's, `202` with no body at all,
 * not even a space. The Engine's tools send no message before their result,
 * so its server answers a request with its response alone, but for a request
 * cancelled whole, which it answers with an empty stream of server-sent
 * events: that answer lets the Engine go, and costs a finding.
 */
const ServerAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal(200), body: Schema.fromJsonString(JsonRpcResponse) }),
  Schema.Struct({ status: Schema.Literal(202), body: Schema.Literal("") })
])
const decodeServerAnswer = Schema.decodeUnknownOption(ServerAnswer)

/**
 * Whether `answer`, to a `POST` of a message whose answer comes under the key
 * `request` (`requestOf`), or none, is the Engine's own to that message, by
 * its one reading (`ServerAnswer`): the one kind of ending of a send after
 * which the relay keeps the Engine that gave it. To a request: the `200` of
 * a response under the request's id. To any other message: the `202`. The
 * relay tells its Engine's answer by its status and that reading of its
 * body, and judges nothing else of it: what tells an Engine is the check a
 * finding makes. Every other ending of a send lets the Engine go, so that the
 * next message waits for a finding: any other answer, as a `202` to a
 * request, a response under another id, a stream of server-sent events, and
 * the Engine's own refusals, a `401` for a key it does not take, which an
 * Engine started again with a new key gives, the transport's `404` for a
 * session it does not have, and the `503` of an `initialize` with every
 * session in use; a failure, as the Engine gone, or an answer too long to
 * read; and a send stopped before its answer, as by a cancellation. Letting
 * go of an Engine that is still the one checked costs a finding before the
 * next message, and nothing more. The one stop that lets nothing go is the
 * relay's own end's, which says nothing of the Engine, and after which only
 * the sessions' ends are sent, to the Engine held: so that a stop of a
 * message in flight does not keep the session's end from it.
 */
const keepsAfterPost = (request: string | undefined) => (answer: Answer) =>
  Option.exists(
    decodeServerAnswer(answer),
    (read) => read.status === 200 ? idKey(read.body.id) === request : request === undefined
  )

/**
 * Whether `answer` to a session's `DELETE` keeps the Engine that gave it, as
 * `keepsAfterPost` says of a `POST`'s: the transport's `204`, the session
 * ended. A `DELETE` with no answer within its wait fails, and lets it go.
 */
const keepsAfterDelete = (answer: Answer) => answer.status === 204

/** What an answer that holds no JSON-RPC message says of why, for a request's error. */
const refusalOf = (answer: Answer) =>
  Option.getOrUndefined(decodeErrorMessage(answer.body))?.error.message ?? `The Engine answered ${answer.status}`

/** A JSON-RPC error under `id`, as one line. */
const errorLine = (id: string | number | null, code: number, message: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })

/** The answer a line past `maxLineBytes` gets: JSON-RPC's parse error, with no id, since the line was not read. */
export const tooLongLine = errorLine(
  null,
  -32700,
  `The message is longer than the ${maxLineBytes} bytes xrio reads of one, and was not sent`
)

/**
 * The answer a line that is not UTF-8 gets: JSON-RPC's parse error, with no
 * id, since MCP's stdio transport takes UTF-8 alone and the line was not read.
 */
export const notTextLine = errorLine(null, -32700, "The message is not UTF-8 text, and was not sent")

/**
 * The MCP session the relay holds with the Engine: its id and revision, as
 * the `initialize`'s answer gave them, and the exchange with the Engine that
 * gave it.
 */
interface McpSession {
  readonly id: string
  readonly revision: string
  readonly openedOn: Exchange
}

/** The MCP session an answer to an `initialize`, by the exchange `by`, gives, when it gives one. */
const mcpSessionOf = ({ answer, by }: Answered): McpSession | undefined => {
  const id = answer.headers[mcpSessionHeader]
  const revision = answer.headers[mcpRevisionHeader]
  return answer.status < 300 && id !== undefined && revision !== undefined ? { id, revision, openedOn: by } : undefined
}

/** An answer, and the exchange it came by. */
interface Answered {
  readonly answer: Answer
  readonly by: Exchange
}

/** Whether `answer` is the transport's own to a session it does not have: `404` with no body. */
const mcpSessionGone = (answer: Answer) => answer.status === 404 && answer.body.trim() === ""

/** Whether the MCP session could be opened again, or why not. */
type Reopened = { readonly _tag: "Open" } | { readonly _tag: "Refused"; readonly message: string }

/** Why a message could not be relayed, in words for the client and the person who runs `xrio`. */
const problemMessage = (problem: EngineGone | EngineRefused | AnswerTooLong | Ending) =>
  problem._tag === "Ending"
    ? "xrio mcp is ending, so it sends nothing more"
    : problem._tag === "EngineRefused"
    ? problem.reason
    : problem._tag === "AnswerTooLong"
    ? `The Engine's answer is longer than the ${problem.maxBytes} bytes xrio mcp reads of one: ask for less of it `
      + "at once, as fewer pages or no Screenshots"
    : problem.mayHaveArrived
    ? `The Engine stopped answering after the message reached it, which xrio mcp does not send again: ${problem.reason}`
    : `The Engine could not be reached: ${problem.reason}`

/**
 * The relay of `xrio mcp`: each message an MCP client writes to standard
 * input, one a line, sent to the Engine's `/mcp` as one `POST`, and each
 * JSON-RPC message of the answer written to standard output as a line of its
 * own, so that standard output carries the protocol's messages alone. The
 * relay reads no more of a message than `Envelope` decodes, narrowed where
 * it is used, and changes none.
 *
 * It holds the MCP session the client's `initialize` opened: its id and
 * revision, sent with every later message, and the `initialize` and
 * `notifications/initialized` the client sent, as they came. When the Engine
 * answers a request of the session with the transport's `404` for a session
 * it does not have, as one restarted without it, the relay finds the Engine
 * again (`connect`), since it may be another, and opens the session again on
 * it with those two messages and sends the request again, once: the
 * client, which sees no HTTP session, cannot. Requests that find it gone
 * together, or come while it is opened again, wait for that one reopening;
 * one that could not open it, its `notifications/initialized` refused
 * among the ways, gives each its refusal, and the next request tries again.
 * A session the client's own `initialize` opens meanwhile is the one kept,
 * and the reopening's is ended. Every `initialize` of the client's, its first
 * among them, finds the Engine again first too, since the Engine found when
 * the relay started may have been replaced on its address before the client
 * sent it. The relay sends only to an Engine it has checked since it last found
 * it, and holds it on only after a send to it that ended in one of the
 * transport's own answers to the message sent (`keepsAfterPost`,
 * `keepsAfterDelete`), and when a send ends interrupted once the relay has
 * begun to end, which says nothing of the Engine, so that the session's end
 * still goes to the Engine held. Every other ending of a send, of a
 * session's end too, as a failure, an answer too long to read, a stop, or
 * any other answer, a request's answer under another id, the transport's
 * `404` and the Engine's `401` among them, lets it go, until a finding
 * succeeds: meanwhile every message waits for the finding, and a session's
 * end is not sent. A session's end goes only to the Engine held, so a
 * session opened on an Engine found before is left to end once that Engine
 * finds it idle, or with it. An Engine the check refused (`EngineRefused`)
 * is sent nothing: each request gets the refusal. What no check closes is
 * the time between a check and its use: the requests already sent on the
 * exchange with an Engine that was then replaced, up to `maxInFlight`,
 * reach the replacement before an answer that does not keep it tells the
 * relay. Whether a call not safe to run twice may
 * have run is read from the Engine that answered it: one that opened the
 * session may have run it, another cannot have. Once the relay has begun to
 * end, nothing more is sent: no reopening's message, no request again, and
 * no reconnect; but a client's `initialize` whose finding began before the
 * end is sent once that finding gives the Engine, as it would have been had
 * it not waited for one. A valid `notifications/cancelled` (`cancelledOf`)
 * of a valid request still in flight (`cancellableOf`), other than the
 * `initialize`, stops that request, aborting its `POST`, before the
 * cancellation waits for room among those in flight, and so before it is
 * sent: each message goes on a connection of its own, so the cancellation
 * could otherwise reach the Engine first. A reopening or a reconnect that the request began runs on in
 * a fiber of the relay's own, for the others that wait on it.
 *
 * When the Engine cannot be reached before a message is sent, it is found or
 * started again (`connect`), once for every request that found it gone
 * together, and the message is sent again. A message whose connection failed
 * after it may have reached the Engine is not sent again: its request gets a
 * JSON-RPC error under its id, as does one the relay could not send, or that
 * was refused, with a status of 300 or more, in an answer that held no
 * JSON-RPC message, as the Engine's refusal of its key.
 */
export const make = Effect.fn("McpRelay.make")(function*(options: RelayOptions) {
  // The exchange with the Engine last found and checked, or none while a finding is under way or after one failed, as
  // when the check refuses the Engine found: the address may then reach that Engine, so nothing is sent until a finding
  // succeeds.
  let exchange: Exchange | undefined = yield* options.connect
  let mcpSession: McpSession | undefined
  // The client's own `initialize`, the key its answer comes under (`requestOf`), and its
  // `notifications/initialized`, as they came, for a reopening.
  let opening:
    | { readonly initialize: string; readonly request: string | undefined; readonly initialized: string | undefined }
    | undefined
  let reopening: Deferred.Deferred<Reopened> | undefined
  // The session a reopening sent the client's `notifications/initialized` on, so that it is not sent there again.
  let initializedOn: McpSession | undefined
  let connecting: Deferred.Deferred<Exchange, EngineGone | EngineRefused> | undefined
  // Set once the relay ends, so that nothing opens a session or is sent after its DELETE.
  let ended = false
  // How many sessions the client's own `initialize` has opened, so that a reopening the client overtook gives way.
  let clientOpenings = 0
  // The client's own `initialize` while it is answered, which the client's other messages wait for.
  let initializing: Deferred.Deferred<void> | undefined
  // The requests in flight, by their ids (`idKey`), so that a cancellation of one stops it.
  const pending = new Map<string, Fiber.Fiber<unknown, unknown>>()
  const closed = yield* Deferred.make<void, OutputClosed>()
  const fibers = yield* FiberSet.make<void>()
  const writing = yield* Semaphore.make(1)
  const inFlight = yield* Semaphore.make(maxInFlight)
  const write = (line: string) => writing.withPermit(options.write(line))
  const headersOf = (held: McpSession | undefined): Record<string, string> =>
    held === undefined ? {} : { [mcpSessionHeader]: held.id, [mcpRevisionHeader]: held.revision }

  // Finds or starts the Engine again, once for every request that found it gone together.
  const reconnect = Effect.fn("McpRelay.reconnect")(function*(gone: Exchange | undefined) {
    if (exchange !== undefined && exchange !== gone) return exchange
    if (connecting !== undefined) return yield* Deferred.await(connecting)
    const done = Deferred.makeUnsafe<Exchange, EngineGone | EngineRefused>()
    connecting = done
    // The Engine held is gone, or may have been replaced: none is held while the next is found and checked, so that
    // every message, `post`'s among them, waits for the finding, and a session's end is not sent meanwhile.
    exchange = undefined
    // In a fiber of the relay's own, not of the request that found the Engine gone first: so that a cancellation of
    // that request, which stops it, does not stop the finding for the others that wait on it. Its span is its own,
    // so that a trace shows the finding whole, however that request ended.
    yield* FiberSet.run(
      fibers,
      options.connect.pipe(
        Effect.withSpan("McpRelay.connecting"),
        Effect.tap((found) => Effect.sync(() => exchange = found)),
        Effect.onExit((exit) => Effect.sync(() => Deferred.doneUnsafe(done, exit))),
        Effect.ensuring(Effect.sync(() => connecting = undefined)),
        Effect.ignore
      )
    )
    return yield* Deferred.await(done)
  })

  // Holds `via` no more, if it still is held: the Engine it reaches may have stopped, and another taken its address,
  // so the next message waits for a finding.
  const letGo = (via: Exchange) =>
    Effect.sync(() => {
      if (exchange === via) exchange = undefined
    })

  // `sent`, a message sent on an exchange with the Engine `on` reaches, after which `on` is held only when the send
  // ended in an answer that `keeps`; a stop by the relay's own end lets nothing go.
  const keptOn = (on: Exchange, keeps: (answer: Answer) => boolean) => <E>(sent: Effect.Effect<Answer, E>) =>
    Effect.onExit(
      sent,
      (exit) =>
        (Exit.isSuccess(exit) && keeps(exit.value)) || (ended && Exit.hasInterrupts(exit)) ? Effect.void : letGo(on)
    )

  // Sends `line`, whose answer comes under the key `request` when it is a request (`requestOf`), on `via`, giving the
  // answer with the exchange it came by, and holds `via` on only when that answer keeps it (`keepsAfterPost`). The
  // line itself is not sent again here, since it may have arrived.
  const sendOn = Effect.fn("McpRelay.sendOn")(
    function*(via: Exchange, line: string, headers: Record<string, string>, request: string | undefined) {
      const answer = yield* via.post(line, headers).pipe(keptOn(via, keepsAfterPost(request)))
      return { answer, by: via } satisfies Answered
    }
  )

  // Sends `line` on `tried`, and once more, to an Engine found or started again, when it could not be sent at all;
  // gives the answer with the exchange it came by. Once the relay has begun to end, it neither finds the Engine
  // again nor sends the line again.
  const postOn = Effect.fn("McpRelay.postOn")(
    function*(tried: Exchange, line: string, headers: Record<string, string>, request: string | undefined) {
      return yield* sendOn(tried, line, headers, request).pipe(
        Effect.catchIf(
          (problem): problem is EngineGone => problem._tag === "EngineGone" && !problem.mayHaveArrived,
          (problem) =>
            ended ? Effect.fail(problem) : reconnect(tried).pipe(
              Effect.flatMap((found): Effect.Effect<Answered, EngineGone | EngineRefused | AnswerTooLong | Ending> =>
                ended ? Effect.fail(new Ending()) : sendOn(found, line, headers, request)
              )
            )
        )
      )
    }
  )

  // Sends `line` to the Engine held, as `postOn` does.
  // Once the relay has begun to end it sends nothing more, here, the place every message but a client's `initialize`
  // is sent from: no message not yet sent, none again to an Engine found again, and no Engine found again.
  const post = Effect.fn("McpRelay.post")(
    function*(line: string, headers: Record<string, string>, request: string | undefined) {
      if (ended) return yield* new Ending()
      // While a finding is under way, or after one failed, no Engine is held: this waits for that finding, or makes
      // one, and sends only to the Engine it checked.
      const tried = exchange ?? (yield* reconnect(undefined))
      if (ended) return yield* new Ending()
      return yield* postOn(tried, line, headers, request)
    }
  )

  // Ends `held` on the Engine that opened it, waiting up to `deleteWaitMs`, when that Engine is the one held.
  // Otherwise nothing is sent: while none is held, the session's address may reach an Engine not checked, or one the
  // check refused; and an Engine found before the one held may since have left its address to another. A session
  // left so ends once its Engine finds it idle, or with its Engine. However the `DELETE` ends, the session is taken
  // as ended, and the `DELETE` is not sent again; the Engine is held on only when its answer keeps it
  // (`keepsAfterDelete`), as for a `POST`. One with no answer within its wait fails, and so lets it go, at the end
  // too, whose own stop lets nothing go.
  const endSession = (held: McpSession) =>
    Effect.suspend(() => {
      const on = exchange
      if (on === undefined || !sameEngine(held.openedOn, on)) return Effect.void
      return held.openedOn.delete(headersOf(held)).pipe(
        Effect.timeoutOrElse({
          duration: options.deleteWaitMs ?? deleteWaitMs,
          orElse: () =>
            Effect.fail(new EngineGone({ reason: "It did not answer within its wait", mayHaveArrived: true }))
        }),
        keptOn(on, keepsAfterDelete),
        Effect.ignore
      )
    })

  // Opens the MCP session again with the client's own `initialize` and `notifications/initialized`, once for all
  // the requests that found `gone` gone, or none open.
  const reopen = Effect.fn("McpRelay.reopen")(function*(gone: McpSession | undefined) {
    if (ended) return { _tag: "Refused", message: "xrio mcp is ending" } satisfies Reopened
    if (reopening !== undefined) return yield* Deferred.await(reopening)
    if (mcpSession !== undefined && mcpSession !== gone) return { _tag: "Open" } satisfies Reopened
    const saved = opening
    if (saved === undefined) {
      return { _tag: "Refused", message: "The session was not opened: send initialize first" } satisfies Reopened
    }
    const done = Deferred.makeUnsafe<Reopened>()
    reopening = done
    mcpSession = undefined
    const openingsBefore = clientOpenings
    // Whether the client's own `initialize` opened a session while this reopening was under way.
    const overtaken = () => clientOpenings !== openingsBefore
    // A session the Engine no longer has may have gone with the Engine itself, replaced by another on the same
    // address and state directory: so each reopening finds the Engine again first (`connect`), and checks it as at
    // the start, before a session is opened on it, a reopening after one the Engine refused too.
    const attempt = reconnect(exchange).pipe(
      Effect.andThen(post(saved.initialize, {}, saved.request)),
      Effect.flatMap((initialized): Effect.Effect<Reopened, EngineGone | EngineRefused | AnswerTooLong | Ending> => {
        const given = mcpSessionOf(initialized)
        if (given === undefined) return Effect.succeed({ _tag: "Refused", message: refusalOf(initialized.answer) })
        // The client's own handshake decides the session: this one, which it never asked for, is ended.
        if (overtaken()) return Effect.as(endSession(given), { _tag: "Open" })
        if (saved.initialized === undefined) {
          mcpSession = given
          return Effect.succeed({ _tag: "Open" })
        }
        return post(saved.initialized, headersOf(given), undefined).pipe(
          // A session whose notification failed or was stopped, as by the end, is ended, since nothing else
          // knows of it.
          Effect.onError(() => endSession(given)),
          Effect.flatMap(({ answer }): Effect.Effect<Reopened> => {
            // The client's own handshake decides the session, whatever became of this one's notification.
            if (overtaken()) return Effect.as(endSession(given), { _tag: "Open" })
            // A session the Engine refused the notification on is not one the client can use.
            if (answer.status >= 300) {
              return Effect.as(endSession(given), { _tag: "Refused", message: refusalOf(answer) })
            }
            mcpSession = given
            initializedOn = given
            return Effect.succeed({ _tag: "Open" })
          })
        )
      }),
      Effect.catch((problem): Effect.Effect<Reopened> =>
        Effect.succeed({ _tag: "Refused", message: problemMessage(problem) })
      ),
      // However this reopening ended, a session the client's own `initialize` opened meanwhile is the one to use.
      Effect.map((result): Reopened => result._tag === "Refused" && overtaken() ? { _tag: "Open" } : result),
      Effect.ensuring(Effect.sync(() => reopening = undefined))
    )
    // In a fiber of the relay's own, not of the request that found the session gone first: so that a cancellation of
    // that request, which stops it, does not stop the reopening for the others that wait on it. Stopped by the end,
    // it gives each the end's refusal. Its span is its own, so that a trace shows the reopening whole.
    yield* FiberSet.run(
      fibers,
      attempt.pipe(
        Effect.withSpan("McpRelay.reopening"),
        Effect.flatMap((reopened) => Effect.sync(() => Deferred.doneUnsafe(done, Effect.succeed(reopened)))),
        Effect.onInterrupt(() =>
          Effect.sync(() =>
            Deferred.doneUnsafe(done, Effect.succeed({ _tag: "Refused", message: "xrio mcp is ending" }))
          )
        )
      )
    )
    return yield* Deferred.await(done)
  })

  // Writes `answer`'s JSON-RPC messages, or, for a refusal, a status of 300 or more, that holds none, a JSON-RPC
  // error under the request's id, or a log line for a notification's, since a notification has no answer.
  const answered = Effect.fn("McpRelay.answered")(function*(id: string | number | null | undefined, answer: Answer) {
    const messages = messagesOf(answer)
    if (messages.length === 0 && answer.status >= 300) {
      if (id === undefined) return yield* Effect.logWarning(`The Engine refused a notification: ${refusalOf(answer)}`)
      return yield* write(errorLine(id, relayErrorCode, refusalOf(answer)))
    }
    return yield* Effect.forEach(messages, write, { discard: true })
  })

  // A request that ended in `problem` answered with a JSON-RPC error under its id, the problem logged too.
  const answeredWith = Effect.fn("McpRelay.answeredWith")(
    function*(id: string | number | null | undefined, problem: EngineGone | EngineRefused | AnswerTooLong | Ending) {
      yield* Effect.logError(problemMessage(problem))
      if (id !== undefined) yield* write(errorLine(id, relayErrorCode, problemMessage(problem)))
    }
  )

  // Relays one line of standard input.
  const relayed = Effect.fn("McpRelay.relayed")(function*(line: string, envelope: typeof Envelope.Type | undefined) {
    const id = envelope?.id
    const refused = (message: string) =>
      id === undefined ? Effect.logWarning(message) : write(errorLine(id, relayErrorCode, message))
    if (envelope?.method === "initialize") {
      // Messages the client sends while its `initialize` is answered, as a `ping`, wait for its session, until the
      // session is set, however the `initialize` ends.
      const done = Deferred.makeUnsafe<void>()
      initializing = done
      const letThrough = Effect.sync(() => {
        if (initializing === done) initializing = undefined
        Deferred.doneUnsafe(done, Effect.void)
      })
      // Each `initialize`, the first too, may come after the Engine last found was replaced by another on the same
      // address and state directory, with nothing failed between, as by a command of a newer release that keeps the
      // address: so the Engine is found again first, and checked, as for a reopening, and the line is sent on the
      // Engine that finding gives, though the relay has begun to end since, as a message sent before the end would
      // be: so that a client that writes its `initialize` and ends its standard input at once, as a script does, gets
      // its answer, and the end ends its session. Once the relay has begun to end, nothing is found again, and
      // `post` refuses the line.
      const request = requestOf(envelope)
      const sent = ended
        ? post(line, {}, request)
        : Effect.flatMap(reconnect(exchange), (found) => postOn(found, line, {}, request))
      const initialized = yield* sent.pipe(Effect.onError(() => letThrough))
      const given = mcpSessionOf(initialized)
      if (given !== undefined) {
        // A client that starts over leaves no MCP session of its earlier one held.
        const earlier = mcpSession
        mcpSession = given
        clientOpenings += 1
        opening = { initialize: line, request, initialized: undefined }
        yield* letThrough
        if (earlier !== undefined) yield* endSession(earlier)
      } else {
        yield* letThrough
      }
      return yield* answered(id, initialized.answer)
    }
    if (initializing !== undefined) yield* Deferred.await(initializing)
    if (isInitializedNotification(envelope) && opening !== undefined) {
      opening = { ...opening, initialized: line }
    }
    // While the session is being opened again, or after one could not be, wait for it, or try again.
    if (reopening !== undefined || (mcpSession === undefined && opening !== undefined)) {
      const reopened = yield* reopen(mcpSession)
      if (reopened._tag === "Refused") return yield* refused(reopened.message)
    }
    // The notification a reopening sent itself, as the client's own, on the session it is for.
    const initializedAlready = () =>
      isInitializedNotification(envelope) && mcpSession !== undefined && initializedOn === mcpSession
    if (initializedAlready()) return yield* Effect.void
    const sentOn = mcpSession
    const request = requestOf(envelope)
    const sent = yield* post(line, headersOf(sentOn), request)
    let answer = sent.answer
    if (mcpSessionGone(answer) && sentOn !== undefined) {
      // A call not safe to run twice may have run, unless the 404 came from another Engine than the one that opened
      // the session, which cannot have had it.
      // A tool's name as the relay's own words give it: "tool" for one not the server's, which is a caller's text.
      const tool = serverToolOf(envelope)
      const named = tool ?? "tool"
      const mayHaveRun = sameEngine(sent.by, sentOn.openedOn) && envelope?.method === "tools/call" &&
        !safeToRepeat(envelope)
      const reopened = yield* reopen(sentOn)
      const ranAlready = (said: string) =>
        `The MCP session ended as this ${named} call was sent, so it may have run, and xrio mcp does not send `
        + `it again: ${said}`
      if (reopened._tag === "Refused") {
        return yield* refused(
          mayHaveRun ? ranAlready(`nor could it open a new session: ${reopened.message}`) : reopened.message
        )
      }
      if (initializedAlready()) return yield* Effect.void
      if (mayHaveRun) {
        return yield* refused(ranAlready(
          tool !== undefined && startsJob.has(tool)
            ? "it opened a new session; look for its job, or call it again"
            : "it opened a new session; see whether it ran, or call it again"
        ))
      }
      answer = (yield* post(line, headersOf(mcpSession), request)).answer
    }
    return yield* answered(id, answer)
  }, (effect, _line, envelope) =>
    effect.pipe(
      Effect.catchTags({
        EngineGone: (problem) => answeredWith(envelope?.id, problem),
        EngineRefused: (problem) => answeredWith(envelope?.id, problem),
        AnswerTooLong: (problem) => answeredWith(envelope?.id, problem),
        Ending: (problem) => answeredWith(envelope?.id, problem)
      }),
      Effect.catchTag("OutputClosed", (problem) => Deferred.fail(closed, problem))
    ))

  return {
    /**
     * Relays `read`, once fewer than `maxInFlight` are in flight, in a fiber of
     * its own, one too long or not UTF-8 among them.
     */
    line: Effect.fn("McpRelay.line")(function*(read: ReadLine) {
      if (ended) return yield* Effect.void
      // Each line decoded once, for all the relay reads of it.
      const envelope = read._tag === "Line" ? Option.getOrUndefined(decodeEnvelope(read.line)) : undefined
      // A cancellation of a request still in flight stops it at once, before this line waits for room, which the
      // stop may free: its POST is aborted, so that it does not reach the Engine after the cancellation, which goes
      // on a connection of its own and can arrive first, and one that has reached it is stopped as a client that
      // leaves is. The cancellation itself is then sent, for a request the Engine already runs.
      const cancelled = cancelledOf(envelope)
      const target = cancelled === undefined ? undefined : pending.get(cancelled)
      if (target !== undefined) yield* Fiber.interrupt(target)
      yield* inFlight.take(1)
      // Ended while it waited for room: it is not sent, so that nothing reaches the Engine after the end.
      if (ended) return yield* inFlight.release(1)
      // A line past its bound, or one that is not UTF-8, is answered with JSON-RPC's parse error, in flight as any
      // message, so that a write of it that standard output holds is bounded by the end's wait as an answer's is.
      const handled = read._tag === "Line"
        ? relayed(read.line, envelope)
        : write(read._tag === "TooLong" ? tooLongLine : notTextLine).pipe(
          Effect.catchTag("OutputClosed", (problem) => Deferred.fail(closed, problem))
        )
      // A request's fiber is kept among the requests in flight by its id as soon as it is run, before `line`
      // returns, so that a cancellation on the next line finds it, and takes itself out as it ends: a valid request
      // other than the `initialize` alone (`cancellableOf`).
      const key = cancellableOf(envelope)
      const tracked = key === undefined ?
        handled :
        Effect.withFiber((self) =>
          handled.pipe(Effect.ensuring(Effect.sync(() => {
            if (pending.get(key) === self) pending.delete(key)
          })))
        )
      const fiber = yield* FiberSet.run(fibers, tracked.pipe(Effect.asVoid, Effect.ensuring(inFlight.release(1))))
      if (key !== undefined && fiber.pollUnsafe() === undefined) pending.set(key, fiber)
      return yield* Effect.void
    }),
    /** Fails once standard output cannot be written, so that the relay ends. */
    closed: Deferred.await(closed),
    /**
     * Ends the relay: no session is opened after it, but by a client's
     * `initialize` whose finding began before it; it waits up to
     * `endWaitMs` for the messages in flight, stops those still in flight,
     * and ends the session with a `DELETE`, a reopening's stopped among them,
     * all within one `deleteWaitMs`; a session set in the one turn of the
     * event loop between its reading the session and its stopping the
     * messages is ended after, within one `deleteWaitMs` more.
     */
    end: Effect.gen(function*() {
      ended = true
      yield* inFlight.take(maxInFlight).pipe(
        Effect.timeoutOrElse({ duration: options.endWaitMs ?? endWaitMs, orElse: () => Effect.void })
      )
      const held = mcpSession
      mcpSession = undefined
      // Stopping the messages in flight ends a reopening's session within `deleteWaitMs`, as `endSession` waits;
      // the session's own end runs beside it, so that the two take one wait, not two.
      yield* Effect.all([FiberSet.clear(fibers), held === undefined ? Effect.void : endSession(held)], {
        concurrency: "unbounded",
        discard: true
      })
      // A session set by a fiber that ran on after `held` was read, before it was stopped, is ended too.
      const late = mcpSession
      mcpSession = undefined
      if (late !== undefined) yield* endSession(late)
    }).pipe(Effect.withSpan("McpRelay.end"))
  }
})

/**
 * Splits standard input into its lines, each without its line break, a
 * carriage return before it included, keeping at most `limit` bytes of one,
 * that carriage return not counted: a line past that is dropped as it is
 * read, and given as `TooLong`, so that a client that writes without a line
 * break makes the relay hold no more. The last line, at the end of standard
 * input with no line break after it, has none, so a carriage return that
 * ends it is counted and kept. A line that is not UTF-8 is given as
 * `NotText`, not read with its bytes replaced, so that what the relay reads
 * of it, a cancellation's among it, is never a message the client did not
 * write. Blank lines are skipped.
 */
export const makeLineReader = (limit: number = maxLineBytes) => {
  // Refuses bytes that are not UTF-8, rather than replacing them; a byte order mark is kept, as the line's own.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let held: Array<Uint8Array> = []
  let size = 0
  let lastByte = -1
  let tooLong = false
  const done = (atEnd: boolean): ReadonlyArray<ReadLine> => {
    const beforeBreak = !atEnd && lastByte === 13
    const counted = beforeBreak ? size - 1 : size
    const read: ReadonlyArray<ReadLine> = tooLong || counted > limit
      ? [{ _tag: "TooLong" }]
      : (() => {
        const bytes = Buffer.concat(held)
        const whole = Result.try(() => text.decode(bytes))
        if (Result.isFailure(whole)) return [{ _tag: "NotText" } as const]
        const line = beforeBreak ? whole.success.replace(/\r$/u, "") : whole.success
        return line.trim() === "" ? [] : [{ _tag: "Line", line } as const]
      })()
    held = []
    size = 0
    lastByte = -1
    tooLong = false
    return read
  }
  return {
    /** The lines `chunk` ends. */
    push: (chunk: Uint8Array): ReadonlyArray<ReadLine> => {
      const read: Array<ReadLine> = []
      let start = 0
      while (start <= chunk.length) {
        const end = chunk.indexOf(10, start)
        const piece = chunk.subarray(start, end === -1 ? chunk.length : end)
        if (piece.length > 0) lastByte = piece.at(-1) ?? -1
        if (!tooLong) {
          size += piece.length
          // One byte more than the limit is kept for a carriage return before the line break.
          if (size > limit + 1) {
            tooLong = true
            held = []
          } else if (piece.length > 0) {
            held.push(piece)
          }
        }
        if (end === -1) break
        read.push(...done(false))
        start = end + 1
      }
      return read
    },
    /** The last line, when standard input ends without a line break after it. */
    end: (): ReadonlyArray<ReadLine> => (size > 0 || tooLong ? done(true) : [])
  }
}
