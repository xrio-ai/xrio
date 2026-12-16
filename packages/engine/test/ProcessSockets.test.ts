// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Schedule } from "effect"
import { fileURLToPath } from "node:url"
import * as ProcessSockets from "../src/ProcessSockets.ts"
import * as SocketCalls from "../src/SocketCalls.ts"
import {
  type Libproc,
  NodeWithoutFfi,
  type ProcessIdentity,
  SocketCallsUnavailable,
  type TcpSocket,
  TcpState
} from "../src/SocketCalls.ts"
import { type ConnectionClosed, OwnerUnknown } from "../src/SocketOwners.ts"
import { hasFfi } from "./FfiProcess.ts"
import { canReadAs, canRunAs, connectFromChild, connectFromHere, holdingServer } from "./LoopbackClients.ts"
import { checkAs } from "./OwnerCheckProcess.ts"

const user = 501
const relay = { host: "127.0.0.1", port: 36803 }
const client = (port: number) => ({ host: "127.0.0.1", port })

/** The browser's end of a connection to the Relay from `port`. */
const browserEnd = (port: number): TcpSocket => ({
  local: client(port),
  remote: relay,
  state: TcpState.established
})

/** The Engine's own end of a connection from `port`, in `state`. */
const engineEnd = (port: number, state: number): TcpSocket => ({ local: relay, remote: client(port), state })

/** The Engine's ends of connections from ports 50001 to 50010, as yet open. */
const engineEnds = Array.from({ length: 10 }, (_, index) => engineEnd(50001 + index, TcpState.established))

/**
 * Calls that list `processes` as the user's, in that order, each holding its
 * sockets, or refused when they are undefined, and this process holding
 * `own`; with the processes whose sockets were read, in order, this one
 * among them, and how many times the user's processes were listed. Each
 * process is the user's, started at its id's time, unless `identityOf` says
 * otherwise for the `nth` time its identity is read, counted from 0. Every
 * read is whole, but those of the processes `cutShort` names, or, given as a
 * function, those it says are cut short, by the process and the `nth` time
 * its sockets are read, counted from 0.
 */
const standIn = (
  processes: ReadonlyArray<readonly [number, ReadonlyArray<TcpSocket> | undefined]>,
  own: ReadonlyArray<TcpSocket> = engineEnds,
  identityOf: (pid: number, nth: number) => ProcessIdentity | undefined = (pid) => ({ user, started: pid }),
  cutShort: ReadonlyArray<number> | ((pid: number, nth: number) => boolean) = []
) => {
  const read: Array<number> = []
  const identities = new Map<number, number>()
  const socketReads = new Map<number, number>()
  const isCutShort = (pid: number) => {
    const nth = socketReads.get(pid) ?? 0
    socketReads.set(pid, nth + 1)
    return typeof cutShort === "function" ? cutShort(pid, nth) : cutShort.includes(pid)
  }
  let listed = 0
  const calls: Libproc = {
    processesOf: (listedUser) => {
      listed += 1
      return listedUser === user ? processes.map(([pid]) => pid) : []
    },
    tcpSocketsOf: (pid) => {
      read.push(pid)
      const sockets = pid === process.pid ? own : processes.find(([listedPid]) => listedPid === pid)?.[1]
      return sockets === undefined ? undefined : { sockets, whole: !isCutShort(pid) }
    },
    processOf: (pid) => {
      const nth = identities.get(pid) ?? 0
      identities.set(pid, nth + 1)
      return identityOf(pid, nth)
    }
  }
  return { calls, read, listed: () => listed }
}

const makeOwners = (calls: Libproc) => ProcessSockets.makeOwners(user, Effect.succeed(calls))

