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

const StreamJobController = Schema.Struct({ url: Schema.String, is_preconnect: Schema.Boolean })

/** An event's time on the wall clock, in milliseconds, as the log's constants turn its ticks into one. */
const wallTime = (log: typeof NetLog.Type, time: string): number => Number(log.constants.timeTickOffset) + Number(time)

/**
 * The preconnects to `url` the network service began, as it logs each one's
 * stream job controller (`is_preconnect`), each with when it began on the
 * wall clock: the loading predictor's among them, whose connect job a later
 * request to the same origin may be bound to, so that one socket carries both.
 */
export const preconnects = Effect.fn("NetLog.preconnects")(function*(log: typeof NetLog.Type, url: string) {
  assert.isNumber(log.constants.logEventTypes.HTTP_STREAM_JOB_CONTROLLER)
  assert.isNumber(log.constants.logEventPhase.PHASE_BEGIN)
  const selected: Array<{ id: number; began: number }> = []
  for (const event of log.events) {
    if (
      event.type !== log.constants.logEventTypes.HTTP_STREAM_JOB_CONTROLLER ||
      event.phase !== log.constants.logEventPhase.PHASE_BEGIN
    ) continue
    const params = yield* Schema.decodeUnknownEffect(StreamJobController)(event.params)
    if (params.url === url && params.is_preconnect) {
      selected.push({ id: event.source.id, began: wallTime(log, event.time) })
    }
  }
  return selected
})

const ConnectAttempt = Schema.Struct({ address: Schema.String })

/**
 * The sockets that connected to `address` (`127.0.0.1:8443`), each with when
 * its TLS handshake ended on the wall clock, or `undefined` where the log
 * holds no end of it.
 */
export const connectionsTo = Effect.fn("NetLog.connectionsTo")(function*(log: typeof NetLog.Type, address: string) {
  const types = log.constants.logEventTypes
  const phases = log.constants.logEventPhase
  assert.isNumber(types.TCP_CONNECT_ATTEMPT)
  assert.isNumber(types.SSL_CONNECT)
  assert.isNumber(phases.PHASE_BEGIN)
  assert.isNumber(phases.PHASE_END)
  const sockets = new Map<number, number | undefined>()
  for (const event of log.events) {
    if (event.type === types.TCP_CONNECT_ATTEMPT && event.phase === phases.PHASE_BEGIN) {
      const params = yield* Schema.decodeUnknownEffect(ConnectAttempt)(event.params)
      if (params.address === address) sockets.set(event.source.id, undefined)
    } else if (event.type === types.SSL_CONNECT && event.phase === phases.PHASE_END && sockets.has(event.source.id)) {
      sockets.set(event.source.id, wallTime(log, event.time))
    }
  }
  return [...sockets].map(([id, handshakeEnded]) => ({ id, handshakeEnded }))
})
