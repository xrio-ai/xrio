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
import { fileTimeNow, handedSocket } from "./HandedSocket.ts"
import { connectFromHere, holdingServer, holdingServerOn } from "./LoopbackClients.ts"
import { unusedPort } from "./Servers.ts"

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

// Where a row of Windows' TCP table with owning modules holds its fields, by
// family: its size, then each end's address and port, its state, its owning
// process and when its socket was made.
const rowLayouts = {
  IPv4: { size: 160, local: [4, 8], remote: [12, 16], state: 0, pid: 20, made: 24 },
  IPv6: { size: 192, local: [0, 20], remote: [24, 44], state: 48, pid: 52, made: 56 }
} as const

interface WrittenRow {
  readonly local: readonly [ReadonlyArray<number>, number]
  readonly remote: readonly [ReadonlyArray<number>, number]
  readonly state: number
  readonly pid: number
  readonly made: bigint
}

/** A table as `GetExtendedTcpTable` writes one, its count `count`, with `fill` in every byte it does not set. */
const tcpTable = (family: "IPv4" | "IPv6", rows: ReadonlyArray<WrittenRow>, count: number, fill: number) => {
  const layout = rowLayouts[family]
  const table = new Uint8Array(8 + rows.length * layout.size).fill(fill)
  const view = new DataView(table.buffer)
  view.setUint32(0, count, true)
  rows.forEach((row, index) => {
    const at = 8 + index * layout.size
    for (
      const [[addressAt, portAt], [address, port]] of [[layout.local, row.local], [layout.remote, row.remote]] as const
    ) {
      table.set(address, at + addressAt)
      // A port is the first two bytes of an int, in network order.
      view.setUint16(at + portAt, port)
    }
    view.setUint32(at + layout.state, row.state, true)
    view.setUint32(at + layout.pid, row.pid, true)
    view.setBigUint64(at + layout.made, row.made, true)
  })
  return table
}

const uint64 = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 2n ** 64n - 1n }))
const rowOf = (address: Schema.Schema<ReadonlyArray<number>>) =>
  Schema.Struct({
    local: Schema.Tuple([address, portNumber]),
    remote: Schema.Tuple([address, portNumber]),
    state: uint32,
    pid: uint32,
    made: uint64
  })

describe("SocketCalls.connectionsIn", () => {
  it.prop(
    "reads back every row of either family by its two ports, and no more rows than the table holds",
    [
      Schema.Union([
        Schema.Struct({ family: Schema.Literal("IPv4"), rows: Schema.Array(rowOf(ipv4)).check(Schema.isMaxLength(8)) }),
        Schema.Struct({ family: Schema.Literal("IPv6"), rows: Schema.Array(rowOf(ipv6)).check(Schema.isMaxLength(8)) })
      ]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 })),
      octet
    ],
    ([{ family, rows }, extra, fill]) => {
      const expected = rows.map((row) => ({
        local: endOf(row.local),
        remote: endOf(row.remote),
        state: row.state,
        pid: row.pid,
        made: row.made
      }))
      // The rows with each row's two ports, and with two ports no row has.
      const asked = [...expected.map((row) => [row.local.port, row.remote.port] as const), [0, 0] as const]
      const readBack = (table: Uint8Array, listed: typeof expected) => {
        const connections = SocketCalls.connectionsIn(table, family)
        for (const [localPort, remotePort] of asked) {
          assert.deepStrictEqual(
            connections.rowsWithPorts(localPort, remotePort),
            listed.filter((row) => row.local.port === localPort && row.remote.port === remotePort)
          )
        }
      }
      readBack(tcpTable(family, rows, rows.length, fill), expected)
      // A count past the rows it holds gives those it holds; one short of them, that many.
      readBack(tcpTable(family, rows, rows.length + extra, fill), expected)
      const fewer = Math.max(rows.length - extra, 0)
      readBack(tcpTable(family, rows, fewer, fill), expected.slice(0, fewer))
    }
  )

  it.prop(
    "reads any bytes without failing, and from a view at any offset",
    [
      Schema.Array(octet).check(Schema.isMaxLength(4 * 192)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 }))
    ],
    ([bytes, offset]) => {
      const table = Uint8Array.from(bytes).subarray(Math.min(offset, bytes.length))
      // The ports the first row would hold, so that its row is made too.
      const view = new DataView(table.buffer, table.byteOffset, table.byteLength)
      const portAt = (at: number) => at + 2 <= table.byteLength ? view.getUint16(at) : 0
      for (const family of ["IPv4", "IPv6"] as const) {
        const layout = rowLayouts[family]
        const connections = SocketCalls.connectionsIn(table, family)
        connections.rowsWithPorts(0, 0)
        connections.rowsWithPorts(portAt(8 + layout.local[1]), portAt(8 + layout.remote[1]))
      }
      SocketCalls.sidText(table)
      SocketCalls.tokenUserAccount(table, 0n)
    }
  )
})

