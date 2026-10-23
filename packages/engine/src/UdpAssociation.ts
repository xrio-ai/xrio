// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Relay's side of a UDP association: one HTTP/1.1 connection from the
 * browser, upgraded to bound UDP proxying, that carries one WebRTC socket's
 * datagrams, each with its peer's address; and the ways those datagrams
 * leave by the Session's Route, and come back.
 */
import { Cause, Effect, FiberSet, Queue, type Scope } from "effect"
import { createSocket, type Socket as UdpSocket } from "node:dgram"
import { isIP } from "node:net"
import type { Duplex } from "node:stream"
import { canonicalAddress, type Endpoint } from "./Address.ts"
import * as ConnectUdp from "./ConnectUdp.ts"
import * as Socks5 from "./Socks5.ts"

/** How an association's datagrams leave and come back. */
export interface Way {
  /** Sends a datagram to its peer, an address. Drops it when it cannot, as UDP may. */
  readonly send: (datagram: ConnectUdp.Datagram) => void
  /** The datagrams that come back, each with its peer. It ends when the way closes. */
  readonly received: Queue.Dequeue<ConnectUdp.Datagram, Cause.Done>
  /**
   * The bytes the way's own UDP sockets have sent and received, as a metered
   * source counts them. A way's TCP connections are counted where they open.
   */
  readonly carried: () => number
}

// Datagrams wait in queues no longer than this, beyond which UDP drops them.
const queueLength = 1024
// The longest UDP payload over IPv4, and so the longest the Relay carries.
const maxPayload = 65_507
// A DATAGRAM capsule's context, IP version, address and port, and payload.
const maxCapsule = 8 + 1 + 16 + 2 + maxPayload
// The peers a way through CONNECT-UDP opens tunnels to, and the datagrams
// for one that wait while its tunnel opens.
const maxTunnels = 64
const maxWaiting = 16
// What a stream may hold unsent, beyond which its datagrams are dropped, as
// UDP drops them when a receiver stops reading.
const maxUnsent = 1024 * 1024

/** The addresses the Relay's own UDP sockets bind, for each IP version. */
export interface LocalAddresses {
  readonly v4: string
  readonly v6: string
}

/** The wildcard addresses, on which the system picks each datagram's route, as for a WebRTC socket on the machine. */
export const wildcard: LocalAddresses = { v4: "0.0.0.0", v6: "::" }

/** Writes `bytes`, a datagram, to `stream`, unless the stream already holds as much unsent as it may. */
const writeDatagram = (stream: Duplex, bytes: Uint8Array): void => {
  if (stream.writableLength < maxUnsent) stream.write(bytes)
}

/** A copy of `bytes`, which may be a view of a buffer that the next read reuses. */
const copied = (bytes: Uint8Array): Uint8Array => Uint8Array.from(bytes)

/**
 * Reads the capsules that a stream's chunks carry, passing each to
 * `onCapsule`, whose value is valid only during the call. Returns, for each
 * chunk, whether the stream still holds capsules: false once it holds what
 * no capsule is.
 */
const capsuleReader = (onCapsule: (capsule: ConnectUdp.Capsule) => void) => {
  let buffered: Uint8Array = new Uint8Array(0)
  return (chunk: Uint8Array): boolean => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    for (;;) {
      const parsed = ConnectUdp.readCapsule(buffered, maxCapsule)
      if (parsed._tag === "Incomplete") return true
      if (parsed._tag === "Malformed") return false
      onCapsule(parsed.value)
      buffered = buffered.subarray(parsed.length)
    }
  }
}

/** A UDP socket's sends, which report their errors to a callback rather than throwing, as a closed socket would. */
const sender = (socket: UdpSocket) => {
  let open = true
  socket.on("close", () => {
    open = false
  })
  // A failed datagram is dropped, as UDP drops it.
  socket.on("error", () => undefined)
  return (payload: Uint8Array, port?: number, host?: string) => {
    if (!open) return
    if (port === undefined) socket.send(payload, () => undefined)
    else socket.send(payload, port, host, () => undefined)
  }
}

/**
 * From the machine, for a Direct Session: one socket for each IP version, on
 * `local`'s address and a port the system picks, made at its first datagram,
 * as a WebRTC socket on the machine is.
 */
export const fromMachine = Effect.fn("UdpAssociation.fromMachine")(
  function*(local: LocalAddresses): Effect.fn.Return<Way, never, Scope.Scope> {
    const received = yield* Queue.dropping<ConnectUdp.Datagram, Cause.Done>(queueLength)
    const sockets = new Map<number, { readonly socket: UdpSocket; readonly send: ReturnType<typeof sender> }>()
    let carried = 0
    const socketFor = (family: 4 | 6) => {
      const existing = sockets.get(family)
      if (existing !== undefined) return existing
      const socket = createSocket({ type: family === 4 ? "udp4" : "udp6", ipv6Only: family === 6 })
      socket.on("message", (payload, info) => {
        carried += payload.length
        const host = canonicalAddress(info.address) ?? info.address
        Queue.offerUnsafe(received, { peer: { host, port: info.port }, payload })
      })
      socket.bind(0, family === 4 ? local.v4 : local.v6)
      const made = { socket, send: sender(socket) }
      sockets.set(family, made)
      return made
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const { socket } of sockets.values()) socket.close()
        Queue.endUnsafe(received)
      })
    )
    const way: Way = {
      send: ({ peer, payload }) => {
        const family = isIP(peer.host)
        if (family !== 4 && family !== 6) return
        carried += payload.length
        socketFor(family).send(payload, peer.port, peer.host)
      },
      received,
      carried: () => carried
    }
    return way
  }
)

