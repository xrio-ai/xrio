// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Deferred, Effect, Fiber, FileSystem, Schema, Tracer } from "effect"
import { endianness } from "node:os"
import { addressOfBytes, type Endpoint } from "../src/Address.ts"
import * as SocketOwners from "../src/SocketOwners.ts"
import * as SocketTable from "../src/SocketTable.ts"
import { header, tableOf, type Written } from "./SocketTables.ts"

const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const portNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const userId = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }))
const inodeNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
/** An address's bytes, four for IPv4 and sixteen for IPv6. */
const addressBytes = Schema.Union([
  Schema.Array(octet).check(Schema.isBetweenLength(4, 4)),
  Schema.Array(octet).check(Schema.isBetweenLength(16, 16))
])

/** An entry's end as `SocketTable.parse` reads it. */
const endpointOf = ([bytes, port]: readonly [ReadonlyArray<number>, number]) => ({
  host: addressOfBytes(Uint8Array.from(bytes)),
  port
})

/** An end written in IPv6 form when it is IPv4, as `tcp6` lists an IPv6 socket connected to an IPv4 address. */
const inIpv6Form = ([bytes, port]: readonly [ReadonlyArray<number>, number]) =>
  [bytes.length === 4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...bytes] : bytes, port] as const

const sameEnd = (a: Endpoint, b: Endpoint) => a.host === b.host && a.port === b.port

const loopback = [127, 0, 0, 1]
/** The Relay's end of the connections the lookups ask about. */
const relay = { host: "127.0.0.1", port: 36803 }

// Lines as Linux 5.15 on x86-64 wrote them, little-endian: a listening
// socket on 127.0.0.1:36803, a connection to it from port 54321 and its
// accepted end, which belong to different users here, and a closed
// connection from port 54256, in TIME_WAIT.
const ipv4Table = [
  header,
  "   0: 0100007F:8FC3 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 71938 1 0000000000000000 100 0 0 10 0",
  "   1: 0100007F:D431 0100007F:8FC3 01 00000000:00000000 00:00000000 00000000  1000        0 82211 1 0000000000000000 20 4 30 10 -1",
  "   2: 0100007F:8FC3 0100007F:D431 01 00000000:00000000 00:00000000 00000000     0        0 82212 1 0000000000000000 20 4 29 10 -1",
  "   3: 0100007F:D3F0 0100007F:8FC3 06 00000000:00000000 03:00001770 00000000     0        0 0 3 0000000000000000",
  ""
].join("\n")

// An IPv6 socket connected to 127.0.0.1:36803 from port 57586, as Linux lists
// the IPv4 address in IPv6 form, and a listening socket on 2001:db8::1:443.
const ipv6Table = [
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: B80D0120000000000000000001000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5120 1 0000000000000000 100 0 0 10 0",
  "   1: 0000000000000000FFFF00000100007F:E0F2 0000000000000000FFFF00000100007F:8FC3 01 00000000:00000000 00:00000000 00000000  1001        0 99001 1 0000000000000000 20 4 30 10 -1",
  ""
].join("\n")

