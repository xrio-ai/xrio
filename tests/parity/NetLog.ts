// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Effect, Schema } from "effect"

/** A NetLog file as `--log-net-log` writes it, with the fields these tests read. */
export const NetLog = Schema.fromJsonString(Schema.Struct({
  constants: Schema.Struct({
    logEventTypes: Schema.Record(Schema.String, Schema.Number),
    logSourceType: Schema.Record(Schema.String, Schema.Number),
    logEventPhase: Schema.Record(Schema.String, Schema.Number),
    timeTickOffset: Schema.Union([Schema.Number, Schema.String])
  }),
  events: Schema.Array(Schema.Struct({
    type: Schema.Number,
    phase: Schema.Number,
    time: Schema.String,
    source: Schema.Struct({ id: Schema.Number, type: Schema.Number }),
    params: Schema.optional(Schema.Unknown)
  }))
}))

const Resolver = Schema.Struct({ host: Schema.String, is_speculative: Schema.Boolean })

/**
 * The network service's speculative host resolutions of `origin`, as its
 * resolver logs it (`https://127.0.0.1:8443`, or `https://127.0.0.1` on the
 * scheme's own port), that begin before the event at `beforeEvent`: those of
 * preconnects and DNS prefetches, not of requests.
 */
export const resolvers = Effect.fn("NetLog.resolvers")(
  function*(log: typeof NetLog.Type, origin: string, beforeEvent: number = log.events.length) {
    assert.isNumber(log.constants.logEventTypes.HOST_RESOLVER_MANAGER_REQUEST)
    assert.isNumber(log.constants.logSourceType.NETWORK_SERVICE_HOST_RESOLVER)
    assert.isNumber(log.constants.logEventPhase.PHASE_BEGIN)
    const selected: Array<{ id: number; time: string }> = []
    for (const event of log.events.slice(0, beforeEvent)) {
      if (
        event.type !== log.constants.logEventTypes.HOST_RESOLVER_MANAGER_REQUEST ||
        event.phase !== log.constants.logEventPhase.PHASE_BEGIN ||
        event.source.type !== log.constants.logSourceType.NETWORK_SERVICE_HOST_RESOLVER
      ) continue
      const params = yield* Schema.decodeUnknownEffect(Resolver)(event.params)
      if (params.host === origin && params.is_speculative) {
        assert.isTrue(Number.isSafeInteger(Number(event.time)))
        selected.push({ id: event.source.id, time: event.time })
      }
    }
    return selected
  }
)

/** An event's time on the wall clock, in milliseconds, as the log's constants turn its ticks into one. */
const wallTime = (log: typeof NetLog.Type, time: string): number => Number(log.constants.timeTickOffset) + Number(time)

const PoolGroup = Schema.Struct({ group_id: Schema.String })
const Dependency = Schema.Struct({ source_dependency: Schema.optional(Schema.Struct({ id: Schema.Number })) })

/**
 * The socket pool groups to `host` that a preconnect asked for sockets in:
 * only a preconnect's stream job asks the pool with `RequestSockets`, which
 * logs `TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS` with the group, whose
 * destination, `https://<host>`, follows any prefix and precedes the
 * anonymization key.
 */
export const preconnectGroups = Effect.fn("NetLog.preconnectGroups")(function*(log: typeof NetLog.Type, host: string) {
  const requested = log.constants.logEventTypes.TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS
  assert.isNumber(requested, "the NetLog names no event type TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS")
  const groups: Array<string> = []
  for (const event of log.events) {
    if (event.type !== requested) continue
    const { group_id } = yield* Schema.decodeUnknownEffect(PoolGroup)(event.params)
    if (new RegExp(`//${host.replaceAll(".", "\\.")}(:\\d+)?$`).test(group_id.replace(/ <.*$/, ""))) {
      groups.push(group_id)
    }
  }
  return groups
})

/** A socket a preconnect's own connect job opened, as `preconnectsPendingAt` follows it. */
export interface PreconnectSocket {
  /** The preconnect's stream job. */
  readonly job: number
  /** When the preconnect asked the socket pool for sockets, on the wall clock. */
  readonly requested: number
  readonly connectJob: number
  readonly socket: number
}

