// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { NetLog, preconnectsPendingAt } from "./NetLog.ts"

const origin = "https://127.0.0.1:8443"
const group = `${origin} <https://127.0.0.1 same_site>`

/** The wall clock's time at the log's tick 0, which `preconnectsPendingAt` adds to each event's. */
const offset = 1_000_000

type Event = readonly [type: string, source: number, phase: "begin" | "end" | "none", time: number, params?: unknown]

/** A NetLog file of `events`, as `--log-net-log` writes one. */
const written = (events: ReadonlyArray<Event>) => {
  const types = [...new Set(events.map(([type]) => type))]
  const phases = { none: 0, begin: 1, end: 2 }
  return Schema.decodeEffect(NetLog)(JSON.stringify({
    constants: {
      logEventTypes: Object.fromEntries(types.map((type, index) => [type, index])),
      // `preconnectsPendingAt` follows sources by their ids alone.
      logSourceType: {},
      logEventPhase: { PHASE_NONE: 0, PHASE_BEGIN: 1, PHASE_END: 2 },
      timeTickOffset: String(offset)
    },
    events: events.map(([type, id, phase, time, params]) => ({
      type: types.indexOf(type),
      phase: phases[phase],
      time: String(time),
      source: { id, type: 0 },
      ...(params === undefined ? {} : { params })
    }))
  }))
}

/** A connect job of `inGroup` created at `time`, and the socket it opens, which begins its TLS handshake. */
const connectJob = (job: number, socket: number, time: number, inGroup = group): ReadonlyArray<Event> => [
  ["CONNECT_JOB", job, "begin", time],
  ["SOCKET_POOL_CONNECT_JOB_CREATED", job, "none", time, { backup_job: false, group_id: inGroup }],
  ["SOCKET_ALIVE", socket, "begin", time, { source_dependency: { id: job, type: 5 } }],
  ["TCP_CONNECT_ATTEMPT", socket, "begin", time, { address: "127.0.0.1:8443" }],
  ["SSL_CONNECT", socket, "begin", time]
]

/** A preconnect's stream job asking the pool for sockets of `inGroup` at `time`, its call creating `created`. */
const preconnect = (
  job: number,
  time: number,
  created: ReadonlyArray<Event>,
  inGroup = group
): ReadonlyArray<Event> => [
  ["TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKETS", job, "none", time, { group_id: inGroup }],
  ["SOCKET_POOL_CONNECTING_N_SOCKETS", job, "begin", time, { num_sockets: 1 }],
  ...created,
  ["SOCKET_POOL_CONNECTING_N_SOCKETS", job, "end", time]
]

/** A navigation's stream job asking the pool for one socket at `time`. */
const navigation = (job: number, time: number): ReadonlyArray<Event> => [
  ["TCP_CLIENT_SOCKET_POOL_REQUESTED_SOCKET", job, "none", time, { group_id: group }],
  ["SOCKET_POOL", job, "begin", time]
]

describe("preconnectsPendingAt", () => {
  it.effect("follows a preconnect to its socket in its handshake, when the navigation took its connect job over", () =>
    Effect.gen(function*() {
      const log = yield* written([
        ...preconnect(16, 10, connectJob(20, 21, 10)),
        ...navigation(30, 12),
        ["SOCKET_POOL_BOUND_TO_CONNECT_JOB", 30, "none", 12, { source_dependency: { id: 20, type: 5 } }]
      ])
      assert.deepStrictEqual(yield* preconnectsPendingAt(log, origin, offset + 500), [
        { job: 16, requested: offset + 10, connectJob: 20, socket: 21 }
      ])
    }))

  it.effect("takes no navigation's socket for a preconnect's, when the preconnect's was closed first", () =>
    Effect.gen(function*() {
      const log = yield* written([
        ...preconnect(16, 10, connectJob(20, 21, 10)),
        ["SOCKET_ALIVE", 21, "end", 100],
        ["CONNECT_JOB", 20, "end", 100],
        ...navigation(30, 120),
        ...connectJob(40, 41, 120)
      ])
      assert.deepStrictEqual(yield* preconnectsPendingAt(log, origin, offset + 500), [])
      // Before the close, the same log holds the preconnect's socket.
      assert.deepStrictEqual(
        (yield* preconnectsPendingAt(log, origin, offset + 50)).map(({ socket }) => socket),
        [21]
      )
    }))

  it.effect("takes no navigation's socket for a preconnect's, when the preconnect opened none", () =>
    Effect.gen(function*() {
      const log = yield* written([
        ...preconnect(16, 10, []),
        ...navigation(30, 12),
        ...connectJob(40, 41, 12)
      ])
      assert.deepStrictEqual(yield* preconnectsPendingAt(log, origin, offset + 500), [])
    }))

  it.effect("reads a socket through its handshake by then as no longer in it", () =>
    Effect.gen(function*() {
      const log = yield* written([
        ...preconnect(16, 10, connectJob(20, 21, 10)),
        ["SSL_CONNECT", 21, "end", 100, { next_proto: "http/1.1" }]
      ])
      assert.deepStrictEqual(yield* preconnectsPendingAt(log, origin, offset + 101), [])
      assert.deepStrictEqual(
        (yield* preconnectsPendingAt(log, origin, offset + 100)).map(({ socket }) => socket),
        [21]
      )
    }))

  it.effect("reads no preconnect to another origin, or asked for at or after the time", () =>
    Effect.gen(function*() {
      const elsewhere = "https://127.0.0.1:8444 <https://127.0.0.1 same_site>"
      const log = yield* written([
        ...preconnect(16, 10, connectJob(20, 21, 10, elsewhere), elsewhere),
        ...preconnect(26, 500, connectJob(30, 31, 500))
      ])
      assert.deepStrictEqual(yield* preconnectsPendingAt(log, origin, offset + 500), [])
    }))

  it.effect("reads a group's destination behind its prefixes, and passes over a socket that names no source", () =>
    Effect.gen(function*() {
      const prefixed = `pm/${group}`
      const log = yield* written([
        ["SOCKET_ALIVE", 5, "begin", 1],
        ...preconnect(16, 10, connectJob(20, 21, 10, prefixed), prefixed)
      ])
      assert.deepStrictEqual(
        (yield* preconnectsPendingAt(log, origin, offset + 500)).map(({ socket }) => socket),
        [21]
      )
    }))
})