/**
 * Through a SOCKS5 source's UDP relay at `relay`, an address and a port other
 * than 0, which the source keeps for as long as `control`, the association's
 * connection to it, stays open. The socket, on `local`'s address, is
 * connected to the relay, so only the relay's datagrams come in.
 */
export const throughSocks5 = Effect.fn("UdpAssociation.throughSocks5")(function*(
  control: Duplex,
  relay: Endpoint,
  local: LocalAddresses
): Effect.fn.Return<Way, never, Scope.Scope> {
  const received = yield* Queue.dropping<ConnectUdp.Datagram, Cause.Done>(queueLength)
  const family = isIP(relay.host) === 6 ? 6 : 4
  const socket = createSocket(family === 6 ? "udp6" : "udp4")
  const send = sender(socket)
  let carried = 0
  socket.on("message", (bytes) => {
    const datagram = Socks5.readUdpDatagram(bytes)
    if (datagram === undefined) return
    carried += bytes.length
    Queue.offerUnsafe(received, datagram)
  })
  const end = () => Queue.endUnsafe(received)
  control.once("close", end)
  socket.once("close", end)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      socket.close()
      control.destroy()
      end()
    })
  )
  yield* Effect.callback<void>((resume) => {
    socket.bind(
      0,
      family === 6 ? local.v6 : local.v4,
      () => socket.connect(relay.port, relay.host, () => resume(Effect.void))
    )
  })
  const way: Way = {
    send: ({ peer, payload }) => {
      const bytes = Socks5.udpDatagram(peer, payload)
      if (bytes === undefined) return
      carried += bytes.length
      send(bytes)
    },
    received,
    carried: () => carried
  }
  return way
})

/** A tunnel to one peer through CONNECT-UDP: still opening, with what waits for it, open, or refused. */
type Tunnel =
  | { readonly _tag: "Opening"; readonly waiting: Array<Uint8Array> }
  | { readonly _tag: "Open"; readonly socket: Duplex }
  | { readonly _tag: "Refused" }

/**
 * Through an HTTP source's CONNECT-UDP tunnels (RFC 9298), one for each peer,
 * which `openTunnel` opens at the peer's first datagram and returns with
 * what the source sent after its answer. Datagrams for a peer whose tunnel
 * is opening wait for it, and a peer whose tunnel the source refused gets
 * none.
 */
export const throughTunnels = Effect.fn("UdpAssociation.throughTunnels")(function*(
  openTunnel: (peer: Endpoint) => Effect.Effect<{ readonly socket: Duplex; readonly rest: Uint8Array }, unknown>
): Effect.fn.Return<Way, never, Scope.Scope> {
  const received = yield* Queue.dropping<ConnectUdp.Datagram, Cause.Done>(queueLength)
  const run = yield* FiberSet.makeRuntime<never, void, never>()
  const tunnels = new Map<string, Tunnel>()
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const tunnel of tunnels.values()) if (tunnel._tag === "Open") tunnel.socket.destroy()
      Queue.endUnsafe(received)
    })
  )
  const open = (key: string, peer: Endpoint, waiting: Array<Uint8Array>) =>
    openTunnel(peer).pipe(
      Effect.match({
        onFailure: () => {
          tunnels.set(key, { _tag: "Refused" })
        },
        onSuccess: ({ socket, rest }) => {
          tunnels.set(key, { _tag: "Open", socket })
          socket.once("close", () => tunnels.delete(key))
          const read = capsuleReader(({ type, value }) => {
            if (type !== ConnectUdp.capsuleTypes.datagram) return
            const datagram = ConnectUdp.readHttpDatagram(value)
            // Context 0 is the tunnel's own peer (RFC 9298, section 5).
            if (datagram?.contextId !== 0) return
            Queue.offerUnsafe(received, { peer, payload: copied(datagram.rest) })
          })
          const onData = (chunk: Uint8Array) => {
            if (!read(chunk)) socket.destroy()
          }
          if (rest.length > 0) onData(rest)
          socket.on("data", onData)
          for (const payload of waiting) writeDatagram(socket, ConnectUdp.contextDatagram(0, payload))
        }
      })
    )
  const way: Way = {
    send: ({ peer, payload }) => {
      const key = `${peer.host} ${peer.port}`
      const tunnel = tunnels.get(key)
      if (tunnel === undefined) {
        if (tunnels.size >= maxTunnels) return
        const waiting = [copied(payload)]
        tunnels.set(key, { _tag: "Opening", waiting })
        run(open(key, peer, waiting))
      } else if (tunnel._tag === "Open") {
        writeDatagram(tunnel.socket, ConnectUdp.contextDatagram(0, payload))
      } else if (tunnel._tag === "Opening" && tunnel.waiting.length < maxWaiting) {
        tunnel.waiting.push(copied(payload))
      }
    },
    received,
    carried: () => 0
  }
  return way
})

