// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { addresses, query } from "../src/DnsMessage.ts"
import { addressBytes, answer, encodeName } from "./DnsAnswers.ts"

/** A byte, for the property tests. */
const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

const queryFor = (name: string, type: "A" | "AAAA") => {
  const message = query(name, type)
  assert.isDefined(message)
  return message
}

describe("DnsMessage.query", () => {
  it("asks for one name's records, recursion desired, with ID 0", () => {
    assert.deepStrictEqual(
      Array.from(queryFor("peer.example", "AAAA")),
      [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 4, ...Buffer.from("peer"), 7, ...Buffer.from("example"), 0, 0, 28, 0, 1]
    )
    assert.deepStrictEqual(Array.from(queryFor("peer.example.", "A")).slice(-4), [0, 1, 0, 1])
  })

  it("refuses a name DNS cannot carry", () => {
    for (
      const name of ["", ".", "a..b", `${"a".repeat(64)}.example`, Array(128).fill("a").join("."), "pé.example", "a b"]
    ) {
      assert.isUndefined(query(name, "A"), name)
    }
    assert.isDefined(query(`${"a".repeat(63)}.example`, "A"))
  })
})

describe("DnsMessage.addresses", () => {
  it("reads the addresses of the asked type, those a CNAME leads to included, and no other record", () => {
    const asked = queryFor("peer.example", "A")
    const message = answer(asked, [
      { type: 5, data: encodeName("cdn.example") },
      { type: 1, owner: "cdn.example", data: [93, 184, 215, 14] },
      { type: 28, data: Array(16).fill(1) },
      { type: 1, owner: "cdn.example", data: [93, 184, 215, 15] }
    ])
    assert.deepStrictEqual(addresses(message, "A"), ["93.184.215.14", "93.184.215.15"])
  })

  it("writes IPv6 addresses in their shortest form", () => {
    const asked = queryFor("peer.example", "AAAA")
    const data = [0x26, 0x06, 0x28, 0x00, 0x02, 0x1f, 0xcb, 0x07, 0, 0, 0, 0, 0, 0, 0x68, 0x01]
    assert.deepStrictEqual(addresses(answer(asked, [{ type: 28, data }]), "AAAA"), ["2606:2800:21f:cb07::6801"])
  })

  it("reads a name that does not exist as having no addresses", () => {
    assert.deepStrictEqual(addresses(answer(queryFor("none.example", "A"), [], 0x8183), "A"), [])
  })

  it("reads no answer from an error, a truncated answer, a query or a malformed record", () => {
    const asked = queryFor("peer.example", "A")
    const record = { type: 1, data: [93, 184, 215, 14] }
    // SERVFAIL, REFUSED, and the TC bit set.
    for (const flags of [0x8182, 0x8185, 0x8380]) {
      assert.isUndefined(addresses(answer(asked, [record], flags), "A"), flags.toString(16))
    }
    assert.isUndefined(addresses(asked, "A"))
    assert.isUndefined(addresses(answer(asked, [{ type: 1, data: [93, 184, 215] }]), "A"))
    const whole = answer(asked, [record])
    assert.isUndefined(addresses(whole.subarray(0, whole.length - 1), "A"))
    assert.isUndefined(addresses(whole.subarray(0, 11), "A"))
  })

  it.prop(
    "reads back every IPv4 address an answer holds",
    [Schema.Array(Schema.Tuple([octet, octet, octet, octet])).check(Schema.isMaxLength(20))],
    ([octets]) => {
      const records = octets.map((data) => ({ type: 1, data }))
      assert.deepStrictEqual(
        addresses(answer(queryFor("peer.example", "A"), records), "A"),
        octets.map((data) => data.join("."))
      )
    }
  )

  it.prop(
    "reads back every IPv6 address an answer holds, written as an address of the same bytes",
    [Schema.Array(Schema.Array(octet).check(Schema.isBetweenLength(16, 16))).check(Schema.isMaxLength(20))],
    ([datas]) => {
      const records = datas.map((data) => ({ type: 28, data }))
      const read = addresses(answer(queryFor("peer.example", "AAAA"), records), "AAAA")
      assert.isDefined(read)
      assert.deepStrictEqual(read.map(addressBytes), datas)
      // Each in the shortest form, which the URL parser leaves as it is.
      for (const address of read) assert.strictEqual(new URL(`http://[${address}]`).hostname, `[${address}]`)
    }
  )

  it.prop(
    "reads any bytes without failing, as an answer or as none",
    [Schema.Array(octet).check(Schema.isMaxLength(600)), Schema.Literals(["A", "AAAA"])],
    ([bytes, type]) => {
      const read = addresses(Uint8Array.from(bytes), type)
      assert.isTrue(read === undefined || Array.isArray(read))
    }
  )
})
