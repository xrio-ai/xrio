// SPDX-License-Identifier: AGPL-3.0-only
import { type Browser, type CdpConnectionClosed, Connection } from "@xrio-ai/driver"
import { type Cause, Deferred, Effect, Exit, Queue, Schema, Scope, Stream } from "effect"
import { pageAttached, Refusal } from "./StandIn.ts"

/** The answer a test gives to refuse a command, as the stand-in refuses one. */
export { Refusal }

const Message = Schema.fromJsonString(Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  sessionId: Schema.optionalKey(Schema.String)
}))
const decodeMessage = Schema.decodeUnknownSync(Message)

/** A command the stand-in browser received, and the channel it came on: a target's, or the browser's own. */
export interface Command {
  readonly method: string
  readonly params: Readonly<Record<string, unknown>>
  readonly cdpSessionId: string | undefined
}

/**
 * How a test answers a command: its result, a `Refusal`, or undefined for the
 * stand-in's own answer. The answer is sent once the effect ends, so an
 * effect that waits holds that command's answer, and only that one's.
 */
export type Answer = (command: Command, browser: StandInBrowser) => Effect.Effect<object | Refusal | undefined>

/** A stand-in browser, as `makeStandInBrowser` makes it. */
export interface StandInBrowser {
  /** Launches the stand-in, for `SessionPoolOptions.launch`; every launch is the same browser. */
  readonly launch: (options: Browser.LaunchOptions) => Effect.Effect<Browser.Browser>
  /** Sends an event as the browser, on a target's channel, or on the browser's own without one. */
  readonly emit: (cdpSessionId: string | undefined, method: string, params: object) => Effect.Effect<void>
  /** Every command received so far, in order. */
  readonly received: () => ReadonlyArray<Command>
  /** The first command received, now or later, that `matches`. */
  readonly waitFor: (matches: (command: Command) => boolean) => Effect.Effect<Command>
  /** The parameters the BrowserContext `browserContextId` was made with. */
  readonly madeWith: (browserContextId: string) => Readonly<Record<string, unknown>> | undefined
  /** The command that made the BrowserContext `browserContextId`. */
  readonly madeBy: (browserContextId: string) => string | undefined
  /** The ids of the BrowserContexts made so far, in the order they were made. */
  readonly browserContexts: () => ReadonlyArray<string>
}

// The browser's code for a method it does not know.
const methodNotFound = -32601

/** What the stand-in says it is by default: Chrome, so that the pool presents the machine. */
const chrome = "HeadlessChrome/156.0.0.0"

/** How a stand-in differs from the default one. */
export interface StandInOptions {
  /** The product it says it is, such as `HeadlessChrome/156.0.8078.80`: `HeadlessChrome/156.0.0.0` by default. */
  readonly product?: string
  /**
   * Whether it is Xrio Browser, which makes a BrowserContext for
   * `Xrio.createSessionContext` as for `Target.createBrowserContext`, whatever
   * its parameters: Chrome, which knows no `Xrio.` command, by default.
   */
  readonly xrioBrowser?: boolean
  /** The Xrio commands it does not know, as an earlier build of Xrio Browser: none by default. */
  readonly lacks?: ReadonlyArray<string>
}

/**
 * A browser in memory for the Session Pool's tests: it makes BrowserContexts
 * and pages as any Chrome does, refuses Xrio Browser's own commands unless
 * `options` says it is Xrio Browser, and gives every other command an empty
 * result, unless `answer` answers it. It says it is Chrome, or the product
 * `options` gives. It answers until the calling scope has closed what was
 * made in it after the stand-in.
 */