/** A security identifier's bytes: revision 1, a 48-bit authority in network order, and its parts. */
const sidBytes = (authority: bigint, parts: ReadonlyArray<number>) => {
  const sid = new Uint8Array(8 + 4 * parts.length)
  const view = new DataView(sid.buffer)
  sid[0] = 1
  sid[1] = parts.length
  view.setUint16(2, Number(authority >> 32n))
  view.setUint32(4, Number(authority & 0xffff_ffffn))
  parts.forEach((part, index) => view.setUint32(8 + 4 * index, part, true))
  return sid
}

const authorityOf = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 2n ** 48n - 1n }))
const sidParts = Schema.Array(uint32).check(Schema.isMaxLength(15))

describe("SocketCalls.sidText", () => {
  it("writes identifiers as Windows writes them", () => {
    assert.strictEqual(SocketCalls.sidText(sidBytes(5n, [18])), "S-1-5-18")
    assert.strictEqual(
      SocketCalls.sidText(sidBytes(5n, [21, 1_004_336_348, 1_177_238_915, 682_003_330, 1001])),
      "S-1-5-21-1004336348-1177238915-682003330-1001"
    )
    // An authority past 32 bits is written in hex, in twelve digits.
    assert.strictEqual(SocketCalls.sidText(sidBytes(0x1_0000_0000n, [7])), "S-1-0x000100000000-7")
  })

  it.prop(
    "reads back any identifier's authority and parts, and nothing from bytes cut short or of another revision",
    [authorityOf, sidParts, octet],
    ([authority, parts, revision]) => {
      const sid = sidBytes(authority, parts)
      const text = SocketCalls.sidText(sid)
      const [, one, written, ...rest] = (text ?? "").split("-")
      assert.strictEqual(one, "1")
      assert.strictEqual(
        written,
        authority < 2n ** 32n ? authority.toString() : `0x${authority.toString(16).toUpperCase().padStart(12, "0")}`
      )
      assert.deepStrictEqual(rest.map(Number), parts)
      assert.isUndefined(SocketCalls.sidText(sid.subarray(0, sid.length - 1)))
      if (revision !== 1) assert.isUndefined(SocketCalls.sidText(Uint8Array.of(revision, ...sid.subarray(1))))
    }
  )
})

describe("SocketCalls.tokenUserAccount", () => {
  it.prop(
    "reads the identifier the record points to inside itself, and nothing for a pointer outside it",
    [authorityOf, sidParts, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32 })), uint64],
    ([authority, parts, gap, address]) => {
      const sid = sidBytes(authority, parts)
      const record = new Uint8Array(16 + gap + sid.length)
      record.set(sid, 16 + gap)
      const view = new DataView(record.buffer)
      const at = (offset: bigint) => view.setBigUint64(0, BigInt.asUintN(64, address + offset), true)
      at(16n + BigInt(gap))
      assert.strictEqual(SocketCalls.tokenUserAccount(record, address), SocketCalls.sidText(sid))
      for (const outside of [8n, BigInt(record.length), -1n]) {
        at(outside)
        assert.isUndefined(SocketCalls.tokenUserAccount(record, address))
      }
    }
  )
})

