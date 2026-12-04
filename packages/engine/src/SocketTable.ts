// SPDX-License-Identifier: AGPL-3.0-only
import { type Context, Deferred, Effect, FileSystem, Schema } from "effect"
import { endianness } from "node:os"
import { addressBytes, addressOfBytes, type Endpoint } from "./Address.ts"

/**
 * One TCP socket as Linux lists it in `/proc/net/tcp` or `/proc/net/tcp6`:
 * its two ends, and who holds it.
 */
export interface Entry {
  readonly local: Endpoint
  readonly remote: Endpoint
  /** The operating-system user the socket belongs to, by its number. */
  readonly user: number
  /**
   * The socket's inode, or 0 once no process holds the socket, as after a
   * connection's close. The user Linux lists for such a socket need not be
   * the one that held it, and in TIME_WAIT it is 0.
   */
  readonly inode: number
}

/** The byte order Linux writes a table's addresses in: the machine's own. */
export type ByteOrder = "BE" | "LE"

// An entry's line: its number, its ends, its state, two queue and timer
// fields, its retransmissions, then its user, its timeout and its inode.
// Linux writes each address as the 32-bit words it stores, in the machine's
// byte order, and each port as a number.
const entryLine =
  /^\s*\d+:\s+([\dA-F]{8}|[\dA-F]{32}):([\dA-F]{4})\s+([\dA-F]{8}|[\dA-F]{32}):([\dA-F]{4})\s+[\dA-F]{2}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\d+\s+(\d+)(?:\s|$)/

/** An address as a table writes it, in canonical form, an IPv4 one in IPv6 form as IPv4. */
const addressOf = (hex: string, byteOrder: ByteOrder): string => {
  const bytes = Buffer.from(hex, "hex")
  return addressOfBytes(byteOrder === "LE" ? bytes.swap32() : bytes)
}

const endpointOf = (address: string, port: string, byteOrder: ByteOrder): Endpoint => ({
  host: addressOf(address, byteOrder),
  port: Number.parseInt(port, 16)
})

/**
 * The entries of `/proc/net/tcp` or `/proc/net/tcp6`, read in `byteOrder`.
 * A line that is not an entry, such as the header, is left out, so that a
 * table this cannot read lists nothing rather than something wrong.
 */
export const parse = (table: string, byteOrder: ByteOrder): ReadonlyArray<Entry> =>
  table.split("\n").flatMap((line) => {
    const match = entryLine.exec(line)
    if (match === null) return []
    const [, localAddress = "", localPort = "", remoteAddress = "", remotePort = "", user = "", inode = ""] = match
    const entry: Entry = {
      local: endpointOf(localAddress, localPort, byteOrder),
      remote: endpointOf(remoteAddress, remotePort, byteOrder),
      user: Number(user),
      inode: Number(inode)
    }
    return Number.isSafeInteger(entry.user) && Number.isSafeInteger(entry.inode) ? [entry] : []
  })

/** An address's bytes, with an IPv4 address given in IPv6 form as IPv4. */
const bytesOf = (host: string): ReadonlyArray<number> | undefined => {
  const bytes = addressBytes(host)
  const mapped = bytes?.length === 16 && bytes.slice(0, 12).every((byte, index) => byte === (index < 10 ? 0 : 0xff))
  return mapped ? bytes.slice(12) : bytes
}

/** IPv4's four bytes in IPv6 form, as `tcp6` lists an IPv6 socket connected to an IPv4 address. */
const inIpv6Form = (bytes: ReadonlyArray<number>): ReadonlyArray<number> =>
  bytes.length === 4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...bytes] : bytes

/** An end as Linux writes it: the address's 32-bit words in `byteOrder`, then the port, in upper-case hex. */
const writtenEnd = (bytes: ReadonlyArray<number>, port: number, byteOrder: ByteOrder) => {
  const buffer = Buffer.from(bytes)
  const address = (byteOrder === "LE" ? buffer.swap32() : buffer).toString("hex").toUpperCase()
  return `${address}:${port.toString(16).toUpperCase().padStart(4, "0")}`
}

/**
 * How a table can write a socket's two ends, after its number: both in four
 * bytes, as `tcp` does, or both in sixteen, as `tcp6` does, with an IPv4
 * address in IPv6 form.
 */
const writtenEnds = (local: Endpoint, remote: Endpoint, byteOrder: ByteOrder): ReadonlyArray<string> => {
  const localBytes = bytesOf(local.host)
  const remoteBytes = bytesOf(remote.host)
  if (localBytes === undefined || remoteBytes === undefined) return []
  const ends = (localAddress: ReadonlyArray<number>, remoteAddress: ReadonlyArray<number>) =>
    `: ${writtenEnd(localAddress, local.port, byteOrder)} ${writtenEnd(remoteAddress, remote.port, byteOrder)} `
  const wide = ends(inIpv6Form(localBytes), inIpv6Form(remoteBytes))
  return localBytes.length === 4 && remoteBytes.length === 4 ? [ends(localBytes, remoteBytes), wide] : [wide]
}

/**
 * The entry of the socket whose ends are `local` and `remote`, in a table
 * read in `byteOrder`. It finds the entry's line by how Linux writes its
 * ends and reads that line alone, since a table may list tens of thousands
 * of sockets and reading every line would delay each connection checked.
 * Linux lists a connection's ends once; should a table list them twice, an
 * entry a process holds wins over one no process holds, and otherwise the
 * first does.
 */
