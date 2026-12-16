// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Result } from "effect"
import type { Endpoint } from "./Address.ts"
import {
  type Libproc,
  type NodeWithoutFfi,
  type SocketCallsUnavailable,
  type TcpSocket,
  TcpState
} from "./SocketCalls.ts"
import {
  attemptCall,
  ConnectionClosed,
  isEndOf,
  loadCalls,
  type Owners,
  OwnerUnknown,
  sharedRead
} from "./SocketOwners.ts"

/** The states of a connecting client's socket: established, or closed at its end and waiting for the other's. */
const clientStates: ReadonlySet<number> = new Set([TcpState.established, TcpState.finWait1, TcpState.finWait2])

/**
 * The states of the Engine's own end of a connection being checked: the
 * Relay holds it unread and open until the check ends, so it is established,
 * or waits for its own close once the client has closed.
 */
const ownStates: ReadonlySet<number> = new Set([TcpState.established, TcpState.closeWait])

/** The TCP sockets a process held while it was the same process of `user`'s, and whether all were read. */
type Held = { readonly user: number; readonly sockets: ReadonlyArray<TcpSocket>; readonly whole: boolean } | undefined

/**
 * The sockets `pid` holds, with the user of the process that held them. Its
 * identity is read before and after its sockets, and both must be the same
 * process's: a process id freed and given to another process, of another
 * user, between the list of the user's processes and these reads, would
 * otherwise lend that process's sockets to the user, where the system answers
 * for every user's processes, as it does for the superuser.
 */
const heldBy = (libproc: Libproc, pid: number): Held => {
  const before = libproc.processOf(pid)
  if (before === undefined) return undefined
  const held = libproc.tcpSocketsOf(pid)
  const after = libproc.processOf(pid)
  if (held === undefined || after === undefined) return undefined
  return after.user === before.user && after.started === before.started ? { user: before.user, ...held } : undefined
}

/** A process read in a search, and when: the reads of one search are numbered in their order. */
interface Read {
  readonly pid: number
  readonly order: number
  readonly held: Held
}

/**
 * A search of one user's processes for a connection's end, shared by every
 * lookup waiting when it starts. It reads a process's sockets only once a
 * lookup needs them, and once for all its lookups: each stops at the process
 * that holds its socket, looking first among those already read.
 */
interface Search {
  /** The read of the process that holds the end at `local` of a connection to `remote`, if one of `user`'s does. */
  readonly holderOf: (local: Endpoint, remote: Endpoint) => Read | undefined
  /**
   * The Engine's own ends at `local` of connections to `remote`, as a read
   * later than the read numbered `after` lists them: the search's read of
   * the Engine's process when it is later, and a new one when it is not,
   * read again while it is not whole, up to `ownReads` reads in all;
   * undefined when none of them is whole, so that an end may be missing.
   */
  readonly ownEndsOf: (local: Endpoint, remote: Endpoint, after: number) => ReadonlyArray<TcpSocket> | undefined
}

/**
 * How many reads of the Engine's own sockets a lookup makes, at most, for
 * one that is whole. A read comes out not whole when any socket of the
 * Engine's closes between the list of its descriptors and the read of that
 * socket's record, a race with connections that are not the one checked,
 * which an Engine serving busy pages meets often: one read alone refused the
 * browser's own connections for it. Every read lists only the descriptors
 * open as it is made, so a later read does not meet a socket that closed
 * before it. When none of them is whole, the lookup refuses the connection,
 * as it refuses on every other doubt.
 */
const ownReads = 3

const searchOf = (libproc: Libproc, user: number, pids: ReadonlyArray<number>): Search => {
  const reads = new Map<number, Read>()
  let order = 0
  const readNow = (pid: number) => {
    const read: Read = { pid, order: order++, held: heldBy(libproc, pid) }
    reads.set(pid, read)
    return read
  }
  const holderOf = (local: Endpoint, remote: Endpoint) => {
    // A connecting client's socket is established, or has closed its own end
    // and waits for the other's. Any other socket with the same ends is not
    // this connection's: a reset one keeps its ends but leaves its port free,
    // so another user's new connection can have them; one in TIME_WAIT has
    // no connection left, and TCP's rules let a new one take over its ends in
    // some cases (RFC 1122, 4.2.2.13), which was not seen on macOS for a
    // socket a process still holds.
    const isEnd = isEndOf(local, remote)
    const matches = (socket: TcpSocket) => clientStates.has(socket.state) && isEnd(socket)
    for (const pid of pids) {
      const read = reads.get(pid) ?? readNow(pid)
      if (read.held !== undefined && read.held.user === user && read.held.sockets.some(matches)) return read
    }
    return undefined
  }
  const ownEndsOf = (local: Endpoint, remote: Endpoint, after: number) => {
    const known = reads.get(process.pid)
    let read = known !== undefined && known.order > after ? known : readNow(process.pid)
    for (let reread = 1; reread < ownReads && read.held !== undefined && !read.held.whole; reread++) {
      read = readNow(process.pid)
    }
    if (read.held !== undefined && !read.held.whole) return undefined
    return read.held?.sockets.filter(isEndOf(local, remote)) ?? []
  }
  return { holderOf, ownEndsOf }
}