// Stand-ins for the functions node:ffi opens from Windows' libraries, each
// returning what the system returns for a call that succeeds, though none
// writes a record; a case replaces one with `throwing`. node:ffi throws where
// it cannot make a call as its signature says: on Node 26.13.1 on Linux, a
// function it opened from libc threw a TypeError, ERR_INVALID_ARG_VALUE, for
// an argument its signature does not take, and getRawPointer threw one,
// ERR_INVALID_ARG_TYPE, for a value that is not a buffer. No such throw was
// seen from these calls on Windows Server 2025, so only a stand-in gives one.
const windowsFunctions: SocketCalls.WindowsFunctions = {
  ipHelper: { GetExtendedTcpTable: () => 0 },
  kernel: {
    OpenProcess: () => 1n,
    CloseHandle: () => 1,
    GetCurrentProcess: () => -1n,
    GetProcessTimes: () => 1
  },
  security: { OpenProcessToken: () => 1, GetTokenInformation: () => 1 },
  getRawPointer: () => 0n
}
const throwing = () => {
  throw new Error("the call could not be made")
}

/** A row of an established IPv4 loopback connection from `port` to port 443. */
const loopbackRow = (port: number): WrittenRow => ({
  local: [[127, 0, 0, 1], port],
  remote: [[127, 0, 0, 1], 443],
  state: 5,
  pid: 10,
  made: 1_000n
})

describe("SocketCalls.windowsOf", () => {
  for (
    const [name, standIn] of [
      ["the address of a buffer", { ...windowsFunctions, getRawPointer: throwing }],
      ["this process's handle", {
        ...windowsFunctions,
        kernel: { ...windowsFunctions.kernel, GetCurrentProcess: throwing }
      }],
      ["this process's times", {
        ...windowsFunctions,
        kernel: { ...windowsFunctions.kernel, GetProcessTimes: throwing }
      }]
    ] as const
  ) {
    it.effect(`fails as unavailable, and says why, when the call that reads ${name} as it starts throws`, () =>
      Effect.gen(function*() {
        const failed = yield* Effect.flip(SocketCalls.windowsOf(standIn))
        assert.strictEqual(failed._tag, "SocketCallsUnavailable")
        assert.include(failed.reason, "the call could not be made")
      }))
  }

  // `GetExtendedTcpTable` writes each table into the buffer it is given, and
  // the calls give every read of a family the same one; a read is still
  // asked by the lookups that waited for it after the next has begun.
  it.effect("keeps each read's rows as they were read, though the table is read again into the same buffer", () =>
    Effect.gen(function*() {
      let reads = 0
      const windows = yield* SocketCalls.windowsOf({
        ...windowsFunctions,
        ipHelper: {
          GetExtendedTcpTable: (table) => {
            reads += 1
            table.set(tcpTable("IPv4", [loopbackRow(50000 + reads)], 1, 0))
            return 0
          }
        },
        // A TOKEN_USER whose pointer, at the buffer's address, 0 here, plus 16, leads to an identifier.
        security: {
          ...windowsFunctions.security,
          GetTokenInformation: (_token, _class, information) => {
            information.writeBigUInt64LE(16n, 0)
            information.set(sidBytes(5n, [21, 1, 2, 3, 1001]), 16)
            return 1
          }
        }
      })
      const first = windows.connectionsOf("IPv4")
      const second = windows.connectionsOf("IPv4")
      assert.deepStrictEqual(first?.rowsWithPorts(50001, 443).map((found) => found.local.port), [50001])
      assert.deepStrictEqual(first?.rowsWithPorts(50002, 443), [])
      assert.deepStrictEqual(second?.rowsWithPorts(50002, 443).map((found) => found.local.port), [50002])
    }))
})

