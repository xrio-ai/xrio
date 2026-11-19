// SPDX-License-Identifier: AGPL-3.0-only
import { type Cause, Effect, Queue, Schema, Stream } from "effect"
import type * as Connection from "../src/Connection.ts"
import { CdpConnectionClosed } from "../src/Errors.ts"

const SentCommand = Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.Unknown,
  sessionId: Schema.optionalKey(Schema.String)
})
export type SentCommand = typeof SentCommand.Type
const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SentCommand))

/** What the fake browser answers to a command: a result, or a protocol error. */
export type Answer =
  | { readonly result: object }
  | { readonly error: { readonly code: number; readonly message: string } }

/**
 * An in-memory browser for tests. It records every command sent to it,
 * answers at once those that `answer` returns an answer for, and sends the
 * messages a test asks it to.
 */
export const makeFakeBrowser = (answer: (command: SentCommand) => Answer | undefined = () => undefined) =>
  Effect.gen(function*() {
    const toClient = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const sent = yield* Queue.unbounded<SentCommand>()
    const reply = (message: object) => Queue.offer(toClient, JSON.stringify(message))
    const transport: Connection.Transport = {
      incoming: Stream.fromQueue(toClient),
      send: (message) =>
        Effect.gen(function*() {
          const command = decodeSent(message)
          yield* Queue.offer(sent, command)
          const answered = answer(command)
          if (answered !== undefined) {
            yield* reply({
              id: command.id,
              ...answered,
              ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId })
            })
          }
        })
    }
    const nextSent = Queue.take(sent)
    return {
      transport,
      nextSent,
      /** Waits for the next command with this method, skipping others. */
      waitFor: (method: string) => nextSent.pipe(Effect.repeat({ until: (command) => command.method === method })),
      reply,
      replyRaw: (message: string) => Queue.offer(toClient, message),
      emit: (method: string, params: object, sessionId?: string) =>
        reply({ method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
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