/** A call of `libproc`'s, which may throw where the system's records are not as read. */
const attempt = <A>(call: () => A) => attemptCall("the system's process records", call)

/**
 * Finds connections' owners on macOS, among the sockets that the processes
 * of `user`, the browser's, hold, through `libproc`. The list of the
 * machine's sockets with their users that macOS's own programs read shows a
 * Node process only its own sockets, and those of no process it starts.
 * macOS does tell a process which sockets each process of its own user
 * holds. So a lookup finds a socket's user only when a process of `user`
 * holds it. Unlike Linux's tables, this names who holds a socket, not who
 * made it: the two differ only for a socket a process of another user hands
 * to one of `user`'s, which that process must accept.
 *
 * A lookup gives `user` only when it is certain the connection is `user`'s:
 * a process of `user`'s, the same process before and after its sockets are
 * read, holds a socket whose two ends are exactly the connection's, in a
 * state a connecting client's socket is in, and a whole read of the
 * Engine's own sockets, made after that socket's, lists one socket with
 * the connection's ends, in a state the end of a connection being checked
 * is in. While that one end lives, no other connection can have the same
 * ends, so the socket found is this connection's client end. Every doubt is
 * a refusal, each held by a test named in "ProcessSockets.makeOwners":
 *
 * - No `node:ffi`: no lookup is made, and the Relay does not start, with
 *   `NodeWithoutFfi` ("fails on a Node without the calls").
 * - The system's library cannot be opened, the user's processes are not
 *   listed, or a call fails: {@link OwnerUnknown} ("cannot read a user when
 *   the system's library cannot be opened, and says why", "cannot read a
 *   user when the system does not list its processes, or a call fails").
 * - A process the system does not answer for, or that is another user's,
 *   another process by the time its sockets are read, or ends meanwhile: its
 *   sockets are not taken ("passes over a process the system does not answer
 *   for", "takes no socket from a process its id no longer names, or that is
 *   another user's", "passes over a process that ends while its sockets are
 *   read").
 * - A socket whose ends are not exactly the connection's, the Engine's own
 *   end among them: not taken ("matches a socket by both its ends, and never
 *   takes the Engine's own end of the connection for it").
 * - A socket in a state no connecting client's socket is in, as closed after
 *   a reset, which keeps its ends but leaves its port free, or TIME_WAIT,
 *   whose ends TCP's rules let a new connection take over in some cases: not
 *   taken ("never takes a socket in the closed state, as a reset one is, for
 *   a connection with its ends", "takes a socket for a connection's only in a
 *   state a connecting client's socket is in").
 * - No process of `user` holds a socket that is taken: {@link OwnerUnknown},
 *   as for another user's connection ("cannot read the user of a socket no
 *   process of the user holds, and says so"), and with its own reason when
 *   the Engine's end shows the client closed or stopped sending, which only
 *   the client's end tells apart from another user's half-close ("cannot read
 *   the user of a connection its client closed or shut for sending, and says
 *   so").
 * - Reads of the Engine's own sockets none of which is whole, of the few it
 *   makes in a row (`ownReads`), so that its end of this connection may be
 *   the one missing: {@link OwnerUnknown} ("cannot tell a connection's socket
 *   when no read of the Engine's own sockets is whole, and says so"; "reads
 *   the Engine's own sockets again when a read is not whole, and takes the
 *   first that is"). A read of a process of `user`'s that is not
 *   whole is no doubt about a socket found in it: a record cut short is never
 *   read as a socket ("SocketCalls.parseSocket: reads nothing from a record
 *   of another kind of socket, or cut short"), so what is not whole is the
 *   list, never a socket found, whose record was read whole; one it missed is
 *   refused as not found ("takes a socket found in a read of its holder's
 *   that is not whole, whose own record was read whole").
 * - The Engine's own end is not listed: {@link OwnerUnknown} ("takes a socket
 *   found only with the Engine's end of its connection listed by a read after
 *   it"); one read before the socket found is read again.
 * - The Engine holds more than one socket with the connection's ends, as a
 *   reset one beside a new one: {@link OwnerUnknown} ("cannot tell which
 *   connection a socket is of when the Engine holds two with its ends, and
 *   says so").
 * - The Engine's one end is reset: {@link ConnectionClosed}, refused all the
 *   same ("says a connection was closed when the Engine's end shows it reset,
 *   whether a process holds a socket of its ends or not").
 * - The Engine's one end is in a state the end of a connection being
 *   checked is not in, which is neither established nor waiting for its own
 *   close: {@link OwnerUnknown} ("cannot tell a connection's socket when the
 *   Engine's own end is in a state no connection being checked is in, and
 *   says so").
 *
 * A stated limit: the Engine's end is found among its sockets by the
 * connection's two ends, not by the descriptor of the socket the Relay
 * accepted. A whole read lists that socket, since the Relay holds it open
 * until the check ends, and on macOS 27.2.1 its record read as a TCP socket
 * with its ends after a reset too. That macOS writes its record so in every
 * state it can reach, for as long as it can still give queued data, was not
 * shown; should it not, another socket of the Engine's with the same ends,
 * one whose connection is gone, would stand for it.
 *
 * A lookup that finds its socket reads a few processes' sockets, a fraction
 * of a millisecond; one that does not reads every process of the user's. One
 * search serves every lookup waiting when it starts, so that connections of
 * another user, all of which read every process, cost one search for each
 * batch, not one each. It reads first the process that held the last socket
 * found, since the browser's network process holds all of its connections.
 */
