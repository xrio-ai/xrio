// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Schedule, Schema } from "effect"
import { createSocket as createUdpSocket, type Socket as UdpSocket } from "node:dgram"
import { mkdtempSync, rmSync } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addressOfBytes } from "../src/Address.ts"
import * as SocketCalls from "../src/SocketCalls.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { connectFromHere, holdingServer } from "./LoopbackClients.ts"

const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const portNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const int32 = Schema.Int.check(Schema.isBetween({ minimum: -0x8000_0000, maximum: 0x7fff_ffff }))
const uint32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }))
const ipv4 = Schema.Array(octet).check(Schema.isBetweenLength(4, 4))
const ipv6 = Schema.Array(octet).check(Schema.isBetweenLength(16, 16))

// Where xnu's `socket_fdinfo` holds what is read of a TCP socket: its kind,
// then in its `tcp_sockinfo` the ports, the address family flags, the
// addresses and the state.
const recordSize = 792
const protocol = 24 + 240

interface WrittenSocket {
  readonly kind: number
  readonly families: number
  readonly local: readonly [ReadonlyArray<number>, number]
  readonly remote: readonly [ReadonlyArray<number>, number]
  readonly state: number
}

/** A `socket_fdinfo` record as `proc_pidfdinfo` writes one, with `fill` in every byte it does not set. */
const socketRecord = (socket: WrittenSocket, fill = 0) => {
  const record = new Uint8Array(recordSize).fill(fill)
  const view = new DataView(record.buffer)
  view.setInt32(24 + 232, socket.kind, true)
  view.setUint8(protocol + 24, socket.families)
  const writeEnd = (portAt: number, addressAt: number, [address, port]: readonly [ReadonlyArray<number>, number]) => {
    // A port is the first two bytes of an int, in network order.
    view.setUint16(portAt, port)
    // An address takes sixteen bytes, IPv4 the last four, after twelve zeros.
    record.fill(0, addressAt, addressAt + 16)
    record.set(address, addressAt + 16 - address.length)
  }
  writeEnd(protocol, protocol + 32, socket.remote)
  writeEnd(protocol + 4, protocol + 48, socket.local)
  view.setInt32(protocol + 80, socket.state, true)
  return record
}

/** Whether an address would be written as IPv4: four bytes, or sixteen whose first twelve are zeros. */
const leadingZeros = (address: ReadonlyArray<number>) =>
  address.length === 4 || address.slice(0, 12).every((byte) => byte === 0)

const endOf = ([address, port]: readonly [ReadonlyArray<number>, number]) => ({
  host: addressOfBytes(Uint8Array.from(address)),
  port
})

describe("SocketCalls.parseSocket", () => {
  it.prop(
    "reads back every TCP socket's ends and state, IPv4 or IPv6",
    [
      Schema.Union([
        Schema.Struct({
          families: Schema.Literal(0x1),
          local: Schema.Tuple([ipv4, portNumber]),
          remote: Schema.Tuple([ipv4, portNumber])
        }),
        Schema.Struct({
          families: Schema.Literal(0x2),
          local: Schema.Tuple([ipv6, portNumber]),
          remote: Schema.Tuple([ipv6, portNumber])
        })
      ]),
      int32,
      octet
    ],
    ([ends, state, fill]) => {
      assert.deepStrictEqual(SocketCalls.parseSocket(socketRecord({ kind: 2, state, ...ends }, fill)), {
        local: endOf(ends.local),
        remote: endOf(ends.remote),
        state
      })
    }
  )

  it.prop(
    "reads a socket without a family, as a reset one is, by its ends: IPv4 where both hold twelve zeros first",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })).check(
        Schema.makeFilter((families) => (families & 0x3) === 0)
      ),
      Schema.Union([
        Schema.Struct({ local: Schema.Tuple([ipv4, portNumber]), remote: Schema.Tuple([ipv4, portNumber]) }),
        Schema.Struct({ local: Schema.Tuple([ipv6, portNumber]), remote: Schema.Tuple([ipv6, portNumber]) })
      ]),
      int32
    ],
    ([families, ends, state]) => {
      const ipv4Form = leadingZeros(ends.local[0]) && leadingZeros(ends.remote[0])
      const asRead = ([address, port]: readonly [ReadonlyArray<number>, number]) =>
        endOf([ipv4Form ? address.slice(-4) : address, port])
      assert.deepStrictEqual(SocketCalls.parseSocket(socketRecord({ kind: 2, families, state, ...ends })), {
        local: asRead(ends.local),
        remote: asRead(ends.remote),
        state
      })
    }
  )

  it.prop(
    "reads nothing from a record of another kind of socket, or cut short",
    [
      int32,
      Schema.Tuple([ipv4, portNumber]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: recordSize - 1 }))
    ],
    ([kind, end, length]) => {
      const socket = { kind: 2, families: 0x1, local: end, remote: end, state: 4 }
      if (kind !== 2) assert.isUndefined(SocketCalls.parseSocket(socketRecord({ ...socket, kind })))
      assert.isUndefined(SocketCalls.parseSocket(socketRecord(socket).subarray(0, length)))
    }
  )

  it.prop(
    "reads any bytes without failing, and from a view at any offset",
    [
      Schema.Array(octet).check(Schema.isMaxLength(2 * recordSize)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 }))
    ],
    ([bytes, offset]) => {
      const record = Uint8Array.from(bytes).subarray(Math.min(offset, bytes.length))
      SocketCalls.parseSocket(record)
      SocketCalls.parseProcess(record)
    }
  )
})