describe("SocketTable.parse", () => {
  it("reads Linux's IPv4 table, its header and closed connections included", () => {
    assert.deepStrictEqual(SocketTable.parse(ipv4Table, "LE"), [
      { local: { host: "127.0.0.1", port: 36803 }, remote: { host: "0.0.0.0", port: 0 }, user: 0, inode: 71938 },
      {
        local: { host: "127.0.0.1", port: 54321 },
        remote: { host: "127.0.0.1", port: 36803 },
        user: 1000,
        inode: 82211
      },
      { local: { host: "127.0.0.1", port: 36803 }, remote: { host: "127.0.0.1", port: 54321 }, user: 0, inode: 82212 },
      { local: { host: "127.0.0.1", port: 54256 }, remote: { host: "127.0.0.1", port: 36803 }, user: 0, inode: 0 }
    ])
  })

  it("reads Linux's IPv6 table, with an IPv4 address in IPv6 form as IPv4", () => {
    assert.deepStrictEqual(SocketTable.parse(ipv6Table, "LE"), [
      { local: { host: "2001:db8::1", port: 443 }, remote: { host: "::", port: 0 }, user: 0, inode: 5120 },
      {
        local: { host: "127.0.0.1", port: 57586 },
        remote: { host: "127.0.0.1", port: 36803 },
        user: 1001,
        inode: 99001
      }
    ])
  })

  it("reads a big-endian machine's table in its own order", () => {
    const line = "   0: 7F000001:D431 7F000001:8FC3 01 00000000:00000000 00:00000000 00000000  1000        0 82211 1"
    assert.deepStrictEqual(SocketTable.parse(line, "BE"), [
      {
        local: { host: "127.0.0.1", port: 54321 },
        remote: { host: "127.0.0.1", port: 36803 },
        user: 1000,
        inode: 82211
      }
    ])
  })

  it.prop(
    "reads back every entry Linux writes, in either byte order",
    [
      Schema.Array(
        Schema.Struct({
          local: Schema.Tuple([addressBytes, portNumber]),
          remote: Schema.Tuple([addressBytes, portNumber]),
          user: userId,
          inode: inodeNumber
        })
      ).check(Schema.isMaxLength(8)),
      Schema.Literals(["BE", "LE"])
    ],
    ([entries, byteOrder]) => {
      const table = tableOf(entries, byteOrder)
      assert.deepStrictEqual(
        SocketTable.parse(table, byteOrder),
        entries.map((entry) => ({
          local: endpointOf(entry.local),
          remote: endpointOf(entry.remote),
          user: entry.user,
          inode: entry.inode
        }))
      )
    }
  )

  it.prop(
    "finds each socket by its ends, in a table of either width, as reading every entry would",
    [
      Schema.Array(
        Schema.Struct({
          local: Schema.Tuple([addressBytes, portNumber]),
          remote: Schema.Tuple([addressBytes, portNumber]),
          user: userId,
          inode: Schema.Union([Schema.Literal(0), inodeNumber])
        })
      ).check(Schema.isMaxLength(8)),
      Schema.Literals(["BE", "LE"]),
      Schema.Boolean
    ],
    ([entries, byteOrder, wide]) => {
      // As Linux writes a table: `tcp6` every end in sixteen bytes, IPv4 in
      // IPv6 form, and `tcp` IPv4 sockets alone, in four.
      const listed = wide
        ? entries.map((entry) => ({ ...entry, local: inIpv6Form(entry.local), remote: inIpv6Form(entry.remote) }))
        : entries.filter((entry) => entry.local[0].length === 4 && entry.remote[0].length === 4)
      // Some ends listed twice, which Linux does not do, for the safeguard
      // that prefers an entry a process holds.
      const written = [...listed.slice(0, 2).map((entry) => ({ ...entry, user: 7, inode: 0 })), ...listed]
      const table = tableOf(written, byteOrder)
      const all = SocketTable.parse(table, byteOrder)
      for (const { local, remote } of all) {
        const matching = all.filter((entry) => sameEnd(entry.local, local) && sameEnd(entry.remote, remote))
        const expected = matching.find((entry) => entry.inode !== 0) ?? matching[0]
        assert.deepStrictEqual(SocketTable.find(table, byteOrder, local, remote), expected)
      }
      assert.isUndefined(
        SocketTable.find(table, byteOrder, { host: "192.0.2.1", port: 1 }, { host: "192.0.2.2", port: 2 })
      )
    }
  )

  it("finds an IPv4 address given in IPv6 form, and a socket listed in IPv6 form by its IPv4 address", () => {
    assert.strictEqual(SocketTable.find(ipv4Table, "LE", { host: "::ffff:127.0.0.1", port: 54321 }, relay)?.user, 1000)
    assert.strictEqual(SocketTable.find(ipv6Table, "LE", { host: "127.0.0.1", port: 57586 }, relay)?.user, 1001)
    // The Relay's own end of the connection lists the same ends the other way round.
    assert.strictEqual(SocketTable.find(ipv4Table, "LE", relay, { host: "127.0.0.1", port: 54321 })?.user, 0)
  })

  it.prop(
    "reads any text without failing, and no more entries than it has lines",
    [Schema.String, Schema.Literals(["BE", "LE"])],
    ([text, byteOrder]) => {
      assert.isAtMost(SocketTable.parse(text, byteOrder).length, text.split("\n").length)
    }
  )
})