export const makeOwners = Effect.fn("ProcessSockets.makeOwners")(
  function*(user: number, calls: Effect.Effect<Libproc, NodeWithoutFfi | SocketCallsUnavailable>) {
    const own = yield* Effect.context()
    const loaded = yield* loadCalls(calls, "the system's process records")
    if (Result.isFailure(loaded)) return loaded.failure
    const libproc = loaded.success
    let lastHolder: number | undefined
    const search = sharedRead(
      Effect.flatMap(attempt(() => libproc.processesOf(user)), (pids) => {
        if (pids === undefined) {
          return Effect.fail(new OwnerUnknown({ reason: `the system did not list the processes of user ${user}` }))
        }
        const first = lastHolder
        const ordered = first !== undefined && pids.includes(first)
          ? [first, ...pids.filter((pid) => pid !== first)]
          : pids
        return Effect.succeed(searchOf(libproc, user, ordered))
      }),
      "ProcessSockets.search",
      own
    )
    const ownerOf = Effect.fn("ProcessSockets.ownerOf")(function*(client: Endpoint, server: Endpoint) {
      const found = yield* search
      const holder = yield* attempt(() => found.holderOf(client, server))
      // The Engine holds the other end, unread, until the lookup ends: read
      // after the socket found, it shows that socket is this connection's.
      const ownEnds = yield* attempt(() => found.ownEndsOf(server, client, holder?.order ?? -1))
      if (ownEnds === undefined) {
        return yield* new OwnerUnknown({ reason: "the Engine's own sockets could not all be read" })
      }
      if (ownEnds.length > 1) {
        return yield* new OwnerUnknown({ reason: "the Engine holds more than one socket with the connection's ends" })
      }
      const [ownEnd] = ownEnds
      if (ownEnd?.state === TcpState.closed) return yield* new ConnectionClosed()
      if (ownEnd !== undefined && !ownStates.has(ownEnd.state)) {
        return yield* new OwnerUnknown({
          reason: "the Engine's own end of the connection is in a state no connection being checked is in"
        })
      }
      if (holder !== undefined) {
        if (ownEnd === undefined) {
          return yield* new OwnerUnknown({ reason: "the Engine's own end of the connection is not listed" })
        }
        lastHolder = holder.pid
        return user
      }
      return yield* new OwnerUnknown({
        reason: ownEnd?.state === TcpState.closeWait
          ? `no process of user ${user} holds it, and its client's end has closed or stopped sending`
          : `no process of user ${user} holds it`
      })
    })
    const owners: Owners = { ownerOf }
    return owners
  }
)