describe("ProcessSockets.makeOwners", () => {
  // libproc gives an IPv4 socket's ends in IPv4 form, as "SocketCalls.libproc
  // on macOS" reads them on macOS 27.2.1; Node names an IPv4 peer in IPv6 form
  // on a socket that listens on IPv6 as well.
  it.effect("finds the user of a socket one of its processes holds, an IPv4 end asked for in IPv6 form too", () =>
    Effect.gen(function*() {
      const { calls } = standIn([[10, []], [11, [browserEnd(50001), browserEnd(50002)]]])
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), user)
      assert.strictEqual(yield* owners.ownerOf({ host: "::ffff:127.0.0.1", port: 50002 }, relay), user)
    }))

  // The system answers for no process of another user, as observed on macOS
  // 27.2.1. One listed as the user's and then not answered stands for a
  // process that ended in between, a race only a stand-in can give.
  it.effect("passes over a process the system does not answer for", () =>
    Effect.gen(function*() {
      const { calls, read } = standIn([[10, undefined], [11, [browserEnd(50001)]]])
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), user)
      assert.deepStrictEqual(read, [10, 11, process.pid])
    }))

  // The system gives a freed process id to a new process; that happening
  // between the list and the reads is a race only a stand-in can give. Another
  // user's process answers only an Engine run as the superuser, which no test
  // runs as.
  it.effect("takes no socket from a process its id no longer names, or that is another user's", () =>
    Effect.gen(function*() {
      // Process 10 is replaced while its sockets are read; process 11 is
      // another user's, as a process given a freed id can be; then process 12
      // holds the socket and is the user's.
      const { calls } = standIn(
        [[10, [browserEnd(50001)]], [11, [browserEnd(50001)]], [12, [browserEnd(50002)]]],
        engineEnds,
        (pid, nth) =>
          pid === 10 ? { user, started: nth } : pid === 11 ? { user: user + 1, started: pid } : { user, started: pid }
      )
      const owners = yield* makeOwners(calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: `no process of user ${user} holds it` })
      )
      assert.strictEqual(yield* owners.ownerOf(client(50002), relay), user)
    }))

  // A socket whose connection the other end reset keeps its ends in the closed
  // state, as "SocketCalls.libproc on macOS" reads one on macOS 27.2.1; a new
  // connection given the same ends meanwhile is a race only a stand-in can
  // give.
  it.effect("never takes a socket in the closed state, as a reset one is, for a connection with its ends", () =>
    Effect.gen(function*() {
      // Process 10 holds a socket reset earlier, whose ends another user's
      // new connection has taken; process 11 holds a live one with other ends.
      const { calls } = standIn([
        [10, [{ ...browserEnd(50001), state: TcpState.closed }]],
        [11, [browserEnd(50002)]]
      ])
      const owners = yield* makeOwners(calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: `no process of user ${user} holds it` })
      )
      assert.strictEqual(yield* owners.ownerOf(client(50002), relay), user)
    }))

  // A connecting client's socket is established, as "SocketCalls.libproc on
  // macOS" reads one on macOS 27.2.1, or has closed its own end, as TCP's
  // rules have it do once it has shut its end for sending, which was not read
  // on macOS. A connection in TIME-WAIT may be
  // reopened by a new connection with the same ends (RFC 1122, 4.2.2.13),
  // another user's among them. A socket a process still holds in any other
  // state is a case only a stand-in can give.
  it.effect("takes a socket for a connection's only in a state a connecting client's socket is in", () =>
    Effect.gen(function*() {
      const taken: ReadonlyArray<number> = [TcpState.established, TcpState.finWait1, TcpState.finWait2]
      for (const state of Object.values(TcpState)) {
        if (state === TcpState.closed) continue
        const { calls } = standIn([[10, [{ ...browserEnd(50001), state }]], [11, [browserEnd(50002)]]])
        const owners = yield* makeOwners(calls)
        if (taken.includes(state)) {
          assert.strictEqual(yield* owners.ownerOf(client(50001), relay), user, `state ${state}`)
        } else {
          assert.deepStrictEqual(
            yield* Effect.flip(owners.ownerOf(client(50001), relay)),
            new OwnerUnknown({ reason: `no process of user ${user} holds it` }),
            `state ${state}`
          )
        }
        assert.strictEqual(yield* owners.ownerOf(client(50002), relay), user)
      }
    }))

  // The Relay holds its end unread and open until the check ends, so it is
  // established, or waits for its own close once the client has closed, as
  // "SocketCalls.libproc on macOS" reads a server's end on macOS 27.2.1; in any
  // other state it is a case only a stand-in can give.
  it.effect("cannot tell a connection's socket when the Engine's own end is in a state no connection being checked is in, and says so", () =>
    Effect.gen(function*() {
      const states = Object.values(TcpState).filter((state) =>
        state !== TcpState.closed && state !== TcpState.established && state !== TcpState.closeWait
      )
      for (const state of states) {
        const { calls } = standIn([[10, [browserEnd(50001)]]], [engineEnd(50001, state)])
        const owners = yield* makeOwners(calls)
        assert.deepStrictEqual(
          yield* Effect.flip(owners.ownerOf(client(50001), relay)),
          new OwnerUnknown({
            reason: "the Engine's own end of the connection is in a state no connection being checked is in"
          }),
          `state ${state}`
        )
      }
    }))

  // A reset socket keeps its ends but leaves its port free, as
  // "SocketCalls.libproc on macOS" reads one on macOS 27.2.1, so the Engine
  // can hold a reset end beside a new connection's with the same ends until
  // its check closes the first; that timing is a race only a stand-in can give.
  it.effect("cannot tell which connection a socket is of when the Engine holds two with its ends, and says so", () =>
    Effect.gen(function*() {
      const twice = [engineEnd(50001, TcpState.closed), engineEnd(50001, TcpState.established)]
      for (const held of [[browserEnd(50001)], []]) {
        const { calls } = standIn([[10, held]], twice)
        const owners = yield* makeOwners(calls)
        assert.deepStrictEqual(
          yield* Effect.flip(owners.ownerOf(client(50001), relay)),
          new OwnerUnknown({ reason: "the Engine holds more than one socket with the connection's ends" }),
          `${held.length} held`
        )
      }
    }))

  // A read of a process's sockets that is not whole, as when a socket closes
  // between the list of its descriptors and the read of its record, is a race
  // that in a test only a stand-in gives on demand.
  it.effect("cannot tell a connection's socket when no read of the Engine's own sockets is whole, and says so", () =>
    Effect.gen(function*() {
      const { calls, read } = standIn([[10, [browserEnd(50001)]]], engineEnds, undefined, [process.pid])
      const owners = yield* makeOwners(calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the Engine's own sockets could not all be read" })
      )
      // Read three times, each time not whole, before it refuses.
      assert.deepStrictEqual(read, [10, process.pid, process.pid, process.pid])
    }))

  // Each read lists the descriptors open as it is made, so the socket that
  // closed during one read is not in the next: the race that cut it short
  // does not hold for the read after it.
  it.effect("reads the Engine's own sockets again when a read is not whole, and takes the first that is", () =>
    Effect.gen(function*() {
      for (const notWhole of [1, 2]) {
        const { calls, read } = standIn(
          [[10, [browserEnd(50001)]]],
          engineEnds,
          undefined,
          (pid, nth) => pid === process.pid && nth < notWhole
        )
        assert.strictEqual(yield* (yield* makeOwners(calls)).ownerOf(client(50001), relay), user, `${notWhole}`)
        assert.deepStrictEqual(read, [10, ...Array.from({ length: notWhole + 1 }, () => process.pid)], `${notWhole}`)
      }
    }))

  // The browser's network process, which opens and closes sockets all the
  // time, gave reads that were not whole on macOS 27.2.1, at 8 and at 24
  // Fetches at once; here a stand-in gives one on demand.
  it.effect("takes a socket found in a read of its holder's that is not whole, whose own record was read whole", () =>
    Effect.gen(function*() {
      const { calls } = standIn([[10, [browserEnd(50001)]]], engineEnds, undefined, [10])
      assert.strictEqual(yield* (yield* makeOwners(calls)).ownerOf(client(50001), relay), user)
      // A socket the read missed, as one whose record came cut short, is not found.
      const { calls: missed } = standIn([[10, []]], engineEnds, undefined, [10])
      assert.deepStrictEqual(
        yield* Effect.flip((yield* makeOwners(missed)).ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: `no process of user ${user} holds it` })
      )
    }))

  // A process ending while its sockets are read is a race only a stand-in
  // can give.
  it.effect("passes over a process that ends while its sockets are read", () =>
    Effect.gen(function*() {
      const { calls } = standIn(
        [[10, [browserEnd(50001)]]],
        [engineEnd(50001, TcpState.established)],
        (pid, nth) => nth === 0 ? { user, started: pid } : undefined
      )
      const owners = yield* makeOwners(calls)
      assert.strictEqual((yield* Effect.flip(owners.ownerOf(client(50001), relay)))._tag, "OwnerUnknown")
    }))

  // The Engine's process holds the server's end of each connection, the
  // client's ends reversed, as "SocketCalls.libproc on macOS" reads both ends
  // of one loopback connection on macOS 27.2.1.
  it.effect("matches a socket by both its ends, and never takes the Engine's own end of the connection for it", () =>
    Effect.gen(function*() {
      const { calls } = standIn([[10, [
        browserEnd(50002),
        { ...browserEnd(50001), remote: { host: "127.0.0.1", port: relay.port + 1 } },
        { ...browserEnd(50001), local: { host: "127.0.0.2", port: 50001 } },
        engineEnd(50001, TcpState.established)
      ]]])
      const owners = yield* makeOwners(calls)
      const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
      assert.deepStrictEqual(error._tag, "OwnerUnknown")
    }))

  // As for another user's connection, which "ProcessSockets.makeOwners on
  // macOS" shows with a process of nobody.
  it.effect("cannot read the user of a socket no process of the user holds, and says so", () =>
    Effect.gen(function*() {
      const { calls } = standIn([[10, [browserEnd(50002)]]], [engineEnd(50001, TcpState.established)])
      const owners = yield* makeOwners(calls)
      const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
      assert.deepStrictEqual(error, new OwnerUnknown({ reason: `no process of user ${user} holds it` }))
    }))

  // The Engine's end of a connection its client reset reads as closed, as
  // "ProcessSockets.makeOwners on macOS" shows; a socket of the same ends
  // still held is a race only a stand-in can give.
  it.effect("says a connection was closed when the Engine's end shows it reset, whether a process holds a socket of its ends or not", () =>
    Effect.gen(function*() {
      for (const held of [[], [browserEnd(50001)]]) {
        const { calls } = standIn([[10, held]], [engineEnd(50001, TcpState.closed)])
        const owners = yield* makeOwners(calls)
        const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
        assert.strictEqual(error._tag, "ConnectionClosed", `${held.length} held`)
      }
    }))

  // The Engine's end then waits for its own close, as
  // "ProcessSockets.makeOwners on macOS" shows for a client that closed before
  // its lookup.
  it.effect("cannot read the user of a connection its client closed or shut for sending, and says so", () =>
    Effect.gen(function*() {
      const { calls } = standIn([[10, []]], [engineEnd(50001, TcpState.closeWait)])
      const owners = yield* makeOwners(calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({
          reason: `no process of user ${user} holds it, and its client's end has closed or stopped sending`
        })
      )
    }))

  // The Engine runs as the browser's user, so its own process is among those
  // the search reads, in whatever order the system lists them.
  it.effect("takes a socket found only with the Engine's end of its connection listed by a read after it", () =>
    Effect.gen(function*() {
      // The Engine's process is read first, before the process that holds
      // the socket, so it is read again after.
      const { calls, read } = standIn([[process.pid, engineEnds], [10, [browserEnd(50001)]]])
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), user)
      assert.deepStrictEqual(read, [process.pid, 10, process.pid])
      // Without the Engine's end listed, the socket found is not taken.
      const { calls: unlisted } = standIn([[10, [browserEnd(50001)]]], [])
      assert.deepStrictEqual(
        yield* Effect.flip((yield* makeOwners(unlisted)).ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the Engine's own end of the connection is not listed" })
      )
    }))

  // Chrome for Testing's network process holds all of a browser's connections
  // to the Relay, as observed on macOS 27.2.1.
  it.effect("reads first the process that held the last socket found", () =>
    Effect.gen(function*() {
      const { calls, read } = standIn([[10, []], [11, []], [12, [browserEnd(50001), browserEnd(50002)]]])
      const owners = yield* makeOwners(calls)
      yield* owners.ownerOf(client(50001), relay)
      assert.deepStrictEqual(read, [10, 11, 12, process.pid])
      read.length = 0
      yield* owners.ownerOf(client(50002), relay)
      assert.deepStrictEqual(read, [12, process.pid])
    }))

  // Counts the calls, which only a stand-in can.
  it.effect("searches once for the lookups that asked before the search began, reading each process once however many it serves", () =>
    Effect.gen(function*() {
      const processes = [10, 11, 12, 13]
      const { calls, read, listed } = standIn(processes.map((pid) => [pid, []]))
      const owners = yield* makeOwners(calls)
      // Ten connections no process of the user holds, as another user's.
      const lookups = Array.from(
        { length: 10 },
        (_, index) => Effect.flip(owners.ownerOf(client(50001 + index), relay))
      )
      const errors = yield* Effect.all(lookups, { concurrency: "unbounded" })
      assert.isTrue(errors.every((error) => error._tag === "OwnerUnknown"))
      // All ten asked before the search began, so one search serves them all,
      // reading every process once, and the Engine's own end of the
      // connections once.
      assert.strictEqual(listed(), 1)
      assert.deepStrictEqual(read, [...processes, process.pid])
    }))

  // A race only a stand-in can give: a connection accepted while the user's
  // processes are being listed, held by a process that list cannot name. The
  // calls are synchronous, as libproc's are, so the search's own call starts
  // the later lookup, and that lookup asks before the call returns because
  // `Effect.runFork` runs a fiber at once up to its first wait; were it only
  // scheduled, it would ask after the search and pass even against a search
  // that lets a lookup join it.
  it.effect("answers a lookup that asks while a search is under way only by a search that began after it", () =>
    Effect.gen(function*() {
      let listings = 0
      let late: Fiber.Fiber<string | number, OwnerUnknown | ConnectionClosed> | undefined
      const { calls } = standIn([[10, [browserEnd(50001)]], [11, [browserEnd(50002)]]])
      const owners = yield* makeOwners({
        ...calls,
        processesOf: (listedUser) => {
          listings += 1
          if (listings > 1) return calls.processesOf(listedUser)
          late = Effect.runFork(owners.ownerOf(client(50002), relay))
          return [10]
        }
      })
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), user)
      // Answered by the search under way, it would find no process of the
      // user's holding its socket, and refuse it.
      assert.strictEqual(yield* Fiber.join(late!), user)
      assert.strictEqual(listings, 2)
    }))

  // As "ProcessSockets.makeOwners without libproc" shows on macOS with a path
  // that does not exist.
  it.effect("cannot read a user when the system's library cannot be opened, and says why", () =>
    Effect.gen(function*() {
      const owners = yield* ProcessSockets.makeOwners(
        user,
        Effect.fail(new SocketCallsUnavailable({ reason: "/usr/lib/libproc.dylib could not be opened" }))
      )
      const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
      assert.deepStrictEqual(
        error,
        new OwnerUnknown({
          reason: "the system's process records cannot be read: /usr/lib/libproc.dylib could not be opened"
        })
      )
    }))

  // A Relay that cannot check a connection's user would serve no Session, so
  // it does not start, as the Relay's tests show.
  it.effect("fails on a Node without the calls", () =>
    Effect.gen(function*() {
      const missing = new NodeWithoutFfi({ system: "macOS", version: "v24.22.1" })
      assert.deepStrictEqual(yield* Effect.flip(ProcessSockets.makeOwners(user, Effect.fail(missing))), missing)
    }))

  // A fallback not observed: macOS listed the user's processes, and answered
  // without failing, in every run.
  it.effect("cannot read a user when the system does not list its processes, or a call fails", () =>
    Effect.gen(function*() {
      const unlisted = yield* makeOwners({
        processesOf: () => undefined,
        tcpSocketsOf: () => ({ sockets: [], whole: true }),
        processOf: () => ({ user, started: 0 })
      })
      assert.deepStrictEqual(
        yield* Effect.flip(unlisted.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: `the system did not list the processes of user ${user}` })
      )
      const failing = yield* makeOwners({
        processesOf: () => [10],
        tcpSocketsOf: () => {
          throw new RangeError("out of range")
        },
        processOf: () => ({ user, started: 0 })
      })
      assert.deepStrictEqual(
        yield* Effect.flip(failing.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the system's process records could not be read: RangeError: out of range" })
      )
    }))
})