describe("SocketCalls.parseProcess", () => {
  it.prop(
    "reads back a process's user and when it started",
    [
      uint32,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000_000_000 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999 })),
      octet
    ],
    ([user, seconds, microseconds, fill]) => {
      const record = new Uint8Array(136).fill(fill)
      const view = new DataView(record.buffer)
      view.setUint32(20, user, true)
      view.setBigUint64(120, BigInt(seconds), true)
      view.setBigUint64(128, BigInt(microseconds), true)
      assert.deepStrictEqual(SocketCalls.parseProcess(record), { user, started: seconds * 1_000_000 + microseconds })
      assert.isUndefined(SocketCalls.parseProcess(record.subarray(0, 135)))
    }
  )
})

describe.runIf(FfiProcess.hasFfi)("SocketCalls on Node's node:ffi", () => {
  it.effect("loads node:ffi without the warning Node prints as a program first loads it", () =>
    Effect.gen(function*() {
      // A library that cannot be opened, so that only node:ffi loads.
      const calls = yield* FfiProcess.run("calls")
      assert.deepStrictEqual(
        Option.map(calls.printed, (printed) => printed._tag),
        Option.some("SocketCallsUnavailable")
      )
      assert.notInclude(calls.stderr, "ExperimentalWarning")
      // Node does print it here, for a program that loads it otherwise.
      const bare = yield* FfiProcess.run("bare")
      assert.deepStrictEqual(Option.map(bare.printed, (printed) => printed._tag), Option.some("Done"))
      assert.include(bare.stderr, "ExperimentalWarning: FFI")
    }).pipe(Effect.provide(NodeServices.layer)), 30_000)

  it.effect("puts back the function that emits Node's warnings once it has loaded node:ffi", () =>
    Effect.gen(function*() {
      const before = Object.getOwnPropertyDescriptor(process, "emitWarning")
      yield* Effect.flip(SocketCalls.libproc("/nonexistent/libproc.dylib"))
      assert.deepStrictEqual(Object.getOwnPropertyDescriptor(process, "emitWarning"), before)
    }))

  it.effect("names the Node it needs on a Node without node:ffi", () =>
    Effect.gen(function*() {
      const { printed } = yield* FfiProcess.run("calls", ["--no-experimental-ffi"])
      const failed = Option.getOrUndefined(printed)
      assert.strictEqual(failed?._tag, "NodeWithoutFfi")
      assert.include(
        failed?.message ?? "",
        `the Engine needs Node 26.12.1 or later, and this is Node ${process.version}`
      )
    }).pipe(Effect.provide(NodeServices.layer)), 30_000)
})

