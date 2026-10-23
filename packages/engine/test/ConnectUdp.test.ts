// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { addressBytes } from "../src/Address.ts"
import * as ConnectUdp from "../src/ConnectUdp.ts"

const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const portNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
/** A value a variable-length integer carries here, up to 2^53 - 1. */
const safe = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))

const bytes = (...values: Array<number>) => Uint8Array.from(values)

describe("ConnectUdp's variable-length integers", () => {
  it("reads RFC 9000's examples, and takes no more than it needs", () => {
    // RFC 9000, appendix A.1.
    assert.deepStrictEqual(ConnectUdp.readVarint(bytes(0x9d, 0x7f, 0x3e, 0x7d), 0), {
      _tag: "Read",
      value: 494_878_333,
      length: 4
    })
    assert.deepStrictEqual(ConnectUdp.readVarint(bytes(0x7b, 0xbd), 0), { _tag: "Read", value: 15_293, length: 2 })
    assert.deepStrictEqual(ConnectUdp.readVarint(bytes(0x25, 0xff), 0), { _tag: "Read", value: 37, length: 1 })
    assert.deepStrictEqual(ConnectUdp.readVarint(bytes(0x40, 0x25), 0), { _tag: "Read", value: 37, length: 2 })
    assert.deepStrictEqual(ConnectUdp.readVarint(bytes(0x7b), 0), { _tag: "Incomplete" })
    // 151,288,809,941,952,652, past what a number holds exactly.
    assert.strictEqual(
      ConnectUdp.readVarint(bytes(0xc2, 0x19, 0x7c, 0x5e, 0xff, 0x14, 0xe8, 0x8c), 0)._tag,
      "Malformed"
    )
  })

  it.prop("reads back every value it writes, in the shortest form", [safe], ([value]) => {
    const written = ConnectUdp.varint(value)
    assert.deepStrictEqual(ConnectUdp.readVarint(Uint8Array.from(written), 0), {
      _tag: "Read",
      value,
      length: written.length
    })
    const shortest = value < 0x40 ? 1 : value < 0x4000 ? 2 : value < 0x40000000 ? 4 : 8
    assert.strictEqual(written.length, shortest)
  })
})