layer(NodeServices.layer)("SocketTable.makeOwners", (it) => {
  /** A directory with `tcp` and `tcp6` tables like Linux's, in the machine's byte order. */
  const tables = Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    const byteOrder = endianness()
    const mapped = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1]
    const write = (name: string, entries: ReadonlyArray<Written>) =>
      fileSystem.writeFileString(`${directory}/${name}`, tableOf(entries, byteOrder))
    yield* write("tcp", [
      // The Relay's own end of the connection from port 54321, which is not the one asked about.
      { local: [loopback, 36803], remote: [loopback, 54321], user: 0, inode: 82212 },
      { local: [loopback, 54321], remote: [loopback, 36803], user: 1000, inode: 82211 },
      { local: [loopback, 54256], remote: [loopback, 36803], user: 0, inode: 0 }
    ])
    yield* write("tcp6", [{ local: [mapped, 57586], remote: [mapped, 36803], user: 1001, inode: 99001 }])
    return directory
  })

  it.effect("finds the user of a connection's far end, in either table", () =>
    Effect.gen(function*() {
      const owners = yield* SocketTable.makeOwners(yield* tables)
      assert.strictEqual(yield* owners.ownerOf({ host: "127.0.0.1", port: 54321 }, relay), 1000)
      assert.strictEqual(yield* owners.ownerOf({ host: "127.0.0.1", port: 57586 }, relay), 1001)
    }))

  it.effect("fails for a connection not listed, tables it cannot read, or one no process holds any more", () =>
    Effect.gen(function*() {
      const directory = yield* tables
      const owners = yield* SocketTable.makeOwners(directory)
      const missing = yield* SocketTable.makeOwners(`${directory}/missing`)
      const reasons = yield* Effect.forEach(
        [
          owners.ownerOf({ host: "127.0.0.1", port: 40000 }, relay),
          missing.ownerOf({ host: "127.0.0.1", port: 54321 }, relay)
        ],
        (owner) =>
          Effect.map(Effect.flip(owner), (error) => {
            assert.instanceOf(error, SocketOwners.OwnerUnknown)
            return error.reason
          })
      )
      assert.strictEqual(reasons[0], `${directory} lists no such connection`)
      assert.include(reasons[1], `${directory}/missing/tcp could not be read`)
      // The table lists the connection with no process holding it: closed before its check.
      const closed = yield* Effect.flip(owners.ownerOf({ host: "127.0.0.1", port: 54256 }, relay))
      assert.instanceOf(closed, SocketOwners.ConnectionClosed)
    }))
})

