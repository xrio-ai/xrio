// SPDX-License-Identifier: AGPL-3.0-only
import { type Cause, Effect, Queue, Schema, Stream } from "effect"
import type * as Connection from "../src/Connection.ts"
import type { CdpConnectionClosed } from "../src/Errors.ts"
import { decodeMessages, encodeMessage } from "../src/Framing.ts"

const Sent = Schema.fromJsonString(Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  sessionId: Schema.optionalKey(Schema.String)
}))
const decodeSent = Schema.decodeUnknownSync(Sent)

/** A command the model received, with the channel it came on: a target's, or the browser's own. */
export interface Received {
  readonly method: string
  readonly params: Readonly<Record<string, unknown>>
  readonly sessionId: string | undefined
}

/** A target as the model keeps it. */
interface ModelTarget {
  readonly targetId: string
  readonly type: string
  readonly browserContextId: string | undefined
  readonly url: string
  /** The target a frame or worker was attached below, as Chrome names a frame's parent. */
  readonly parentId?: string
  /** The page that opened a pop-up, as Chrome names it from the pop-up's first attachment. */
  readonly openerId?: string
  /** The frame of that page that opened it: the page's own unless given, and none named for `null`. */
  readonly openerFrameId?: string | null
}

/** The browser's channel to a target it attached, and the channel it attached it on: none for the browser's own. */
interface ModelChannel {
  readonly targetId: string
  readonly parent: string | undefined
}

/** How a test answers a command itself: a result, or a refusal; undefined leaves it to the model. */
export type Answer = (command: Received) => object | { readonly refusal: string } | undefined

/**
 * A browser in memory that keeps targets in BrowserContexts and answers the
 * Target domain as Chrome does: it attaches on the channel that asks, and
 * reports each attachment on that channel before its answer; reports each
 * page it opens attached to the browser's own auto-attach, held, before it
 * answers the command that opened it;
 * attaches to its own browser target for `Target.attachToBrowserTarget`; and
 * reports a channel detached on the channel that attached it. It gives every
 * other command an empty result, unless `answer` answers it, and records
 * every command it receives. It starts with the BrowserContexts `C1` and
 * `C2`, each with a page, `P1` and `P2`, and the default one, which has
 * none.
 */