// The system's own answers, which only macOS gives.
describe.runIf(process.platform === "darwin")("ProcessSockets.makeOwners on macOS", () => {
  const ownUser = process.getuid?.() ?? -1
  const owners = ProcessSockets.makeOwners(ownUser, SocketCalls.libproc())

  it.live("finds the user of a connection from this process, and from a process it started", () =>
    Effect.gen(function*() {
      const server = yield* holdingServer
      const relayEnd = { host: "127.0.0.1", port: server.port }
      const found = yield* owners
      const here = yield* connectFromHere(server.port)
      yield* server.acceptedFrom(here.localPort ?? 0)
      assert.strictEqual(yield* found.ownerOf(client(here.localPort ?? 0), relayEnd), ownUser)
      const child = yield* connectFromChild(server.port)
      yield* server.acceptedFrom(child.port)
      assert.strictEqual(yield* found.ownerOf(client(child.port), relayEnd), ownUser)
    }))

  it.live.runIf(process.platform === "darwin" && canRunAs("nobody"))(
    "cannot read the user of a connection from another user's process",
    () =>
      Effect.gen(function*() {
        const server = yield* holdingServer
        const other = yield* connectFromChild(server.port, { user: "nobody" })
        yield* server.acceptedFrom(other.port)
        const error = yield* Effect.flip(
          (yield* owners).ownerOf(client(other.port), { host: "127.0.0.1", port: server.port })
        )
        assert.deepStrictEqual(error, new OwnerUnknown({ reason: `no process of user ${ownUser} holds it` }))
      })
  )

  // Run as another account, the check needs that account to read this
  // package and its dependencies, which a home folder may keep from it.
  it.live.runIf(
    process.platform === "darwin" && canRunAs("nobody") &&
      canReadAs("nobody", fileURLToPath(new URL("OwnerCheckProcess.ts", import.meta.url)))
  )("run as another account, admits that account's connection and refuses this one's", () =>
    Effect.gen(function*() {
      const check = yield* checkAs("nobody")
      assert.notStrictEqual(check.user, ownUser)
      yield* connectFromChild(check.port, { user: "nobody" })
      assert.deepStrictEqual(yield* check.next, { _tag: "Found", user: check.user })
      yield* connectFromHere(check.port)
      assert.deepStrictEqual(yield* check.next, {
        _tag: "OwnerUnknown",
        reason: `no process of user ${check.user} holds it`
      })
    }))

  it.live("cannot read the user of a connection its client closed before its lookup, and says so", () =>
    Effect.gen(function*() {
      const server = yield* holdingServer
      const found = yield* owners
      const here = yield* connectFromHere(server.port)
      const port = here.localPort ?? 0
      const accepted = yield* server.acceptedFrom(port)
      here.destroy()
      // Read until the client's close arrives, which leaves the server's end
      // open, as the Relay's is while it checks.
      yield* Effect.callback<void>((resume) => {
        accepted.once("end", () => resume(Effect.void))
        accepted.resume()
      })
      assert.deepStrictEqual(
        yield* Effect.flip(found.ownerOf(client(port), { host: "127.0.0.1", port: server.port })),
        new OwnerUnknown({
          reason: `no process of user ${ownUser} holds it, and its client's end has closed or stopped sending`
        })
      )
    }))

  it.live("says a connection was closed when its client reset it before its lookup", () =>
    Effect.gen(function*() {
      const server = yield* holdingServer
      const found = yield* owners
      const here = yield* connectFromHere(server.port)
      const port = here.localPort ?? 0
      yield* server.acceptedFrom(port)
      here.resetAndDestroy()
      // The reset arrives at once on the loopback, but not before this call returns.
      const error = yield* Effect.flip(found.ownerOf(client(port), { host: "127.0.0.1", port: server.port })).pipe(
        Effect.repeat({
          until: (failure) => failure._tag === "ConnectionClosed",
          schedule: Schedule.spaced("10 millis"),
          times: 100
        })
      )
      assert.strictEqual(error._tag, "ConnectionClosed")
    }))
})

describe("ProcessSockets.makeOwners without libproc", () => {
  it.effect.runIf(hasFfi)(
    "cannot read a user when libproc cannot be opened, and says why",
    () =>
      Effect.gen(function*() {
        const owners = yield* ProcessSockets.makeOwners(user, SocketCalls.libproc("/nonexistent/libproc.dylib"))
        const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
        assert.strictEqual(error._tag, "OwnerUnknown")
        assert.include(
          error._tag === "OwnerUnknown" ? error.reason : "",
          "the system's process records cannot be read: /nonexistent/libproc.dylib could not be opened: "
        )
      })
  )

  it.effect.runIf(!hasFfi)("fails on a Node without node:ffi", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(ProcessSockets.makeOwners(user, SocketCalls.libproc()))
      assert.strictEqual(error._tag, "NodeWithoutFfi")
      assert.strictEqual(error._tag === "NodeWithoutFfi" ? error.version : "", process.version)
    }))
})
