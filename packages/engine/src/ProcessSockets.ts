// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Result } from "effect"
import { canonicalAddress, type Endpoint } from "./Address.ts"
import { type Libproc, type SocketCallsUnavailable, type TcpSocket, TcpState } from "./SocketCalls.ts"
import { ConnectionClosed, type Owners, OwnerUnknown, sharedRead } from "./SocketTable.ts"

/** Whether a socket is the end at `local` of a connection to `remote`. */
const isEnd = (local: Endpoint, remote: Endpoint) => {
  const localHost = canonicalAddress(local.host)
  const remoteHost = canonicalAddress(remote.host)
  return (socket: TcpSocket) =>
    socket.local.port === local.port && socket.remote.port === remote.port &&
    socket.local.host === localHost && socket.remote.host === remoteHost
}

/**
 * A search of one user's processes for a connection's end, shared by every
 * lookup waiting when it starts. It reads a process's sockets only once a
 * lookup needs them, and once for all its lookups: each stops at the process
 * that holds its socket, and looks first among those already read.
 */
interface Search {
  /** The process that holds the end at `local` of a connection to `remote`, if one of the user's does. */
  readonly holderOf: (local: Endpoint, remote: Endpoint) => number | undefined
}

const searchOf = (libproc: Libproc, pids: ReadonlyArray<number>): Search => {
  const read: Array<{ readonly pid: number; readonly sockets: ReadonlyArray<TcpSocket> }> = []
  let next = 0
  const holderOf = (local: Endpoint, remote: Endpoint) => {
    const matches = isEnd(local, remote)
    const known = read.find(({ sockets }) => sockets.some(matches))
    if (known !== undefined) return known.pid
    for (; next < pids.length; next++) {
      const pid = pids[next] ?? 0
      const sockets = libproc.tcpSocketsOf(pid)
      if (sockets === undefined) continue
      read.push({ pid, sockets })
      if (sockets.some(matches)) {
        next++
        return pid
      }
    }
    return undefined
  }
  return { holderOf }
}

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

/** A call of `libproc`'s, which may throw where the system's records are not as read. */
const attempt = <A>(call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) =>
      new OwnerUnknown({ reason: `the system's process records could not be read: ${messageOf(cause)}` })
  })

/**
 * Finds connections' owners on macOS, among the sockets that the processes
 * of `user`, the browser's, hold, through `libproc`. The list of the
 * machine's sockets with their users that macOS's own programs read shows a
 * Node process only its own sockets, and those of no process it starts.
 * macOS does tell a process which sockets each process of its own user
 * holds. So a
 * lookup finds a socket's user only when a process of `user` holds it, and
 * fails with {@link OwnerUnknown} for any other socket, whose user it cannot
 * read, as for a socket Linux's tables do not list. Unlike Linux's tables,
 * this names who holds a socket, not who made it: the two differ only for a
 * socket a process of another user hands to one of `user`'s, which that
 * process must accept.
 *
 * A lookup that finds its socket reads a few processes' sockets, a fraction
 * of a millisecond; one that does not reads every process of the user's. One
 * search serves every lookup waiting when it starts, so that connections of
 * another user, all of which read every process, cost one search for each
 * batch, not one each. It reads first the process that held the last socket
 * found, since the browser's network process holds all of its connections.
 * A lookup fails with {@link ConnectionClosed} when no process of `user`
 * holds the socket and the Engine's own end shows the connection closed at
 * the other.
 */
export const makeOwners = Effect.fn("ProcessSockets.makeOwners")(
  function*(user: number, calls: Effect.Effect<Libproc, SocketCallsUnavailable>) {
    const own = yield* Effect.context()
    const loaded = yield* Effect.result(calls)
    if (Result.isFailure(loaded)) {
      const unavailable = new OwnerUnknown({
        reason: `the system's process records cannot be read: ${loaded.failure.reason}`
      })
      const owners: Owners = { ownerOf: () => Effect.fail(unavailable) }
      return owners
    }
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
        return Effect.succeed(searchOf(libproc, ordered))
      }),
      "ProcessSockets.search",
      own
    )
    const ownerOf = Effect.fn("ProcessSockets.ownerOf")(function*(client: Endpoint, server: Endpoint) {
      const found = yield* search
      const holder = yield* attempt(() => found.holderOf(client, server))
      if (holder !== undefined) {
        lastHolder = holder
        return user
      }
      // The Engine holds the other end, unread, until the lookup ends. Its
      // state shows whether the connection was closed at the client's end,
      // which then no process holds.
      const ownEnd = (yield* attempt(() => libproc.tcpSocketsOf(process.pid)))?.find(isEnd(server, client))
      if (ownEnd?.state === TcpState.closeWait || ownEnd?.state === TcpState.closed) {
        return yield* new ConnectionClosed()
      }
      return yield* new OwnerUnknown({ reason: `no process of user ${user} holds it` })
    })
    const owners: Owners = { ownerOf }
    return owners
  }
)