/** Ends once `client` has closed. */
const closed = (client: Duplex) =>
  Effect.callback<void>((resume) => {
    const onClose = () => resume(Effect.void)
    client.once("close", onClose)
    if (client.destroyed) onClose()
    return Effect.sync(() => client.off("close", onClose))
  })

/**
 * Serves an association on `client`, the browser's connection, whose request
 * the Relay accepted, after `head`, what the browser sent after it. Answers
 * the request, then carries each datagram the browser sends to a peer that
 * `allowed` lets through by `way`, and each datagram `way` brings back from
 * such a peer to the browser, until the browser or the way closes. A
 * connection that breaks the bound form's rules is closed.
 */
export const serve = Effect.fn("UdpAssociation.serve")(function*(
  client: Duplex,
  head: Uint8Array,
  way: Way,
  allowed: (address: string) => Effect.Effect<boolean>
) {
  const outbound = yield* Queue.dropping<ConnectUdp.Datagram>(queueLength)
  // The browser's uncompressed context, once it has assigned one.
  let context: number | undefined
  // An answer to a capsule. A browser that keeps asking while it stops
  // reading the answers is closed rather than answered without end.
  const answer = (bytes: Uint8Array) => {
    if (client.writableLength < maxUnsent) client.write(bytes)
    else client.destroy()
  }
  // Reads one capsule, and says whether the browser keeps to the bound form's rules.
  const onCapsule = ({ type, value }: ConnectUdp.Capsule): boolean => {
    if (type === ConnectUdp.capsuleTypes.compressionAssign) {
      const assignment = ConnectUdp.readAssignment(value)
      // Only the client assigns, only even IDs, never 0, and one uncompressed context.
      if (
        assignment === undefined || assignment.contextId === 0 || assignment.contextId % 2 === 1
        || (assignment.ipVersion === 0 && context !== undefined)
      ) return false
      if (assignment.ipVersion === 0) {
        context = assignment.contextId
        answer(ConnectUdp.contextCapsule(ConnectUdp.capsuleTypes.compressionAck, assignment.contextId))
      } else {
        // A context for one peer, which the Relay declines: the uncompressed one serves every peer.
        answer(ConnectUdp.contextCapsule(ConnectUdp.capsuleTypes.compressionClose, assignment.contextId))
      }
    } else if (type === ConnectUdp.capsuleTypes.compressionClose) {
      const closing = ConnectUdp.readHttpDatagram(value)?.contextId
      if (closing === undefined || closing === 0) return false
      if (closing === context) context = undefined
    } else if (type === ConnectUdp.capsuleTypes.datagram) {
      const datagram = ConnectUdp.readHttpDatagram(value)
      // Context 0 has no meaning when bound to any peer, and ends the request.
      if (datagram === undefined || datagram.contextId === 0) return false
      const read = datagram.contextId === context ? ConnectUdp.readUncompressed(datagram.rest) : undefined
      if (read !== undefined) Queue.offerUnsafe(outbound, { peer: read.peer, payload: copied(read.payload) })
    }
    // Any other capsule is skipped (RFC 9297, section 3.2).
    return true
  }
  const read = capsuleReader((capsule) => {
    if (!onCapsule(capsule)) client.destroy()
  })
  const onData = (chunk: Uint8Array) => {
    if (!read(chunk)) client.destroy()
  }
  // The HTTP server's sockets stay half open once the browser ends its side,
  // and an association that cannot send is over.
  const onEnd = () => client.destroy()
  client.write(ConnectUdp.boundAnswer)
  if (head.length > 0) onData(head)
  client.on("data", onData)
  client.once("end", onEnd)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      client.off("data", onData)
      client.off("end", onEnd)
    })
  )

  yield* Queue.take(outbound).pipe(
    Effect.flatMap((datagram) =>
      Effect.map(allowed(datagram.peer.host), (ok) => {
        if (ok) way.send(datagram)
      })
    ),
    Effect.forever,
    Effect.forkScoped
  )
  const back = Queue.take(way.received).pipe(
    Effect.flatMap((datagram) =>
      Effect.map(allowed(datagram.peer.host), (ok) => {
        const capsule = ok && context !== undefined ? ConnectUdp.uncompressedDatagram(context, datagram) : undefined
        if (capsule !== undefined) writeDatagram(client, capsule)
      })
    ),
    Effect.forever,
    // Until the way closes, which ends its queue.
    Effect.ignore
  )
  yield* Effect.raceFirst(back, closed(client))
})