describe("ConnectUdp's capsules", () => {
  it("writes the bound form's capsules as its draft lays them out", () => {
    assert.deepStrictEqual(Array.from(ConnectUdp.assignUncompressed(2)), [0x11, 0x02, 0x02, 0x00])
    assert.deepStrictEqual(
      Array.from(ConnectUdp.contextCapsule(ConnectUdp.capsuleTypes.compressionAck, 2)),
      [0x12, 0x01, 0x02]
    )
    const datagram = ConnectUdp.uncompressedDatagram(2, {
      peer: { host: "192.0.2.42", port: 50000 },
      payload: Buffer.from("hi")
    })
    assert.deepStrictEqual(
      Array.from(datagram ?? []),
      [0x00, 0x0a, 0x02, 0x04, 0xc0, 0x00, 0x02, 0x2a, 0xc3, 0x50, 0x68, 0x69]
    )
    assert.isUndefined(
      ConnectUdp.uncompressedDatagram(2, { peer: { host: "peer.example", port: 1 }, payload: bytes() })
    )
  })

  it("reads a capsule whole, waits for the rest of one, and refuses one too long", () => {
    const capsule = ConnectUdp.capsule(0x00, bytes(1, 2, 3))
    assert.deepStrictEqual(ConnectUdp.readCapsule(Uint8Array.from([...capsule, 9]), 100), {
      _tag: "Read",
      value: { type: 0, value: bytes(1, 2, 3) },
      length: 5
    })
    for (let end = 0; end < capsule.length; end++) {
      assert.deepStrictEqual(ConnectUdp.readCapsule(capsule.subarray(0, end), 100), { _tag: "Incomplete" })
    }
    assert.strictEqual(ConnectUdp.readCapsule(capsule, 2)._tag, "Malformed")
  })

  it.prop(
    "reads back every datagram of the uncompressed context, IPv4 or IPv6",
    [
      Schema.Union([
        Schema.Array(octet).check(Schema.isBetweenLength(4, 4)),
        Schema.Array(octet).check(Schema.isBetweenLength(16, 16))
      ]),
      portNumber,
      Schema.Array(octet).check(Schema.isMaxLength(64)),
      safe
    ],
    ([address, port, payload, contextId]) => {
      // An IPv6 address written out in full, which the parser need not compress.
      const host = address.length === 4
        ? address.join(".")
        : Array.from(
          { length: 8 },
          (_, index) => ((address[2 * index] ?? 0) * 256 + (address[2 * index + 1] ?? 0)).toString(16)
        )
          .join(":")
      const written = ConnectUdp.uncompressedDatagram(contextId, {
        peer: { host, port },
        payload: Uint8Array.from(payload)
      })
      assert.isDefined(written)
      const capsule = ConnectUdp.readCapsule(written, 70_000)
      assert.strictEqual(capsule._tag, "Read")
      const datagram = capsule._tag === "Read" ? ConnectUdp.readHttpDatagram(capsule.value.value) : undefined
      assert.strictEqual(datagram?.contextId, contextId)
      const read = ConnectUdp.readUncompressed(datagram?.rest ?? bytes())
      // Port 0 names no peer UDP can send to.
      if (port === 0) {
        assert.isUndefined(read)
      } else {
        assert.strictEqual(read?.peer.port, port)
        assert.deepStrictEqual(Array.from(read?.payload ?? []), payload)
        // The same address, an IPv4 one in IPv6 form read back as IPv4.
        const mapped = address.length === 16 &&
          address.slice(0, 12).join() === [...Array<number>(10).fill(0), 255, 255].join()
        assert.deepStrictEqual(addressBytes(read?.peer.host ?? ""), mapped ? address.slice(12) : address)
      }
    }
  )

  it("reads an assignment of the uncompressed context or of one peer, and nothing else", () => {
    assert.deepStrictEqual(ConnectUdp.readAssignment(bytes(2, 0)), { contextId: 2, ipVersion: 0 })
    assert.deepStrictEqual(ConnectUdp.readAssignment(bytes(4, 4, 192, 0, 2, 1, 0, 53)), { contextId: 4, ipVersion: 4 })
    assert.deepStrictEqual(ConnectUdp.readAssignment(bytes(6, 6, ...Array<number>(16).fill(0), 0, 53)), {
      contextId: 6,
      ipVersion: 6
    })
    for (const value of [bytes(2), bytes(2, 0, 0), bytes(2, 5), bytes(4, 4, 192, 0, 2, 1, 0)]) {
      assert.isUndefined(ConnectUdp.readAssignment(value), Array.from(value).join(","))
    }
    assert.isUndefined(ConnectUdp.readUncompressed(bytes(5, 1, 2, 3, 4, 0, 1)))
    assert.isUndefined(ConnectUdp.readUncompressed(bytes(4, 1, 2, 3, 4, 0)))
  })

  it.prop(
    "reads any bytes without failing, taking no more than they hold",
    [Schema.Array(octet).check(Schema.isMaxLength(200))],
    ([values]) => {
      const input = Uint8Array.from(values)
      const capsule = ConnectUdp.readCapsule(input, 1000)
      if (capsule._tag === "Read") assert.isAtMost(capsule.length, input.length)
      ConnectUdp.readAssignment(input)
      ConnectUdp.readUncompressed(input)
      ConnectUdp.readHttpDatagram(input)
    }
  )
})

describe("ConnectUdp's requests", () => {
  it("asks for any peer with both variables `*`, and for one peer by its address", () => {
    assert.strictEqual(
      ConnectUdp.requestHead("any", "127.0.0.1:8080"),
      "GET /.well-known/masque/udp/%2A/%2A/ HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nConnection: Upgrade\r\n"
        + "Upgrade: connect-udp\r\nCapsule-Protocol: ?1\r\nConnect-UDP-Bind: ?1\r\n\r\n"
    )
    assert.strictEqual(
      ConnectUdp.requestHead({ host: "2001:db8::42", port: 443 }, "proxy.example:80", "Basic dTpw"),
      "GET /.well-known/masque/udp/2001%3Adb8%3A%3A42/443/ HTTP/1.1\r\nHost: proxy.example:80\r\n"
        + "Connection: Upgrade\r\nUpgrade: connect-udp\r\nCapsule-Protocol: ?1\r\nProxy-Authorization: Basic dTpw\r\n\r\n"
    )
  })

  it("reads a structured field's true, and nothing else, as true", () => {
    assert.isTrue(ConnectUdp.isTrue("?1"))
    assert.isTrue(ConnectUdp.isTrue(" ?1 "))
    for (const value of ["?0", "1", "true", "", undefined, ["?1"]]) assert.isFalse(ConnectUdp.isTrue(value))
  })
})
