// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Stand-in peers for a page's WebRTC: an ICE-lite peer reached over TCP, and
 * a TURN server over TCP. Each listens on a target's address, which the
 * leak tests' exit reaches by name, and records what it was sent.
 */
import { Effect } from "effect"
import { createServer, type Socket } from "node:net"
import { listenOn } from "./Fixtures.ts"
import {
  attribute,
  attributeTypes,
  longTermKey,
  messageLength,
  messageTypes,
  readMessage,
  readXorAddress,
  type StunMessage,
  text,
  writeMessage,
  xorAddress
} from "./Stun.ts"

/**
 * An ICE-lite peer at `address`, reached over TCP with RFC 4571's framing: it
 * answers every binding request for its `ufrag` with a success signed with
 * its `password`, and never checks anything itself, as ICE-lite does. It
 * counts the requests it answered.
 */
export const serveIceLitePeer = Effect.fn("IceServers.serveIceLitePeer")(function*(
  address: string,
  credentials: { readonly ufrag: string; readonly password: string }
) {
  const answered = { requests: 0 }
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0)
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
        const frame = buffered.subarray(2, 2 + buffered.readUInt16BE(0))
        buffered = buffered.subarray(2 + frame.length)
        const message = readMessage(frame)
        const username = message === undefined ? undefined : attribute(message, attributeTypes.username)
        if (
          message === undefined || message.type !== messageTypes.bindingRequest || username === undefined
          || !Buffer.from(username).toString("utf8").startsWith(`${credentials.ufrag}:`)
        ) continue
        answered.requests++
        const response = writeMessage(messageTypes.bindingSuccess, message.transactionId, [{
          type: attributeTypes.xorMappedAddress,
          value: xorAddress(socket.remoteAddress ?? "0.0.0.0", socket.remotePort ?? 0, message.transactionId)
        }], { key: Buffer.from(credentials.password, "utf8"), fingerprint: true })
        const length = Buffer.alloc(2)
        length.writeUInt16BE(response.length)
        socket.write(Buffer.concat([length, response]))
      }
    })
  })
  const port = yield* listenOn(server, address, "The ICE-lite peer")
  return { port, answered }
})

/** A ten-minute LIFETIME attribute, which every allocation and refresh is granted. */
const lifetime = () => {
  const value = Buffer.alloc(4)
  value.writeUInt32BE(600)
  return { type: attributeTypes.lifetime, value }
}

/**
 * A TURN server (RFC 8656) at `address`, over TCP, with one user. It asks
 * for the long-term credentials first, as TURN servers do, then grants an
 * allocation at `relayed`, and records the peer addresses each permission
 * names. It relays nothing.
 */
export const serveTurnServer = Effect.fn("IceServers.serveTurnServer")(function*(
  address: string,
  user: { readonly username: string; readonly password: string },
  relayed: { readonly address: string; readonly port: number }
) {
  const realm = "leak.test"
  const nonce = "0123456789abcdef"
  const key = longTermKey(user.username, realm, user.password)
  const seen = { allocations: 0, permissions: [] as Array<{ address: string; port: number }> }
  const success = (
    type: number,
    message: StunMessage,
    attributes: ReadonlyArray<{ type: number; value: Uint8Array }>
  ) => writeMessage(type, message.transactionId, attributes, { key })
  const answer = (socket: Socket, message: StunMessage): Buffer | undefined => {
    const signed = attribute(message, attributeTypes.messageIntegrity) !== undefined
    if (message.type === messageTypes.allocateRequest && !signed) {
      // 401 Unauthorized, with the realm and nonce to sign the next request with.
      const errorCode = Buffer.concat([Buffer.from([0, 0, 4, 1]), Buffer.from("Unauthorized")])
      return writeMessage(messageTypes.allocateError, message.transactionId, [
        { type: attributeTypes.errorCode, value: errorCode },
        { type: attributeTypes.realm, value: text(realm) },
        { type: attributeTypes.nonce, value: text(nonce) }
      ])
    }
    if (!signed) return undefined
    switch (message.type) {
      case messageTypes.allocateRequest:
        seen.allocations++
        return success(messageTypes.allocateSuccess, message, [
          {
            type: attributeTypes.xorRelayedAddress,
            value: xorAddress(relayed.address, relayed.port, message.transactionId)
          },
          {
            type: attributeTypes.xorMappedAddress,
            value: xorAddress(socket.remoteAddress ?? "0.0.0.0", socket.remotePort ?? 0, message.transactionId)
          },
          lifetime()
        ])
      case messageTypes.refreshRequest:
        return success(messageTypes.refreshSuccess, message, [lifetime()])
      case messageTypes.createPermissionRequest:
        for (const entry of message.attributes) {
          const peer = entry.type === attributeTypes.xorPeerAddress
            ? readXorAddress(entry.value, message.transactionId)
            : undefined
          if (peer !== undefined) seen.permissions.push(peer)
        }
        return success(messageTypes.createPermissionSuccess, message, [])
      case messageTypes.channelBindRequest:
        return success(messageTypes.channelBindSuccess, message, [])
      default:
        return undefined
    }
  }
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0)
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (buffered.length < 4) return
        // ChannelData (first two bits 01): a channel number, a length and the data, padded to four bytes.
        if (((buffered[0] ?? 0) & 0xc0) === 0x40) {
          const length = 4 + buffered.readUInt16BE(2)
          const padded = length + ((4 - (length % 4)) % 4)
          if (buffered.length < padded) return
          buffered = buffered.subarray(padded)
          continue
        }
        const length = messageLength(buffered)
        if (length === undefined || buffered.length < length) return
        const message = readMessage(buffered.subarray(0, length))
        buffered = buffered.subarray(length)
        const response = message === undefined ? undefined : answer(socket, message)
        if (response !== undefined) socket.write(response)
      }
    })
  })
  const port = yield* listenOn(server, address, "The TURN server")
  return { port, seen }
})
