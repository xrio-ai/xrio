// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { fieldsOf, machineAddressesShown } from "./Candidates.ts"

/** The machine's addresses on macOS, where the exit's IPv4 address is the loopback's. */
const machine = new Set(["127.0.0.1", "::1", "192.168.1.20"])
const exit = "127.0.0.1"

/** A server-reflexive candidate's line in an SDP for `address`, with `related` as its related address. */
const reflexive = (address: string, related: string) =>
  `a=candidate:1 1 udp 1686052607 ${address} 50000 typ srflx raddr ${related} rport 0 generation 0`

describe("fieldsOf", () => {
  it("reads a candidate's address, type and related address, in an event's form and an SDP's", () => {
    const fields = { protocol: "udp", address: "127.0.0.1", type: "srflx", related: "0.0.0.0 0" }
    assert.deepStrictEqual(fieldsOf(reflexive("127.0.0.1", "0.0.0.0")), fields)
    assert.deepStrictEqual(fieldsOf(reflexive("127.0.0.1", "0.0.0.0").slice("a=".length)), fields)
  })
})

describe("machineAddressesShown", () => {
  it("takes the exit's address as a server-reflexive candidate's own address, with no related address of the machine's", () => {
    assert.deepStrictEqual(machineAddressesShown([reflexive("127.0.0.1", "0.0.0.0")], machine, exit), [])
  })

  it("refuses the exit's address as a server-reflexive candidate's related address", () => {
    assert.deepStrictEqual(machineAddressesShown([reflexive("127.0.0.1", "127.0.0.1")], machine, exit), [
      "127.0.0.1"
    ])
  })

  it("refuses another of the machine's addresses in a server-reflexive candidate, as its own address or its related one", () => {
    assert.deepStrictEqual(
      machineAddressesShown([reflexive("192.168.1.20", "0.0.0.0"), reflexive("127.0.0.1", "::1")], machine, exit),
      ["192.168.1.20", "::1"]
    )
  })

  it("refuses the exit's address in a host candidate", () => {
    const host = "candidate:2 1 udp 2122260223 127.0.0.1 50001 typ host generation 0"
    assert.deepStrictEqual(machineAddressesShown([host], machine, exit), ["127.0.0.1"])
  })

  it("takes the exit's address on a connection line, and refuses another of the machine's there", () => {
    assert.deepStrictEqual(machineAddressesShown(["c=IN IP4 127.0.0.1", "c=IN IP6 ::1"], machine, exit), ["::1"])
  })

  it("takes the exit's address however it is written", () => {
    assert.deepStrictEqual(machineAddressesShown([reflexive("::ffff:127.0.0.1", "0.0.0.0")], machine, exit), [])
  })
})