export const makeModelBrowser = (answer: Answer = () => undefined) =>
  Effect.gen(function*() {
    const toClient = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const received = yield* Queue.unbounded<Received>()
    const log: Array<Received> = []
    const targets = new Map<string, ModelTarget>([
      ["P1", { targetId: "P1", type: "page", browserContextId: "C1", url: "https://one.test/" }],
      ["P2", { targetId: "P2", type: "page", browserContextId: "C2", url: "https://two.test/" }]
    ])
    const channels = new Map<string, ModelChannel>()
    // Whether the browser's own channel auto-attaches, holding new pages.
    let autoAttach = false
    // The methods whose commands wait, with what each does, until the test lets them go.
    const held = new Map<string, Array<() => void>>()
    // The methods whose commands are carried out, their events sent, but whose answers wait until the test lets them go.
    const answersHeld = new Map<string, Array<() => void>>()
    // The channels that turned the browser's discovery on, the browser's own as "".
    const discovering = new Set<string>()
    let made = 0

    // Sends a message to the driver, an answer or an event, in the order the model sends them.
    const send = (message: object) => {
      Queue.offerUnsafe(toClient, JSON.stringify(message))
    }
    const info = (target: ModelTarget) => ({
      targetId: target.targetId,
      type: target.type,
      title: "",
      url: target.url,
      attached: true,
      canAccessOpener: false,
      ...(target.parentId === undefined ? {} : { parentId: target.parentId }),
      ...(target.openerId === undefined ? {} : { openerId: target.openerId }),
      ...(target.openerId === undefined || target.openerFrameId === null
        ? {}
        : { openerFrameId: target.openerFrameId ?? target.openerId }),
      ...(target.browserContextId === undefined ? {} : { browserContextId: target.browserContextId })
    })
    const browserTarget: ModelTarget = { targetId: "B", type: "browser", browserContextId: undefined, url: "" }
    const emit = (method: string, params: object, sessionId?: string) =>
      send({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
    const attach = (given: ModelTarget, parent: string | undefined, waitingForDebugger: boolean) => {
      const sessionId = `S${++made}`
      // A frame or worker attached below another target's channel is that target's, as Chrome describes it.
      const above = parent === undefined ? undefined : channels.get(parent)?.targetId
      const target = given.type !== "page" && above !== undefined && above !== browserTarget.targetId
        ? { ...given, parentId: above }
        : given
      if (targets.has(target.targetId)) targets.set(target.targetId, target)
      channels.set(sessionId, { targetId: target.targetId, parent })
      emit("Target.attachedToTarget", { sessionId, targetInfo: info(target), waitingForDebugger }, parent)
      return sessionId
    }
    // A channel and every channel below it, as the browser ends them with it.
    const detach = (sessionId: string) => {
      const channel = channels.get(sessionId)
      if (channel === undefined) return
      for (const [child, { parent }] of channels) if (parent === sessionId) detach(child)
      channels.delete(sessionId)
      emit("Target.detachedFromTarget", { sessionId }, channel.parent)
    }

    const own = (command: Received): object | { readonly refusal: string } => {
      const { params, sessionId } = command
      switch (command.method) {
        case "Target.attachToBrowserTarget":
          return { sessionId: attach(browserTarget, undefined, false) }
        case "Target.setAutoAttach":
          if (sessionId === undefined) autoAttach = params["autoAttach"] === true
          return {}
        case "Target.createTarget": {
          // Named apart from the pages the model starts with.
          const targetId = `N${++made}`
          const browserContextId = typeof params["browserContextId"] === "string"
            ? params["browserContextId"]
            : undefined
          const url = typeof params["url"] === "string" ? params["url"] : ""
          const target = { targetId, type: "page", browserContextId, url }
          targets.set(targetId, target)
          // Told to each channel that turned the browser's discovery on, and reported attached to the browser's own
          // auto-attach, held, before it is answered, as Chrome does for a page it opens, and as a client such as
          // Playwright counts on.
          for (const channel of discovering) {
            emit("Target.targetCreated", { targetInfo: info(target) }, channel === "" ? undefined : channel)
          }
          if (autoAttach) attach(target, undefined, true)
          return { targetId }
        }
        case "Target.attachToTarget": {
          const target = targets.get(String(params["targetId"]))
          if (target === undefined) return { refusal: "No target with given id found" }
          return { sessionId: attach(target, sessionId, false) }
        }
        case "Target.detachFromTarget": {
          const detached = String(params["sessionId"])
          if (channels.get(detached)?.parent !== sessionId) return { refusal: "No session with given id" }
          detach(detached)
          return {}
        }
        case "Target.closeTarget": {
          const targetId = String(params["targetId"])
          targets.delete(targetId)
          for (const [channel, attached] of channels) if (attached.targetId === targetId) detach(channel)
          return { success: true }
        }
        case "Target.getTargets":
          return { targetInfos: [info(browserTarget), ...[...targets.values()].map(info)] }
        case "Target.getTargetInfo": {
          // One that names no target describes the channel's own, the browser target on the browser's.
          const named = typeof params["targetId"] === "string"
            ? params["targetId"]
            : sessionId === undefined
            ? browserTarget.targetId
            : channels.get(sessionId)?.targetId
          const target = named === browserTarget.targetId ? browserTarget : targets.get(String(named))
          return target === undefined ? { refusal: "No target with given id found" } : { targetInfo: info(target) }
        }
        case "Target.setDiscoverTargets":
          if (params["discover"] === true) discovering.add(sessionId ?? "")
          else discovering.delete(sessionId ?? "")
          if (params["discover"] === true) {
            for (const target of [browserTarget, ...targets.values()]) {
              emit("Target.targetCreated", { targetInfo: info(target) }, sessionId)
            }
          }
          return {}
        case "Target.createBrowserContext":
          return { browserContextId: `C${++made}` }
        case "Browser.getVersion":
          return { protocolVersion: "1.3", product: "Chrome/156.0.0.0", revision: "", userAgent: "", jsVersion: "" }
        default:
          return {}
      }
    }

    const transport: Connection.Transport = {
      // Through the pipe's own framing, so that its limits hold here too.
      incoming: (limitOf, heard, recheckWith) =>
        Stream.fromQueue(toClient).pipe(Stream.map(encodeMessage), decodeMessages(limitOf, heard, recheckWith)),
      send: (message) =>
        Effect.gen(function*() {
          const { id, method, params = {}, sessionId } = decodeSent(message)
          const command: Received = { method, params, sessionId }
          log.push(command)
          yield* Queue.offer(received, command)
          const carryOut = () => {
            if (sessionId !== undefined && !channels.has(sessionId)) {
              send({ id, error: { code: -32001, message: "Session with given id not found." }, sessionId })
              return
            }
            const result = answer(command) ?? own(command)
            const reply = () =>
              send({
                id,
                ...("refusal" in result ? { error: { code: -32000, message: result.refusal } } : { result }),
                ...(sessionId === undefined ? {} : { sessionId })
              })
            const answerWaits = answersHeld.get(method)
            if (answerWaits === undefined) reply()
            else answerWaits.push(reply)
          }
          const waiting = held.get(method)
          if (waiting === undefined) carryOut()
          else waiting.push(carryOut)
        })
    }
    return {
      transport,
      /** Every command received so far, in order. */
      received: () => log,
      /** The commands received so far that `matches` picks. */
      receivedWhere: (matches: (command: Received) => boolean) => log.filter(matches),
      /** Waits for the next command that `matches` picks, skipping the others. */
      waitFor: (matches: (command: Received) => boolean) =>
        Queue.take(received).pipe(Effect.repeat({ until: matches })),
      /** Sends an event, on a target's channel or the browser's own. */
      emit: (method: string, params: object, sessionId?: string) => Effect.sync(() => emit(method, params, sessionId)),
      /**
       * Attaches `targetId` on the channel `parent`, as an auto-attach there
       * would, and gives its channel: a page of no BrowserContext the model
       * keeps, unless it keeps `targetId` already or `described` says what it is.
       */
      attach: (
        targetId: string,
        parent: string | undefined,
        waitingForDebugger: boolean,
        described?: {
          readonly type: string
          readonly url: string
          readonly browserContextId: string
          readonly openerId?: string
          readonly openerFrameId?: string | null
        }
      ) =>
        Effect.sync(() => {
          const target = targets.get(targetId)
            ?? { targetId, type: "page", browserContextId: undefined, url: "", ...described }
          targets.set(targetId, target)
          return attach(target, parent, waitingForDebugger)
        }),
      /**
       * Commits `targetId` to `url`, as a navigation does, and tells each
       * channel that turned the browser's discovery on, as Chrome does.
       */
      commit: (targetId: string, url: string) =>
        Effect.sync(() => {
          const target = targets.get(targetId)
          if (target === undefined) return
          const committed = { ...target, url }
          targets.set(targetId, committed)
          for (const channel of discovering) {
            emit("Target.targetInfoChanged", { targetInfo: info(committed) }, channel === "" ? undefined : channel)
          }
        }),
      /** The channels open now, with their targets. */
      channels: () => channels,
      /**
       * Holds every command of `method` from now on, neither carried out nor
       * answered, until the effect it gives runs, which carries out those held,
       * in order, and the later ones at once.
       */
      hold: (method: string) =>
        Effect.sync(() => {
          held.set(method, [])
          return Effect.sync(() => {
            const waiting = held.get(method) ?? []
            held.delete(method)
            for (const carryOut of waiting) carryOut()
          })
        }),
      /**
       * Carries out each command of `method` from now on, sending its events,
       * but holds its answer until the returned effect runs, as a browser's
       * answer can come a step after the events it sent first.
       */
      holdAnswers: (method: string) =>
        Effect.sync(() => {
          answersHeld.set(method, [])
          return Effect.sync(() => {
            const waiting = answersHeld.get(method) ?? []
            answersHeld.delete(method)
            for (const reply of waiting) reply()
          })
        }),
      /** Ends the connection, as a browser that exits. */
      close: Queue.end(toClient)
    }
  })