export const makeStandInBrowser = (answer: Answer = () => Effect.succeed(undefined), options: StandInOptions = {}) =>
  Effect.gen(function*() {
    const version: Browser.Browser["version"] = {
      protocolVersion: "1.3",
      product: options.product ?? chrome,
      revision: "",
      userAgent: "",
      jsVersion: ""
    }
    const incoming = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const received: Array<Command> = []
    const waiting = new Set<
      { readonly matches: (command: Command) => boolean; readonly found: Deferred.Deferred<Command> }
    >()
    const contexts = new Map<
      string,
      { readonly method: string; readonly params: Readonly<Record<string, unknown>> }
    >()
    let made = 0

    const own = (command: Command): object | Refusal => {
      const makesContext = command.method === "Target.createBrowserContext" ||
        (options.xrioBrowser === true && command.method === "Xrio.createSessionContext")
      if (makesContext) {
        const browserContextId = `C${++made}`
        contexts.set(browserContextId, { method: command.method, params: command.params })
        return { browserContextId }
      }
      // As Chrome, which knows none of Xrio Browser's own commands.
      if (
        command.method.startsWith("Xrio.") && (options.xrioBrowser !== true || options.lacks?.includes(command.method))
      ) {
        return new Refusal(`'${command.method}' wasn't found`, methodNotFound)
      }
      switch (command.method) {
        case "Browser.getVersion":
          return version
        case "Target.createTarget":
          return { targetId: `T${++made}` }
        case "Target.attachToTarget":
          return { sessionId: `S-${String(command.params["targetId"])}` }
        case "Page.getNavigationHistory":
          return { currentIndex: 0, entries: [] }
        case "DOM.getDocument":
          return { root: { nodeId: 1 } }
        // As a browser answers an expression whose value is `undefined`: an
        // evaluation always has a result.
        case "Runtime.evaluate":
          return { result: { type: "undefined" } }
        default:
          return {}
      }
    }

    const browser: StandInBrowser = {
      launch: () => Effect.succeed({ connection, version, userDataDir: "/nonexistent/stand-in" }),
      emit: (cdpSessionId, method, params) =>
        Effect.asVoid(
          Queue.offer(
            incoming,
            JSON.stringify({ method, params, ...(cdpSessionId === undefined ? {} : { sessionId: cdpSessionId }) })
          )
        ),
      received: () => received,
      waitFor: (matches) =>
        Effect.suspend(() => {
          const already = received.find(matches)
          if (already !== undefined) return Effect.succeed(already)
          const found = Deferred.makeUnsafe<Command>()
          waiting.add({ matches, found })
          return Deferred.await(found)
        }),
      madeWith: (browserContextId) => contexts.get(browserContextId)?.params,
      madeBy: (browserContextId) => contexts.get(browserContextId)?.method,
      browserContexts: () => Array.from(contexts.keys())
    }

    // Its answers' own, closed only once the calling scope has closed all it
    // holds that was made after the stand-in, as a pool that asks the browser
    // to stop following targets as it closes.
    const answers = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(answers, Exit.void))
    const transport: Connection.Transport = {
      // Whole messages, each short, so no limit applies.
      incoming: () => Stream.fromQueue(incoming),
      // Answered on a fiber of its own, as a browser answers apart from what
      // it is sent, so that an answer held holds nothing else.
      send: (message) =>
        Effect.gen(function*() {
          const { id, method, params = {}, sessionId } = decodeMessage(message)
          const command: Command = { method, params, cdpSessionId: sessionId }
          received.push(command)
          for (const waiter of waiting) {
            if (waiter.matches(command)) {
              waiting.delete(waiter)
              Deferred.doneUnsafe(waiter.found, Effect.succeed(command))
            }
          }
          yield* answer(command, browser).pipe(
            Effect.map((result) => result ?? own(command)),
            // A page's session is reported attached before the answer that gives it, as Chrome reports it.
            Effect.tap((result) => {
              const attached = method === "Target.attachToTarget" && !(result instanceof Refusal) &&
                  "sessionId" in result && typeof result.sessionId === "string"
                ? result.sessionId
                : undefined
              return attached === undefined
                ? Effect.void
                : Queue.offer(incoming, pageAttached(attached, String(params["targetId"])))
            }),
            Effect.flatMap((result) =>
              Queue.offer(
                incoming,
                JSON.stringify({
                  id,
                  ...(result instanceof Refusal
                    ? { error: { code: result.code, message: result.message } }
                    : { result }),
                  ...(sessionId === undefined ? {} : { sessionId })
                })
              )
            ),
            Effect.forkIn(answers)
          )
        })
    }
    const connection = yield* Connection.make(transport)
    return browser
  })

/**
 * The main frame of the page a command was sent to: its target, after which
 * the stand-in names the page's channel.
 */
const frameOf = (command: Command) => (command.cdpSessionId ?? "").slice("S-".length)

/**
 * Answers a page's navigation as the IP echo endpoint answering with `text`:
 * the response and its load, and then the document read from it. Any other
 * command it leaves to the stand-in.
 */
export const echoing = (text: string): Answer => (command, browser) =>
  Effect.gen(function*() {
    if (command.method === "DOM.getOuterHTML") return { outerHTML: `<html><body><pre>${text}</pre></body></html>` }
    if (command.method !== "Page.navigate") return undefined
    const cdpSessionId = command.cdpSessionId ?? ""
    const frameId = frameOf(command)
    const loaderId = `L-${frameId}`
    yield* browser.emit(cdpSessionId, "Network.responseReceived", {
      requestId: loaderId,
      loaderId,
      frameId,
      type: "Document",
      timestamp: 0,
      response: {
        url: String(command.params["url"]),
        status: 200,
        statusText: "OK",
        headers: {},
        mimeType: "text/plain"
      }
    })
    yield* browser.emit(cdpSessionId, "Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 0 })
    return { frameId, loaderId }
  })

/** Answers a page's navigation as when the exit cannot reach the IP echo endpoint at all. */
export const unreachable: Answer = (command) =>
  Effect.succeed(
    command.method === "Page.navigate"
      ? { frameId: frameOf(command), loaderId: "L-failed", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }
      : undefined
  )
