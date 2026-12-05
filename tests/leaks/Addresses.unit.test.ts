// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { addressesIn, canonicalAddress, withAddressesShown } from "./Addresses.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Group = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const V4 = Schema.Tuple([Byte, Byte, Byte, Byte])
const V6 = Schema.Tuple([Group, Group, Group, Group, Group, Group, Group, Group])

/** A host candidate for `address`, as WebRTC writes one. */
const candidate = (address: string) => `candidate:3 1 udp 2122262783 ${address} 54321 typ host generation 0`

/** An IPv6 address in its shortest form, as WebRTC writes it. */
const shortest = (groups: ReadonlyArray<number>) =>
  new URL(`http://[${groups.map((group) => group.toString(16)).join(":")}]`).hostname.slice(1, -1)

/**
 * Each way of writing the IPv4 address of `bytes` as IPv6 that the
 * system's parser reads: the zero groups written short, long or padded,
 * and the IPv4 address dotted or in two groups, in either case. The second
 * is the spelling an earlier pattern missed.
 */
const mapped = ([first, second, third, fourth]: readonly [number, number, number, number]) => {
  const dotted = [first, second, third, fourth].join(".")
  const high = (first * 256 + second).toString(16)
  const low = (third * 256 + fourth).toString(16)
  return [
    `::ffff:${dotted}`,
    `0:0:0:0:0:ffff:${dotted}`,
    `0000:0000:0000:0000:0000:ffff:${dotted}`,
    `0::ffff:${dotted}`,
    `::0:ffff:${dotted}`,
    `::ffff:${high}:${low}`,
    `0:0:0:0:0:ffff:${high}:${low}`,
    `0000:0000:0000:0000:0000:ffff:${high.padStart(4, "0")}:${low.padStart(4, "0")}`.toUpperCase()
  ]
}

describe("addressesIn", () => {
  it.prop("finds any IPv4 address in a candidate", [V4], ([bytes]) => {
    assert.deepStrictEqual(addressesIn(candidate(bytes.join("."))), [bytes.join(".")])
  })

  it.prop(
    "finds any IPv6 address in a candidate, written in full or shortest, as its one spelling",
    [V6],
    ([groups]) => {
      const full = groups.map((group) => group.toString(16)).join(":")
      assert.deepStrictEqual(addressesIn(candidate(full)), [canonicalAddress(shortest(groups))])
      assert.deepStrictEqual(addressesIn(candidate(shortest(groups))), [canonicalAddress(shortest(groups))])
    }
  )

  it("finds an address before its port, in brackets, or at a sentence's end, and none in a time or a version", () => {
    assert.deepStrictEqual(addressesIn("stun:203.0.113.7:3478"), ["203.0.113.7"])
    assert.deepStrictEqual(addressesIn("[2001:db8::7]:443"), ["2001:db8::7"])
    assert.deepStrictEqual(addressesIn("connected to 203.0.113.7."), ["203.0.113.7"])
    assert.deepStrictEqual(addressesIn("at 18:12:06, version 156.0.8078.80"), [])
  })

  it("finds no address in a .local name, a fingerprint or a port", () => {
    assert.deepStrictEqual(addressesIn(candidate("8e9d0a43-73f2-4a0e-9b8e-0e11a2f2c1d5.local")), [])
    assert.deepStrictEqual(addressesIn("a=fingerprint:sha-256 5B:79:FB:FD:10:50:90:4C:01:F2:A3:B9"), [])
    assert.deepStrictEqual(addressesIn("m=application 9 UDP/DTLS/SCTP webrtc-datachannel"), [])
  })
})

describe("withAddressesShown", () => {
  it("writes each address of the machine's own network as such, and leaves every other address and word", () => {
    const sdp = [
      candidate("192.168.1.20"),
      candidate("fe80::1c2b:3a4d:5e6f:7081"),
      candidate("fd7a:115c:a1e0::51"),
      candidate("100.101.102.103"),
      candidate("203.0.113.7"),
      candidate("2001:db8::7"),
      "c=IN IP4 0.0.0.0",
      "a=fingerprint:sha-256 5B:79:FB:FD:10:50:90:4C:01:F2:A3:B9"
    ].join("\n")
    assert.deepStrictEqual(withAddressesShown(sdp, new Set()).split("\n"), [
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("203.0.113.7"),
      candidate("2001:db8::7"),
      "c=IN IP4 0.0.0.0",
      "a=fingerprint:sha-256 5B:79:FB:FD:10:50:90:4C:01:F2:A3:B9"
    ])
  })

  it("hides the machine's own addresses whatever their scope, and an IPv4 address written as IPv6 by the one in it", () => {
    // Global addresses, as if they were this machine's interfaces'.
    const own = new Set(["2001:db8:5::20", "203.0.113.20"])
    const sdp = [
      candidate("2001:db8:5::20"),
      candidate("203.0.113.20"),
      candidate("::ffff:192.168.1.20"),
      candidate("::ffff:203.0.113.20"),
      candidate("::ffff:203.0.113.21"),
      candidate("2001:db8:5::21"),
      candidate("::ffff:cb00:7114"),
      candidate("2001:db8:5:0:0:0:0:20"),
      candidate("2001:0db8:0005::0020"),
      "raddr 203.0.113.20:54321, [2001:db8:5::20]:443, fe80::1%en0."
    ].join("\n")
    assert.deepStrictEqual(withAddressesShown(sdp, own).split("\n"), [
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("::ffff:203.0.113.21"),
      candidate("2001:db8:5::21"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      "raddr <local network>:54321, [<local network>]:443, <local network>."
    ])
  })

  it.prop("hides each spelling of the machine's own IPv4 address", [V4], ([bytes]) => {
    const own = new Set([bytes.join(".")])
    for (const spelling of [bytes.join("."), ...mapped(bytes)]) {
      assert.strictEqual(withAddressesShown(candidate(spelling), own), candidate("<local network>"), spelling)
    }
  })

  it.prop("hides each spelling of the machine's own IPv6 address", [V6], ([groups]) => {
    const own = new Set([shortest(groups)])
    const spellings = [
      shortest(groups),
      groups.map((group) => group.toString(16)).join(":"),
      groups.map((group) => group.toString(16).padStart(4, "0").toUpperCase()).join(":")
    ]
    for (const spelling of spellings) {
      assert.strictEqual(withAddressesShown(candidate(spelling), own), candidate("<local network>"), spelling)
    }
  })

  it.prop("hides any private IPv4 address in a candidate", [Byte, Byte, Byte], ([second, third, fourth]) => {
    assert.strictEqual(
      withAddressesShown(candidate(`10.${second}.${third}.${fourth}`), new Set()),
      candidate("<local network>")
    )
  })
})

describe("canonicalAddress", () => {
  it("writes each spelling of one address alike", () => {
    for (const spelling of ["203.0.113.20", ...mapped([203, 0, 113, 20])]) {
      assert.strictEqual(canonicalAddress(spelling), "203.0.113.20", spelling)
    }
    for (const spelling of ["2001:db8:5::20", "2001:db8:5:0:0:0:0:20", "2001:0DB8:0005::0020", "2001:db8:5::20%en0"]) {
      assert.strictEqual(canonicalAddress(spelling), "2001:db8:5::20", spelling)
    }
    assert.strictEqual(canonicalAddress("not an address"), "not an address")
  })
})