describe("SocketTable.makeOwners' reads", () => {
  it.effect("reads a table once for every lookup waiting when the read starts", () =>
    Effect.gen(function*() {
      const byteOrder = endianness()
      // Each read of `tcp` waits until the test gives it its text.
      const reads: Array<Deferred.Deferred<string>> = []
      const fileSystem = FileSystem.makeNoop({
        readFileString: (path) =>
          path.endsWith("/tcp")
            ? Effect.suspend(() => {
              const read = Deferred.makeUnsafe<string>()
              reads.push(read)
              return Deferred.await(read)
            })
            : Effect.succeed(header)
      })
      const owners = yield* SocketTable.makeOwners("/tables").pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem)
      )
      const connection = (port: number, user: number): Written => ({
        local: [loopback, port],
        remote: [loopback, relay.port],
        user,
        inode: port
      })
      const settled = Effect.gen(function*() {
        for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      })

      const first = yield* Effect.forkChild(owners.ownerOf({ host: "127.0.0.1", port: 50001 }, relay))
      yield* settled
      assert.strictEqual(reads.length, 1)
      // Two lookups asked while the first read was under way: they wait for the next.
      const later = yield* Effect.forkChild(Effect.all([
        owners.ownerOf({ host: "127.0.0.1", port: 50002 }, relay),
        owners.ownerOf({ host: "127.0.0.1", port: 50003 }, relay)
      ], { concurrency: 2 }))
      yield* settled
      assert.strictEqual(reads.length, 1)

      // The first read started before the later connections, so it does not list them.
      yield* Deferred.succeed(reads[0]!, tableOf([connection(50001, 1001)], byteOrder))
      assert.strictEqual(yield* Fiber.join(first), 1001)
      yield* settled
      assert.strictEqual(reads.length, 2)
      yield* Deferred.succeed(
        reads[1]!,
        tableOf([connection(50001, 1001), connection(50002, 1002), connection(50003, 1003)], byteOrder)
      )
      assert.deepStrictEqual(yield* Fiber.join(later), [1002, 1003])
      assert.strictEqual(reads.length, 2)
    }))

  it.effect("reads a table once for the lookups that asked before the read began", () =>
    Effect.gen(function*() {
      const byteOrder = endianness()
      // Each read of `tcp` waits until the test gives it its text.
      const reads: Array<Deferred.Deferred<string>> = []
      const fileSystem = FileSystem.makeNoop({
        readFileString: (path) =>
          path.endsWith("/tcp")
            ? Effect.suspend(() => {
              const read = Deferred.makeUnsafe<string>()
              reads.push(read)
              return Deferred.await(read)
            })
            : Effect.succeed(header)
      })
      const owners = yield* SocketTable.makeOwners("/tables").pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem)
      )
      const connection = (port: number, user: number): Written => ({
        local: [loopback, port],
        remote: [loopback, relay.port],
        user,
        inode: port
      })

      // Three lookups ask at once, before any read begins: one read serves them all.
      const lookups = yield* Effect.forkChild(Effect.all([
        owners.ownerOf({ host: "127.0.0.1", port: 50001 }, relay),
        owners.ownerOf({ host: "127.0.0.1", port: 50002 }, relay),
        owners.ownerOf({ host: "127.0.0.1", port: 50003 }, relay)
      ], { concurrency: 3 }))
      for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
      assert.strictEqual(reads.length, 1)
      yield* Deferred.succeed(
        reads[0]!,
        tableOf([connection(50001, 1001), connection(50002, 1002), connection(50003, 1003)], byteOrder)
      )
      assert.deepStrictEqual(yield* Fiber.join(lookups), [1001, 1002, 1003])
      assert.strictEqual(reads.length, 1)
    }))

  it.effect("reads in the context the owners were made in, not that of the lookup that starts the read", () =>
    Effect.gen(function*() {
      const fileSystem = FileSystem.makeNoop({
        readFileString: () => Effect.succeed(tableOf([], endianness()))
      })
      const spans: Array<string> = []
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name)
          return Tracer.nativeTracer.span(options)
        }
      })
      const traced = <A, E>(effect: Effect.Effect<A, E>, enabled: boolean) =>
        effect.pipe(Effect.withTracerEnabled(enabled), Effect.provideService(Tracer.Tracer, tracer))
      const lookup = { host: "127.0.0.1", port: 50001 }
      const owners = SocketTable.makeOwners("/tables").pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
      const tracedOwners = yield* traced(owners, true)
      const untracedOwners = yield* traced(owners, false)
      // A lookup that is not traced, as one for a Session whose Fetch is not, starts reads that are.
      yield* Effect.flip(traced(tracedOwners.ownerOf(lookup, relay), false))
      assert.deepStrictEqual(spans.filter((name) => name === "SocketTable.read").length, 2)
      // And a traced lookup starts no read's span on owners made untraced.
      spans.length = 0
      yield* Effect.flip(traced(untracedOwners.ownerOf(lookup, relay), true))
      assert.deepStrictEqual(spans.filter((name) => name.startsWith("SocketTable.")), ["SocketTable.ownerOf"])
    }))
})