/**
 * The sockets the preconnects to `origin` (`https://127.0.0.1:8443`) opened
 * that were still in their handshake at `at` on the wall clock: asked for
 * before it, and neither through their TLS handshake nor closed by then.
 *
 * Each is followed by its own sources, so that a connection of another
 * request to the same origin is never taken for a preconnect's:
 * - a preconnect's stream job logs no begin that names its controller, but
 *   it alone asks the pool for sockets with `RequestSockets`, which logs
 *   `TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS` with the pool's group, whose
 *   destination follows any prefix and precedes the anonymization key;
 * - the connect jobs that call creates are created inside its
 *   `SOCKET_POOL_CONNECTING_N_SOCKETS`, in one synchronous call on the
 *   network service's thread, and log `SOCKET_POOL_CONNECT_JOB_CREATED` with
 *   the same group, but no reference back to the job;
 * - each socket's `SOCKET_ALIVE` names the connect job that opened it, an
 *   SSL connect job's transport socket included, which shares its source.
 *
 * A request that a pool binds to the preconnect's connect job, as the
 * navigation to the same origin may be (`SOCKET_POOL_BOUND_TO_CONNECT_JOB`),
 * takes over that job and its socket, which stay the preconnect's here.
 */
export const preconnectsPendingAt = Effect.fn("NetLog.preconnectsPendingAt")(
  function*(log: typeof NetLog.Type, origin: string, at: number) {
    const types = log.constants.logEventTypes
    const phases = log.constants.logEventPhase
    for (
      const name of [
        "TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS",
        "SOCKET_POOL_CONNECTING_N_SOCKETS",
        "SOCKET_POOL_CONNECT_JOB_CREATED",
        "SOCKET_ALIVE",
        "SSL_CONNECT"
      ]
    ) assert.isNumber(types[name], `the NetLog names no event type ${name}`)
    assert.isNumber(phases.PHASE_BEGIN)
    assert.isNumber(phases.PHASE_END)
    // The preconnects' pool requests by stream job, the one whose call is
    // being logged, the connect jobs those calls created, their sockets, and
    // when each socket left its handshake.
    const requests = new Map<number, { readonly job: number; readonly group: string; readonly requested: number }>()
    let connecting: { readonly job: number; readonly group: string; readonly requested: number } | undefined
    const connectJobs = new Map<number, { readonly job: number; readonly requested: number }>()
    const sockets = new Map<number, PreconnectSocket>()
    const handshakeEnded = new Map<number, number>()
    for (const event of log.events) {
      const source = event.source.id
      if (event.type === types.TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS) {
        const { group_id } = yield* Schema.decodeUnknownEffect(PoolGroup)(event.params)
        if (group_id.replace(/ <.*$/, "").endsWith(origin)) {
          requests.set(source, { job: source, group: group_id, requested: wallTime(log, event.time) })
        }
      } else if (event.type === types.SOCKET_POOL_CONNECTING_N_SOCKETS) {
        if (event.phase === phases.PHASE_BEGIN) connecting = requests.get(source)
        else if (connecting?.job === source) connecting = undefined
      } else if (event.type === types.SOCKET_POOL_CONNECT_JOB_CREATED && connecting !== undefined) {
        const { group_id } = yield* Schema.decodeUnknownEffect(PoolGroup)(event.params)
        if (group_id === connecting.group) connectJobs.set(source, connecting)
      } else if (event.type === types.SOCKET_ALIVE && event.phase === phases.PHASE_BEGIN) {
        // A socket opened outside a connect job names no source.
        const { source_dependency } = yield* Schema.decodeUnknownEffect(Dependency)(event.params ?? {})
        const opened = source_dependency === undefined ? undefined : connectJobs.get(source_dependency.id)
        if (source_dependency !== undefined && opened !== undefined) {
          sockets.set(source, {
            job: opened.job,
            requested: opened.requested,
            connectJob: source_dependency.id,
            socket: source
          })
        }
      } else if (
        (event.type === types.SSL_CONNECT || event.type === types.SOCKET_ALIVE) &&
        event.phase === phases.PHASE_END && sockets.has(source) && !handshakeEnded.has(source)
      ) handshakeEnded.set(source, wallTime(log, event.time))
    }
    return [...sockets.values()].filter((socket) => {
      const ended = handshakeEnded.get(socket.socket)
      return socket.requested < at && (ended === undefined || ended >= at)
    })
  }
)
