// SPDX-License-Identifier: AGPL-3.0-only
import { type Cause, Effect, Option, Queue, Schema, Stream } from "effect"
import type * as Connection from "../src/Connection.ts"
import { CdpConnectionClosed } from "../src/Errors.ts"
import { decodeMessages, encodeMessage } from "../src/Framing.ts"

const SentCommand = Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.Unknown,
  sessionId: Schema.optionalKey(Schema.String),
  /** The deadline the connection handed the command to the transport with, when it had one. */
  deadline: Schema.optionalKey(Schema.Number)
})
export type SentCommand = typeof SentCommand.Type
const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SentCommand))

/** What the fake browser answers to a command: a result, or a protocol error. */
export type Answer =
  | { readonly result: object }
  | { readonly error: { readonly code: number; readonly message: string } }

/** The target a command names, as `Target.closeTarget` and `Target.attachToTarget` do, if it names one. */
const NamedTarget = Schema.Struct({ targetId: Schema.String })
const decodeNamedTarget = Schema.decodeUnknownOption(NamedTarget)

/** The session an answer to `Target.attachToTarget` gives. */
const AttachedSession = Schema.Struct({ sessionId: Schema.String })
const decodeAttachedSession = Schema.decodeUnknownOption(AttachedSession)

/** A page's session and target, as `Target.attachedToTarget` reports them. */
const AttachedTarget = Schema.Struct({
  sessionId: Schema.String,
  targetInfo: Schema.Struct({ targetId: Schema.String })
})
const decodeAttached = Schema.decodeUnknownOption(AttachedTarget)

/**
 * An in-memory browser for tests. It records every command sent to it,
 * answers at once those that `answer` returns an answer for, and sends the
 * messages a test asks it to. As a browser does, it reports a page's
 * session attached before it answers `Target.attachToTarget` with it, and
 * once it has answered `Target.closeTarget` for a page it reported attached
 * at its own level, it reports that page's session detached.
 */
export const makeFakeBrowser = (answer: (command: SentCommand) => Answer | undefined = () => undefined) =>
  Effect.gen(function*() {
    const toClient = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const sent = yield* Queue.unbounded<SentCommand>()
    const reply = (message: object) => Queue.offer(toClient, JSON.stringify(message))
    // The session of each page reported attached at the browser's level, by its target's id.
    const pageSessions = new Map<string, string>()
    const transport: Connection.Transport = {
      // Through the pipe's own framing, so that its limits hold here too.
      incoming: (limitOf, heard, recheckWith) =>
        Stream.fromQueue(toClient).pipe(Stream.map(encodeMessage), decodeMessages(limitOf, heard, recheckWith)),
      send: (message, deadline) =>
        Effect.gen(function*() {
          const command = { ...decodeSent(message), ...(deadline === undefined ? {} : { deadline }) }
          yield* Queue.offer(sent, command)
          const answered = answer(command)
          // Reported before the answer, as Chrome reports it.
          const attaching = command.method === "Target.attachToTarget" && answered !== undefined && "result" in answered
            ? Option.all({ target: decodeNamedTarget(command.params), session: decodeAttachedSession(answered.result) })
            : Option.none()
          if (Option.isSome(attaching)) {
            const { target: { targetId }, session: { sessionId } } = attaching.value
            pageSessions.set(targetId, sessionId)
            yield* reply({
              method: "Target.attachedToTarget",
              params: { sessionId, targetInfo: targetInfo(targetId, "page"), waitingForDebugger: false }
            })
          }
          if (answered !== undefined) {
            yield* reply({
              id: command.id,
              ...answered,
              ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId })
            })
          }
          const closed = command.method === "Target.closeTarget" && answered !== undefined && "result" in answered
            ? Option.flatMapNullishOr(decodeNamedTarget(command.params), ({ targetId }) => pageSessions.get(targetId))
            : Option.none()
          if (Option.isSome(closed)) {
            yield* reply({ method: "Target.detachedFromTarget", params: { sessionId: closed.value } })
          }
        })
    }
    const nextSent = Queue.take(sent)
    return {
      transport,
      nextSent,
      /** Every command sent that no test has taken yet, in the order sent, taken now. */
      sentCommands: Queue.clear(sent),
      /** Waits for the next command with this method, skipping others. */
      waitFor: (method: string) => nextSent.pipe(Effect.repeat({ until: (command) => command.method === method })),
      reply,
      replyRaw: (message: string) => Queue.offer(toClient, message),
      emit: (method: string, params: object, sessionId?: string) =>
        Effect.suspend(() => {
          if (method === "Target.attachedToTarget" && sessionId === undefined) {
            const attached = decodeAttached(params)
            if (Option.isSome(attached)) pageSessions.set(attached.value.targetInfo.targetId, attached.value.sessionId)
          }
          return reply({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
        }),
      close: Queue.end(toClient),
      fail: (reason: string) => Queue.fail(toClient, new CdpConnectionClosed({ reason }))
    }
  })

/** A fake browser, as `makeFakeBrowser` makes it. */
export type FakeBrowser = Effect.Success<ReturnType<typeof makeFakeBrowser>>

/** A target of `browserContextId` as the browser describes it, a pop-up of `openerId` if given. */
export const targetInfo = (targetId: string, type: string, browserContextId = "C1", url = "", openerId?: string) => ({
  targetId,
  type,
  title: "",
  url,
  attached: true,
  canAccessOpener: openerId !== undefined,
  browserContextId,
  ...(openerId === undefined ? {} : { openerId })
})

/** The browser attaching `info` as `sessionId`, on the channel of `parent`, the browser's without one. */
export const attach = (
  browser: FakeBrowser,
  parent: string | undefined,
  sessionId: string,
  info: ReturnType<typeof targetInfo>,
  waitingForDebugger = true
) => browser.emit("Target.attachedToTarget", { sessionId, targetInfo: info, waitingForDebugger }, parent)

/** The next `count` commands, sent at once in any order, each as its channel and method. */
export const nextAtOnce = (browser: FakeBrowser, count: number) =>
  Effect.map(
    Effect.replicateEffect(browser.nextSent, count),
    (commands) => commands.map((command) => `${command.sessionId ?? "browser"} ${command.method}`).toSorted()
  )

/** A command sent after those a test expects, so that the next one is known to be this. */
export const marker = (connection: Connection.Connection) => connection.send("Browser.getVersion")
