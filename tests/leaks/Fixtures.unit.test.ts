// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { addressesIn, addressLines } from "./Fixtures.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Group = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const V4 = Schema.Tuple([Byte, Byte, Byte, Byte])
const V6 = Schema.Tuple([Group, Group, Group, Group, Group, Group, Group, Group])

/** A host candidate for `address`, as WebRTC writes one. */
const candidate = (address: string) => `candidate:3 1 udp 2122262783 ${address} 54321 typ host generation 0`

/** An IPv6 address in its shortest form, as WebRTC writes it. */
const shortest = (groups: ReadonlyArray<number>) =>
  new URL(`http://[${groups.map((group) => group.toString(16)).join(":")}]`).hostname.slice(1, -1)

describe("addressesIn", () => {
  it.prop("finds any IPv4 address in a candidate", [V4], ([bytes]) => {
    assert.deepStrictEqual(addressesIn(candidate(bytes.join("."))), [bytes.join(".")])
  })

  it.prop("finds any IPv6 address in a candidate, written in full or shortest", [V6], ([groups]) => {
    const full = groups.map((group) => group.toString(16)).join(":")
    assert.deepStrictEqual(addressesIn(candidate(full)), [full])
    assert.deepStrictEqual(addressesIn(candidate(shortest(groups))), [shortest(groups)])
  })

  it("finds no address in a .local name, a fingerprint or a port", () => {
    assert.deepStrictEqual(addressesIn(candidate("8e9d0a43-73f2-4a0e-9b8e-0e11a2f2c1d5.local")), [])
    assert.deepStrictEqual(addressesIn("a=fingerprint:sha-256 5B:79:FB:FD:10:50:90:4C:01:F2:A3:B9"), [])
    assert.deepStrictEqual(addressesIn("m=application 9 UDP/DTLS/SCTP webrtc-datachannel"), [])
  })
})

describe("addressLines", () => {
  it("keeps an SDP's candidate and connection lines, not its origin line", () => {
    const sdp = [
      "v=0",
      "o=- 3812829497935584091 2 IN IP4 127.0.0.1",
      "c=IN IP4 198.51.100.7",
      "a=candidate:1 1 udp 2122260223 2001:db8::7 54321 typ host",
      "a=fingerprint:sha-256 5B:79"
    ].join("\r\n")
    assert.deepStrictEqual(addressLines(sdp), [
      "c=IN IP4 198.51.100.7",
      "a=candidate:1 1 udp 2122260223 2001:db8::7 54321 typ host"
    ])
  })
})
