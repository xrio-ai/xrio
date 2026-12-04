// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Result } from "effect"
import { canonicalAddress, type Endpoint } from "./Address.ts"
import type { NodeWithoutFfi, SocketCallsUnavailable, TcpTableRow, WindowsCalls } from "./SocketCalls.ts"
import { ConnectionClosed, type Owners, OwnerUnknown, sharedRead } from "./SocketOwners.ts"

/**
 * The row of the end at `local` of a connection to `remote`, among `rows`.
 * Windows lists a connection's ends once; should a table list them twice, a
 * row a process holds wins over one no process holds, and otherwise the
 * first does.
 */
export const find = (rows: ReadonlyArray<TcpTableRow>, local: Endpoint, remote: Endpoint): TcpTableRow | undefined => {
  const localHost = canonicalAddress(local.host)
  const remoteHost = canonicalAddress(remote.host)
  let found: TcpTableRow | undefined
  for (const row of rows) {
    if (
      row.local.port !== local.port || row.remote.port !== remote.port || row.local.host !== localHost ||
      row.remote.host !== remoteHost
    ) continue
    if (row.pid !== 0) return row
    found ??= row
  }
  return found
}

/** A call of the system's, which may throw where its records are not as read. */
const attempt = <A>(call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) => new OwnerUnknown({ reason: `the system's records could not be read: ${String(cause)}` })
  })

/**
 * The account whose connections a Session's port accepts, `account` or else
 * the one the Engine runs as, and who made the sockets of connections, as
 * Windows' TCP table and its processes' records tell, through `calls`.
 */
export interface AccountCheck {
  readonly account: string | undefined
  readonly owners: Owners
}

/**
 * Finds connections' owners on Windows. Its TCP table lists every TCP
 * connection's ends with the process that made the socket and when, and that
 * process's records name the account it runs as, for most other accounts'
 * processes as for the Engine's own. A lookup fails with
 * {@link OwnerUnknown} when the table does not list the socket, or the
 * account cannot be read, and with {@link ConnectionClosed} when the table
 * lists it with no process holding it, or lists neither end of the
 * connection, as after a reset.
 *
 * The table goes on naming the process that made a socket once that process
 * has handed it to another and ended, and Windows gives a free process id to
 * a new process. So a process that the id names now and that started after
 * the socket was made did not make it, and the lookup fails with
 * {@link OwnerUnknown}: otherwise another account's socket, made by a process
 * that ended, would be taken for that of whichever process was given its id.
 * The times are the system's clock, so this rests on that clock not being
 * set back between the two.
 *
 * Each read of the table takes most of a lookup, and grows with the
 * connections closed in the last minutes, which wait in TIME_WAIT, so each is
 * read once for every lookup waiting when the read starts. A socket of either
 * family connected to an IPv4 address is listed in the IPv4 table or in the
 * IPv6 one, so the IPv4 table is read first, and the IPv6 one when the first
 * does not list it.
 *
 * Fails with {@link NodeWithoutFfi} on a Node without the calls, which a
 * newer Node gives. When the calls are there but the system's libraries
 * cannot be opened, every lookup fails with {@link OwnerUnknown}, saying why.
 */
export const makeOwners = Effect.fn("TcpTable.makeOwners")(
  function*(account: string | undefined, calls: Effect.Effect<WindowsCalls, NodeWithoutFfi | SocketCallsUnavailable>) {
    const own = yield* Effect.context()
    const loaded = yield* Effect.result(calls)
    if (Result.isFailure(loaded)) {
      if (loaded.failure._tag === "NodeWithoutFfi") return yield* loaded.failure
      const unavailable = new OwnerUnknown({
        reason: `the system's TCP table or process records cannot be read: ${loaded.failure.reason}`
      })
      const check: AccountCheck = { account, owners: { ownerOf: () => Effect.fail(unavailable) } }
      return check
    }
    const windows = loaded.success
    const tableOf = (family: "IPv4" | "IPv6") =>
      sharedRead(
        Effect.flatMap(attempt(() => windows.connectionsOf(family)), (rows) =>
          rows === undefined
            ? Effect.fail(new OwnerUnknown({ reason: `the system's ${family} TCP table could not be read` }))
            : Effect.succeed(rows)),
        "TcpTable.read",
        own
      )
    const tables = { IPv4: tableOf("IPv4"), IPv6: tableOf("IPv6") }
    const ownerOf = Effect.fn("TcpTable.ownerOf")(function*(client: Endpoint, server: Endpoint) {
      const ipv4 = yield* tables.IPv4
      const found = find(ipv4, client, server)
      const ipv6 = found === undefined ? yield* tables.IPv6 : []
      const row = found ?? find(ipv6, client, server)
      if (row === undefined) {
        // A connection reset leaves neither of its ends listed, where one
        // closed leaves its ends in the table until they time out. The
        // Engine's own end stays listed while the connection lives, since
        // the Engine holds it open until the lookup ends.
        const ownEnd = find(ipv4, server, client) ?? find(ipv6, server, client)
        if (ownEnd === undefined) return yield* new ConnectionClosed()
        return yield* new OwnerUnknown({ reason: "the system's TCP tables do not list it" })
      }
      if (row.pid === 0) return yield* new ConnectionClosed()
      if (row.made === 0n) {
        return yield* new OwnerUnknown({ reason: "the system's TCP table gives no time it was made" })
      }
      const maker = yield* attempt(() => windows.accountOf(row.pid))
      if (maker === undefined) {
        return yield* new OwnerUnknown({
          reason: "the process that made it has ended, or its account cannot be read"
        })
      }
      // A process that started at the very moment the socket was made did
      // not make it either: the times are counted in 100 ns, and no process
      // starts and makes a socket within one count.
      if (maker.started >= row.made) {
        return yield* new OwnerUnknown({
          reason: "the process that made it has ended, and its id names a process started since"
        })
      }
      return maker.account
    })
    const check: AccountCheck = { account: account ?? windows.ownAccount, owners: { ownerOf } }
    return check
  }
)