// The system's own records, which only macOS writes.
describe.runIf(process.platform === "darwin")("SocketCalls.libproc on macOS", () => {
  it.live("lists this process among its user's, with its user and when it started", () =>
    Effect.gen(function*() {
      const libproc = yield* SocketCalls.libproc()
      const user = process.getuid?.() ?? -1
      assert.include(libproc.processesOf(user) ?? [], process.pid)
      const identity = libproc.processOf(process.pid)
      assert.strictEqual(identity?.user, user)
      const started = (Date.now() - process.uptime() * 1000) * 1000
      assert.approximately(identity?.started ?? 0, started, 5_000_000)
      // launchd, the superuser's: the system does not answer for another user's process.
      if (user !== 0) assert.isUndefined(libproc.processOf(1))
    }))

  // A record cut short is taken as a socket closed meanwhile, and in a read
  // of the Engine's own sockets, as this process's are, it refuses every
  // connection checked beside it, so the records of sockets of other kinds
  // must come whole.
  it.live("reads this process's sockets whole while it holds sockets of other kinds", () =>
    Effect.gen(function*() {
      const libproc = yield* SocketCalls.libproc()
      yield* Effect.acquireRelease(
        Effect.callback<UdpSocket>((resume) => {
          const udp = createUdpSocket("udp4")
          udp.bind(0, "127.0.0.1", () => resume(Effect.succeed(udp)))
        }),
        (udp) => Effect.sync(() => udp.close())
      )
      const folder = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "xrio-sockets-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true }))
      )
      const path = join(folder, "unix")
      const unixServer = yield* Effect.acquireRelease(
        Effect.callback<Server>((resume) => {
          const listening = createServer((accepted) => accepted.on("error", () => accepted.destroy()))
          listening.listen(path, () => resume(Effect.succeed(listening)))
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void))
          })
      )
      yield* Effect.acquireRelease(
        Effect.callback<Socket>((resume) => {
          const unix = connect(path, () => resume(Effect.succeed(unix)))
        }),
        (unix) => Effect.sync(() => unix.destroy())
      )
      assert.isTrue(unixServer.listening)
      assert.isTrue(libproc.tcpSocketsOf(process.pid)?.whole)
    }).pipe(Effect.scoped))

  it.live("reads both ends of a loopback connection this process holds, and their states", () =>
    Effect.gen(function*() {
      const libproc = yield* SocketCalls.libproc()
      const server = yield* holdingServer
      const here = yield* connectFromHere(server.port)
      const port = here.localPort ?? 0
      const accepted = yield* server.acceptedFrom(port)
      const clientEnd = { local: { host: "127.0.0.1", port }, remote: { host: "127.0.0.1", port: server.port } }
      const serverEnd = { local: clientEnd.remote, remote: clientEnd.local }
      const sockets = () => libproc.tcpSocketsOf(process.pid)?.sockets ?? []
      // Every socket this process holds stays open while it is read.
      assert.isTrue(libproc.tcpSocketsOf(process.pid)?.whole)
      assert.deepInclude(sockets(), { ...clientEnd, state: SocketCalls.TcpState.established })
      assert.deepInclude(sockets(), { ...serverEnd, state: SocketCalls.TcpState.established })
      // Once the client has closed its end, the server's waits for its own close.
      here.destroy()
      yield* Effect.callback<void>((resume) => {
        accepted.once("end", () => resume(Effect.void))
        accepted.resume()
      })
      assert.deepInclude(sockets(), { ...serverEnd, state: SocketCalls.TcpState.closeWait })
    }))

  it.live("reads the server's end of a connection the client reset as closed, with its ends", () =>
    Effect.gen(function*() {
      const libproc = yield* SocketCalls.libproc()
      const server = yield* holdingServer
      const here = yield* connectFromHere(server.port)
      const port = here.localPort ?? 0
      yield* server.acceptedFrom(port)
      const serverEnd = { local: { host: "127.0.0.1", port: server.port }, remote: { host: "127.0.0.1", port } }
      here.resetAndDestroy()
      // The reset arrives at once on the loopback, but not before this call returns.
      const stateOf = Effect.sync(() =>
        libproc.tcpSocketsOf(process.pid)?.sockets.find((socket) =>
          socket.local.port === serverEnd.local.port && socket.remote.port === serverEnd.remote.port
        )
      )
      const reset = yield* stateOf.pipe(
        Effect.repeat({
          until: (socket) => socket?.state !== SocketCalls.TcpState.established,
          schedule: Schedule.spaced("10 millis"),
          times: 100
        })
      )
      assert.deepStrictEqual(reset, { ...serverEnd, state: SocketCalls.TcpState.closed })
    }))
})
