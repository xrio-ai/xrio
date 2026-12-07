// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A SOCKS5 proxy (RFC 1928, with RFC 1929's user name and password) that
 * carries UDP, as an exit of its own: it grants UDP ASSOCIATE with a relay on
 * the exit's address, so every datagram it sends on leaves from there, and
 * refuses every other command.
 */
import { Effect } from "effect"
import { createSocket } from "node:dgram"
import { createServer, isIP, type Socket } from "node:net"
import { addresses, LeakSetupError, listenOn } from "./Fixtures.ts"

/**
 * A datagram a client gave the exit to relay: its peer, its length, and the
 * port of the relay it left from, on the exit's IPv4 address, or undefined
 * where the exit sent it on to no one, as to an IPv6 peer, since the exit
 * has no IPv6 relay.
 */
interface Relayed {
  readonly peer: string
  readonly bytes: number
  readonly from: number | undefined
}

/** What the exit carried: each association's credentials and each datagram given it to relay. */
interface Socks5Exit {
  readonly port: number
  readonly users: ReadonlyArray<string>
  readonly relayed: ReadonlyArray<Relayed>
}

/** Where a datagram came from: its sender's address and port. */
export interface Sender {
  readonly address: string
  readonly port: number
}

/**
 * Each of `arrivals`, the datagrams heard at `peer`, that no datagram the
 * exit forwarded to `peer` accounts for. A forward accounts for one arrival,
 * from the exit's IPv4 address and the port of the relay it left from, so
 * an arrival from a port no forward left from, as one an association that
 * has closed held, or one more from a port than forwards left from it, is
 * given back.
 */
export const notForwarded = (
  arrivals: ReadonlyArray<Sender>,
  relayed: ReadonlyArray<Relayed>,
  peer: string
): ReadonlyArray<Sender> => {
  const left = new Map<number, number>()
  for (const { from, peer: to } of relayed) {
    if (to === peer && from !== undefined) left.set(from, (left.get(from) ?? 0) + 1)
  }
  return arrivals.filter(({ address, port }) => {
    const forwards = address === addresses.exit.v4 ? left.get(port) ?? 0 : 0
    if (forwards === 0) return true
    left.set(port, forwards - 1)
    return false
  })
}

/** Reads a request's address and port at `at`, or undefined while incomplete. */
const endpointAt = (bytes: Buffer, at: number) => {
  const type = bytes[at]
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + (bytes[at + 1] ?? 0) : undefined
  if (length === undefined || bytes.length < at + 1 + length + 2) return undefined
  const raw = bytes.subarray(at + 1, at + 1 + length)
  const host = type === 1
    ? Array.from(raw).join(".")
    : type === 4
    ? Array.from({ length: 8 }, (_, index) => raw.readUInt16BE(2 * index).toString(16)).join(":")
    : raw.subarray(1).toString("utf8")
  return { host, port: bytes.readUInt16BE(at + 1 + length), end: at + 1 + length + 2 }
}

/** The numbers of an IPv6 address's groups, written in hex and separated by colons. */
const hexGroups = (part: string | undefined): Array<number> =>
  part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []

/** The bytes of an address, for the header of a datagram the relay passes back. */
const addressBytes = (address: string): Array<number> => {
  if (isIP(address) === 4) return address.split(".").map(Number)
  const url = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const [head = "", tail] = url.split("::")
  const before = hexGroups(head)
  const after = hexGroups(tail)
  const words = tail === undefined
    ? before
    : [...before, ...Array<number>(8 - before.length - after.length).fill(0), ...after]
  return words.flatMap((word) => [word >> 8, word & 0xff])
}

/**
 * Serves the exit on a free port of 127.0.0.1 while the scope is open. With
 * `carriesUdp` false it refuses UDP ASSOCIATE too, as a proxy without UDP
 * does.
 */
export const serveSocks5Exit = Effect.fn("Socks5Exit.serveSocks5Exit")(function*(carriesUdp: boolean = true) {
  const users: Array<string> = []
  const relayed: Array<Relayed> = []
  const relayFor = (control: Socket) => {
    const relay = createSocket("udp4")
    relay.on("error", () => relay.close())
    let client: { readonly address: string; readonly port: number } | undefined
    relay.on("message", (bytes, from) => {
      if (client === undefined) client = { address: from.address, port: from.port }
      if (from.address === client.address && from.port === client.port) {
        const peer = bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 ? endpointAt(bytes, 3) : undefined
        if (peer === undefined || isIP(peer.host) === 0) return
        // From the exit's IPv4 address alone: the exit has no IPv6 relay.
        const sent = isIP(peer.host) === 4
        relayed.push({
          peer: `${peer.host}:${peer.port}`,
          bytes: bytes.length - peer.end,
          from: sent ? relay.address().port : undefined
        })
        if (sent) relay.send(bytes.subarray(peer.end), peer.port, peer.host)
      } else {
        const header = Buffer.from([0, 0, 0, isIP(from.address) === 6 ? 4 : 1, ...addressBytes(from.address)])
        const port = Buffer.alloc(2)
        port.writeUInt16BE(from.port)
        relay.send(Buffer.concat([header, port, bytes]), client.port, client.address)
      }
    })
    relay.bind(0, addresses.exit.v4, () => {
      const port = relay.address().port
      control.write(Buffer.from([5, 0, 0, 1, ...addresses.exit.v4.split(".").map(Number), port >> 8, port & 0xff]))
    })
    control.on("close", () => relay.close())
  }
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0)
    let stage: "greeting" | "credentials" | "request" | "done" = "greeting"
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (stage === "greeting") {
          const count = buffered[1]
          if (count === undefined || buffered.length < 2 + count) return
          buffered = buffered.subarray(2 + count)
          socket.write(Buffer.from([5, 2]))
          stage = "credentials"
        } else if (stage === "credentials") {
          const userLength = buffered[1]
          const passwordLength = userLength === undefined ? undefined : buffered[2 + userLength]
          if (userLength === undefined || passwordLength === undefined) return
          if (buffered.length < 3 + userLength + passwordLength) return
          users.push(buffered.subarray(2, 2 + userLength).toString("utf8"))
          buffered = buffered.subarray(3 + userLength + passwordLength)
          socket.write(Buffer.from([1, 0]))
          stage = "request"
        } else if (stage === "request") {
          const target = endpointAt(buffered, 3)
          if (buffered.length < 4 || target === undefined) return
          stage = "done"
          if (buffered[1] === 3 && carriesUdp) {
            relayFor(socket)
          } else {
            // Command not supported (RFC 1928, section 6).
            socket.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]))
          }
          return
        } else {
          return
        }
      }
    })
  })
  const port = yield* listenOn(server, "127.0.0.1", "The SOCKS5 exit").pipe(
    Effect.mapError((error) => new LeakSetupError({ message: error.message }))
  )
  const exit: Socks5Exit = { port, users, relayed }
  return exit
})
