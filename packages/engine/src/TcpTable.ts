// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Result } from "effect"
import { canonicalAddress, type Endpoint } from "./Address.ts"
import {
  type NodeWithoutFfi,
  type SocketCallsUnavailable,
  type TcpTableRow,
  type WindowsCalls,
  WindowsTcpState
} from "./SocketCalls.ts"
import { ConnectionClosed, type Owners, OwnerUnknown, sharedRead } from "./SocketOwners.ts"

/** The rows of the ends at `local` of connections to `remote`, among `rows`. */
export const rowsOf = (
  rows: ReadonlyArray<TcpTableRow>,
  local: Endpoint,
  remote: Endpoint
): ReadonlyArray<TcpTableRow> => {
  const localHost = canonicalAddress(local.host)
  const remoteHost = canonicalAddress(remote.host)
  return rows.filter((row) =>
    row.local.port === local.port && row.remote.port === remote.port && row.local.host === localHost &&
    row.remote.host === remoteHost
  )
}

/** The states of a connecting client's socket: established, or closed at its end and waiting for the other's. */
const clientStates: ReadonlySet<number> = new Set([
  WindowsTcpState.established,
  WindowsTcpState.finWait1,
  WindowsTcpState.finWait2
])

/**
 * The states of the Engine's own end of a connection being checked: the
 * Relay holds it unread and open until the check ends, so it is established,
 * or waits for its own close once the client has closed.
 */
const ownStates: ReadonlySet<number> = new Set([WindowsTcpState.established, WindowsTcpState.closeWait])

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
interface AccountCheck {
  readonly account: string | undefined
  readonly owners: Owners
}

/**
 * Finds connections' owners on Windows. Its TCP table lists every TCP
 * connection's ends with its state and the process that made the socket and
 * when, and that process's records name the account it runs as, for most
 * other accounts' processes as for the Engine's own. Each table is read
 * whole, in one call.
 *
 * A lookup gives an account only when it is certain whose the connection
 * is: the tables list one row with the connection's client end, in a state
 * a connecting client's socket is in, made by a process that still runs,
 * started before the socket was made, whose account is read; and one row
 * with the Engine's own end, held by the Engine's process, in a state the
 * end of a connection being checked is in. While that one end lives, no other
 * connection can have the same ends, so the row found is this connection's
 * client end. Every doubt is a refusal, each held by a test named in
 * "TcpTable.makeOwners":
 *
 * - No `node:ffi`: no lookup is made, and the Relay does not start, with
 *   `NodeWithoutFfi` ("fails on a Node without the calls").
 * - The system's libraries cannot be opened, a table cannot be read, or a
 *   call fails: {@link OwnerUnknown} ("cannot read an account when the
 *   system's libraries cannot be opened, and says why", "cannot read an
 *   account when a table cannot be read, or a call fails, and says why").
 * - A row whose ends are not exactly the connection's, the Engine's own end
 *   among them: not taken ("takes a row by both its ends, and never the
 *   Engine's own end for the client's").
 * - Neither end listed, as after a reset, or the client's end listed with no
 *   process holding it, as in TIME_WAIT: {@link ConnectionClosed}, refused
 *   all the same ("says a connection was closed when its end is listed with
 *   no process holding it, or neither end is").
 * - The client's end not listed beside the Engine's: {@link OwnerUnknown}
 *   ("cannot read the account of a socket neither table lists beside the
 *   Engine's end, and says so").
 * - More than one row with the client's end, or with the Engine's own, or
 *   the Engine's own end not listed, or listed as another process's:
 *   {@link OwnerUnknown} ("cannot tell a connection's socket when the tables
 *   list either end more than once, the Engine's own end not at all, or as
 *   another process's, and says so").
 * - The client's end in a state no connecting client's socket is in, or the
 *   Engine's own end in a state no connection being checked is in:
 *   {@link OwnerUnknown} ("takes a row for a connection's only in a state a
 *   connecting client's socket is in, beside the Engine's end in a state of
 *   a connection being checked").
 * - A row with no time it was made: {@link OwnerUnknown} ("cannot read the
 *   account of a socket the table gives no time for").
 * - A maker that has ended, or whose account is closed to the Engine:
 *   {@link OwnerUnknown} ("cannot read the account of a socket whose maker has
 *   ended, or whose account is closed to it").
 * - A process that the maker's id names now and that started at or after the
 *   time the socket was made, since the table goes on naming the maker after
 *   it has handed the socket on and ended, and Windows gives a free id to a
 *   new process: {@link OwnerUnknown} ("takes no account from a process its
 *   maker's id names that started after the socket was made"). The times are
 *   the system's clock, so this rests on that clock not being set back
 *   between the two.
 *
 * A stated limit: the table's rows carry no descriptor, so the row of the
 * Engine's end is the socket the Relay accepted only as that connection's
 * one live end with its ends, not by construction. The Relay holds that
 * socket open until the check ends, and on Windows Server 2025 its row was
 * listed, with the Engine's process, while it lived.
 *
 * Each read of a table takes most of a lookup, and grows with the
 * connections closed in the last minutes, which wait in TIME_WAIT, so each is
 * read once for every lookup waiting when the read starts. A socket of either
 * family connected to an IPv4 address is listed in the IPv4 table or in the
 * IPv6 one, so the IPv4 table is read first, and the IPv6 one when the first
 * does not list both ends.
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
      const listedInIpv4 = rowsOf(ipv4, client, server).length > 0 && rowsOf(ipv4, server, client).length > 0
      const rows = listedInIpv4 ? ipv4 : [...ipv4, ...yield* tables.IPv6]
      const clientRows = rowsOf(rows, client, server)
      const ownRows = rowsOf(rows, server, client)
      // A connection reset leaves neither of its ends listed, where one
      // closed leaves its ends in the table until they time out.
      if (clientRows.length === 0 && ownRows.length === 0) return yield* new ConnectionClosed()
      if (clientRows.length === 0) {
        return yield* new OwnerUnknown({ reason: "the system's TCP tables do not list it" })
      }
      const [row] = clientRows
      if (clientRows.length === 1 && row?.pid === 0) return yield* new ConnectionClosed()
      const [ownRow] = ownRows
      if (row === undefined || clientRows.length > 1) {
        return yield* new OwnerUnknown({ reason: "the system's TCP tables list more than one socket with its ends" })
      }
      if (ownRow === undefined) {
        return yield* new OwnerUnknown({ reason: "the system's TCP tables do not list the Engine's own end of it" })
      }
      if (ownRows.length > 1) {
        return yield* new OwnerUnknown({
          reason: "the system's TCP tables list more than one socket of the Engine's with its ends"
        })
      }
      if (ownRow.pid !== process.pid) {
        return yield* new OwnerUnknown({
          reason: "the system's TCP tables list the Engine's own end as another process's"
        })
      }
      if (!ownStates.has(ownRow.state)) {
        return yield* new OwnerUnknown({
          reason: "the Engine's own end of it is in a state no connection being checked is in"
        })
      }
      if (!clientStates.has(row.state)) {
        return yield* new OwnerUnknown({ reason: "its socket is in a state no connecting client's socket is in" })
      }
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