export const find = (
  table: string,
  byteOrder: ByteOrder,
  local: Endpoint,
  remote: Endpoint
): Entry | undefined => {
  const found: Array<Entry> = []
  for (const ends of writtenEnds(local, remote, byteOrder)) {
    for (let at = table.indexOf(ends); at !== -1; at = table.indexOf(ends, at + ends.length)) {
      const end = table.indexOf("\n", at)
      const [entry] = parse(table.slice(table.lastIndexOf("\n", at) + 1, end === -1 ? undefined : end), byteOrder)
      if (entry !== undefined) found.push(entry)
    }
  }
  return found.find((entry) => entry.inode !== 0) ?? found[0]
}

/** The user that holds a socket could not be read. */
export class OwnerUnknown extends Schema.TaggedError<OwnerUnknown>()("OwnerUnknown", {
  reason: Schema.String
}) {}

/**
 * The connecting end of a connection was closed before its owner was read:
 * the table lists it with no process holding it, so it cannot say whose it
 * was, and no answer sent on it can reach anyone.
 */
export class ConnectionClosed extends Schema.TaggedError<ConnectionClosed>()("ConnectionClosed", {}) {}

/**
 * What `read` reads of the machine's sockets, read for many callers at once:
 * each read serves every caller waiting when it starts. A caller that asks
 * while a read is under way waits for the next, since a read that started
 * before it asked may not list a socket connected since. So the reads follow
 * the time one read takes, not how many callers ask. Each read has a span of
 * its own, named `name`. The fiber that reads runs in `own`, the context the
 * reads were made in, not that of the caller that started it: it serves
 * every caller after that one, whose tracing and log annotations are its own.
 */
export const sharedRead = <A, E>(
  read: Effect.Effect<A, E>,
  name: string,
  own: Context.Context<never>
): Effect.Effect<A, E> => {
  // A span of its own for each read, so that a trace counts the reads and
  // shows none under a lookup that did not ask for it, since one fiber reads
  // for every batch in turn; a lookup that waits marks its own span.
  const traced = Effect.withSpan(read, name, { root: true })
  // The callers waiting for the next read, while one is under way.
  let waiting: Deferred.Deferred<A, E> | undefined
  let reading = false
  // Reads for `batch`, then for the callers that asked meanwhile, if any.
  const readFor = (batch: Deferred.Deferred<A, E>): Effect.Effect<void> =>
    traced.pipe(
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(batch, exit)),
      Effect.andThen(Effect.suspend(() => {
        const next = waiting
        waiting = undefined
        reading = next !== undefined
        return next === undefined ? Effect.void : readFor(next)
      }))
    )
  return Effect.suspend(() => {
    const batch = waiting ?? Deferred.makeUnsafe<A, E>()
    if (reading) {
      waiting = batch
      return Effect.andThen(Effect.annotateCurrentSpan("socketTable.waitedForRead", true), Deferred.await(batch))
    }
    reading = true
    // Detached, so that a caller that gives up does not end the read the others wait for.
    return Effect.andThen(
      Effect.forkDetach(Effect.updateContext<void, never, never, never>(readFor(batch), () => own)),
      Deferred.await(batch)
    )
  })
}

/** Who holds the sockets of connections on this machine. */
export interface Owners {
  /**
   * The user, by its number, whose process holds the socket at `client`'s
   * end of a TCP connection to `server`. Fails with {@link OwnerUnknown} when
   * that user cannot be read, and with {@link ConnectionClosed} when the
   * connection was closed at `client`'s end before it could be.
   */
  readonly ownerOf: (client: Endpoint, server: Endpoint) => Effect.Effect<number, OwnerUnknown | ConnectionClosed>
}

/**
 * Finds connections' owners as Linux lists sockets in `directory`,
 * `/proc/net` by default, for the network namespace of the process reading
 * it. A table lists every socket of the namespace, among them, for a
 * minute after each connection closes, the end that closed it first, which
 * waits in TIME_WAIT; a connection on the loopback has both its ends in the
 * namespace, so each one closed leaves one. The table therefore grows with
 * the rate of connections, and reading it takes most of a lookup, so each
 * table is read once for every lookup waiting when the read starts. A socket
 * of either family connected to an IPv4 address is listed in `tcp` or in
 * `tcp6`, so `tcp` is read first, and `tcp6` when `tcp` does not list it. A
 * lookup fails with {@link OwnerUnknown} when a table cannot be read or
 * neither lists the socket, and with {@link ConnectionClosed} when it is
 * listed with no process holding it.
 */
export const makeOwners = Effect.fn("SocketTable.makeOwners")(function*(directory: string = "/proc/net") {
  const fileSystem = yield* FileSystem.FileSystem
  const own = yield* Effect.context()
  const tables = ["tcp", "tcp6"].map((name) =>
    sharedRead(
      fileSystem.readFileString(`${directory}/${name}`).pipe(
        Effect.mapError((error) =>
          new OwnerUnknown({ reason: `${directory}/${name} could not be read: ${error.message}` })
        )
      ),
      "SocketTable.read",
      own
    )
  )
  const ownerOf = Effect.fn("SocketTable.ownerOf")(function*(client: Endpoint, server: Endpoint) {
    for (const read of tables) {
      const entry = find(yield* read, endianness(), client, server)
      if (entry === undefined) continue
      if (entry.inode === 0) return yield* new ConnectionClosed()
      return entry.user
    }
    return yield* new OwnerUnknown({ reason: `${directory} lists no such connection` })
  })
  const owners: Owners = { ownerOf }
  return owners
})