// The system's own records, which only Windows writes.
describe.runIf(process.platform === "win32")("SocketCalls.windows on Windows", () => {
  it.live("reads this process's account, and when it started", () =>
    Effect.gen(function*() {
      const windows = yield* SocketCalls.windows()
      assert.match(windows.ownAccount, /^S-1-5-\d+(-\d+)*$/)
      const own = windows.accountOf(process.pid)
      assert.strictEqual(own?.account, windows.ownAccount)
      const started = fileTimeNow() - BigInt(Math.round(process.uptime() * 1e7))
      assert.isBelow(Math.abs(Number((own?.started ?? 0n) - started)), 5e7)
      // No process has the id 0 that the table gives an end no process holds.
      assert.isUndefined(windows.accountOf(0))
    }))

  for (const [family, host] of [["IPv4", "127.0.0.1"], ["IPv6", "::1"]] as const) {
    it.live(`lists both ends of an ${family} loopback connection this process makes, with this process, and when`, () =>
      Effect.gen(function*() {
        const windows = yield* SocketCalls.windows()
        const server = yield* holdingServerOn(host)
        const before = fileTimeNow()
        const here = yield* connectFromHere(server.port, host)
        const after = fileTimeNow()
        yield* server.acceptedFrom(here.localPort ?? 0)
        const connections = windows.connectionsOf(family)
        const [clientEnd] = connections?.rowsWithPorts(here.localPort ?? 0, server.port) ?? []
        assert.deepInclude(clientEnd, {
          local: { host, port: here.localPort ?? 0 },
          remote: { host, port: server.port },
          pid: process.pid
        })
        // FILETIMEs are counted in 100-nanosecond units. The system's clock
        // may give the socket's time in steps of up to about 16 ms, so the
        // window is widened by 100 ms either side.
        const made = clientEnd?.made ?? 0n
        assert.isTrue(made >= before - 1_000_000n && made <= after + 1_000_000n, `${before} ${made} ${after}`)
        assert.lengthOf(connections?.rowsWithPorts(server.port, here.localPort ?? 0) ?? [], 1)
      }))
  }

  // The check refuses a socket whose process started after the time its row
  // gives, which holds only if that time is when the process the row names
  // made the socket, not when another connected it.
  it.live("names the process that made a socket, and when, though another process connects it later", () =>
    Effect.gen(function*() {
      const windows = yield* SocketCalls.windows()
      const server = yield* holdingServer
      const handed = yield* handedSocket(server.port)
      yield* server.acceptedFrom(handed.port)
      const [row] = windows.connectionsOf("IPv4")?.rowsWithPorts(handed.port, server.port) ?? []
      assert.strictEqual(row?.pid, handed.maker)
      assert.notStrictEqual(handed.holder, handed.maker)
      // Made within 100 ms of the time read just before, and half a second or
      // more before the holder connected it, half a second after the maker's
      // channel closed as the maker exited.
      const made = row?.made ?? 0n
      assert.isTrue(made >= handed.made - 1_000_000n && made <= handed.made + 1_000_000n, `${handed.made} ${made}`)
      assert.isTrue(made < handed.connecting - 5_000_000n, `${made} ${handed.connecting}`)
    }))

  // The case above would pass as well if the helper never noticed its
  // programs ending: this one fails then, by its timeout. The holder's
  // connect is refused, so it exits having said nothing, after the maker said
  // what it made. It took about 4 s on a hosted Windows runner, so its time
  // limit is raised.
  it.live(
    "fails to hand on a socket when the holder ends before it says what it connected",
    () =>
      Effect.gen(function*() {
        const failed = yield* Effect.flip(Effect.scoped(handedSocket(unusedPort)))
        assert.strictEqual(failed._tag, "HandingFailed")
        assert.include(failed.reason, `"maker":`)
        assert.notInclude(failed.reason, `"holder":`)
      }),
    30_000
  )

  it.live("lists an IPv6 socket's connection to an IPv4 address with its ends as IPv4", () =>
    Effect.gen(function*() {
      const windows = yield* SocketCalls.windows()
      const server = yield* holdingServer
      const here = yield* connectFromHere(server.port, "::ffff:127.0.0.1")
      yield* server.acceptedFrom(here.localPort ?? 0)
      const rows = (["IPv4", "IPv6"] as const).flatMap((family) =>
        windows.connectionsOf(family)?.rowsWithPorts(here.localPort ?? 0, server.port) ?? []
      )
      assert.deepInclude(
        rows[0],
        { local: { host: "127.0.0.1", port: here.localPort ?? 0 }, remote: { host: "127.0.0.1", port: server.port } }
      )
    }))
})
