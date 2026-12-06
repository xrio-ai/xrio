// SPDX-License-Identifier: AGPL-3.0-only
import { type Context, Deferred, Effect, Result, Schema } from "effect"
import { canonicalAddress, type Endpoint } from "./Address.ts"
import type { NodeWithoutFfi, SocketCallsUnavailable } from "./SocketCalls.ts"

// What every system's way of finding the user of a connection's socket shares:
// the Relay's interface to it, its errors, the reads shared by the lookups
// that wait, and, for the systems whose calls go through `node:ffi`, how
// those calls are made ready and attempted and how a socket is matched to a
// connection's end.

/** The user that holds a socket could not be read. */
export class OwnerUnknown extends Schema.TaggedError<OwnerUnknown>()("OwnerUnknown", {
  reason: Schema.String
}) {}

/**
 * The connecting end of a connection was closed before its owner was read,
 * so the system cannot say whose it was, and no answer sent on it can reach
 * anyone.
 */
export class ConnectionClosed extends Schema.TaggedError<ConnectionClosed>()("ConnectionClosed", {}) {}

/**
 * What `read` reads of the machine's sockets, read for many callers at once:
 * each read serves every caller waiting when it begins, those that asked
 * while it was only scheduled among them. A caller that asks once a read has
 * begun waits for the next, since a read that began before it asked may not
 * list a socket connected since. So the reads follow the time one read
 * takes, not how many callers ask. Each read has a span of its own, named
 * `name`. The fiber that reads runs in `own`, the context the reads were made
 * in, not that of the caller that started it: it serves every caller after
 * that one, whose tracing and log annotations are its own.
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
  // The callers the next read serves, until it begins.
  let waiting: Deferred.Deferred<A, E> | undefined
  // Whether a read is scheduled or under way, so that a caller does not start another.
  let reading = false
  // Takes the callers waiting as the read begins, then reads again for those
  // that asked while it was under way, if any.
  const readNext: Effect.Effect<void> = Effect.suspend(() => {
    const batch = waiting
    waiting = undefined
    if (batch === undefined) {
      reading = false
      return Effect.void
    }
    return traced.pipe(
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(batch, exit)),
      Effect.andThen(readNext)
    )
  })
  return Effect.suspend(() => {
    const batch = waiting ?? Deferred.makeUnsafe<A, E>()
    waiting = batch
    if (reading) {
      return Effect.andThen(Effect.annotateCurrentSpan("socketOwners.waitedForRead", true), Deferred.await(batch))
    }
    reading = true
    // Detached, so that a caller that gives up does not end the read the others wait for.
    return Effect.andThen(
      Effect.forkDetach(Effect.updateContext<void, never, never, never>(readNext, () => own)),
      Deferred.await(batch)
    )
  })
}

/**
 * An operating-system user: by its number on Linux and macOS, and on Windows
 * by its account's security identifier, written as `S-1-5-21-...`.
 */
type User = number | string

/** Who holds the sockets of connections on this machine. */
export interface Owners {
  /**
   * The user of the socket at `client`'s end of a TCP connection to
   * `server`: on Linux and Windows that of the process that made it, and on
   * macOS that of a process that holds it. Fails with {@link OwnerUnknown}
   * when that user cannot be read, and with {@link ConnectionClosed} when the
   * connection was closed at `client`'s end before it could be, which each
   * system's lookup decides by what it can read: on macOS a reset only, since
   * a client's close cannot be told from another user's half-close there.
   *
   * It gives a user only when it is certain the connection is that user's,
   * and fails on every doubt, since the Relay serves a connection it gives
   * the browser's user and closes any other. On macOS and Windows, each
   * lookup lists the ways it can be in doubt beside its code, with the test
   * that holds each.
   */
  readonly ownerOf: (client: Endpoint, server: Endpoint) => Effect.Effect<User, OwnerUnknown | ConnectionClosed>
}

/** Owners that fail every lookup with `unknown`. */
const refusing = (unknown: OwnerUnknown): Owners => ({ ownerOf: () => Effect.fail(unknown) })

/**
 * The calls a lookup makes, made ready by `calls`, or, where they cannot be,
 * as when the system's library cannot be opened, owners that fail every
 * lookup with {@link OwnerUnknown}, saying that `records` cannot be read and
 * why: a Session's port then refuses every connection, and the Engine still
 * starts. On a Node without `node:ffi` it fails with `NodeWithoutFfi`, so
 * that the Engine does not start there.
 */
export const loadCalls = <Calls>(
  calls: Effect.Effect<Calls, NodeWithoutFfi | SocketCallsUnavailable>,
  records: string
): Effect.Effect<Result.Result<Calls, Owners>, NodeWithoutFfi> =>
  calls.pipe(
    Effect.map((ready) => Result.succeed(ready)),
    Effect.catchTag("SocketCallsUnavailable", (unavailable) =>
      Effect.succeed(Result.fail(refusing(
        new OwnerUnknown({ reason: `${records} cannot be read: ${unavailable.reason}` })
      ))))
  )

/**
 * Attempts `call`, one of the system's calls through `node:ffi`, which may
 * throw where the system's records are not as read: a throw fails with
 * {@link OwnerUnknown}, saying that `records` could not be read and why.
 */
export const attemptCall = <A>(records: string, call: () => A): Effect.Effect<A, OwnerUnknown> =>
  Effect.try({
    try: call,
    catch: (cause) => new OwnerUnknown({ reason: `${records} could not be read: ${String(cause)}` })
  })

/** A TCP socket's two ends as a system's records give them, each address written as `canonicalAddress` writes it. */
export interface Ends {
  readonly local: Endpoint
  readonly remote: Endpoint
}

/**
 * Whether a socket is the end at `local` of a connection to `remote`: both
 * its ends are exactly these, so that neither the other end of the same
 * connection nor a connection that shares one end with it is taken for it.
 */
export const isEndOf = (local: Endpoint, remote: Endpoint): (socket: Ends) => boolean => {
  const localHost = canonicalAddress(local.host)
  const remoteHost = canonicalAddress(remote.host)
  return (socket) =>
    socket.local.port === local.port && socket.remote.port === remote.port &&
    socket.local.host === localHost && socket.remote.host === remoteHost
}
