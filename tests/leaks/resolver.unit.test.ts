// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { answered, question, refused } from "./resolver.ts"

// The id 0x1234, recursion desired, one question and one additional record.
const header = [0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 1]
// EDNS(0): the root name, type OPT, a 1232-byte payload, no options.
const edns = [0, 0, 41, 0x04, 0xd0, 0, 0, 0, 0, 0, 0]

/** A query for `name` of `type`, with an EDNS record after the question. */
const query = (name: string, type: number) => {
  const labels = name.split(".").flatMap((label) => [label.length].concat(Array.from(new TextEncoder().encode(label))))
  return Uint8Array.from([...header, ...labels, 0, type >> 8, type & 0xff, 0, 1, ...edns])
}

const Label = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/))
const Name = Schema.NonEmptyArray(Label).check(Schema.isMaxLength(4))
const Type = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Bytes = Schema.Array(Byte).check(Schema.isMaxLength(64))
const Addresses = Schema.Array(Schema.Tuple([Byte, Byte, Byte, Byte])).check(Schema.isMaxLength(4))

describe("question", () => {
  it.prop("reads back any query's name, lower-cased, and type", [Name, Type], ([labels, type]) => {
    assert.deepInclude(question(query(labels.join("."), type)), { name: labels.join(".").toLowerCase(), type })
  })

  it.prop("reads any bytes without throwing, as a question or none", [Bytes], ([bytes]) => {
    const asked = question(Uint8Array.from(bytes))
    assert.isTrue(asked === undefined || typeof asked.name === "string")
  })

  it("reads a query's name, lower-cased, and type", () => {
    assert.deepInclude(question(query("Control.Leak.test", 28)), { name: "control.leak.test", type: 28 })
  })

  it("reads no question from a response, a short message or a truncated name", () => {
    const response = query("a.test", 1)
    response[2] = 0x81
    assert.isUndefined(question(response))
    assert.isUndefined(question(Uint8Array.of(0, 1, 2)))
    assert.isUndefined(question(query("a.test", 1).subarray(0, 15)))
  })

  it("reads no question from a compressed name", () => {
    const pointer = query("a.test", 1)
    pointer[12] = 0xc0
    assert.isUndefined(question(pointer))
  })
})

describe("refused", () => {
  it.prop("refuses any query with its own id and question", [Name, Type], ([labels, type]) => {
    const answer = refused(query(labels.join("."), type))
    assert.isDefined(answer)
    assert.strictEqual(answer[3], 0x05)
    const asQuery = Uint8Array.from([...answer.subarray(0, 2), 0x01, 0x00, ...answer.subarray(4)])
    assert.deepInclude(question(asQuery), { name: labels.join(".").toLowerCase(), type })
  })

  it("answers with the query's id and question, REFUSED, and no records", () => {
    const asked = query("dns.leak.test", 1)
    const answer = refused(asked)
    assert.isDefined(answer)
    assert.deepStrictEqual([...answer.subarray(0, 2)], [0x12, 0x34])
    // The response bit and the recursion bit, and REFUSED.
    assert.deepStrictEqual([...answer.subarray(2, 4)], [0x81, 0x05])
    assert.deepStrictEqual([...answer.subarray(4, 12)], [0, 1, 0, 0, 0, 0, 0, 0])
    assert.deepInclude(question(Uint8Array.from([...answer.subarray(0, 2), 0x01, 0x00, ...answer.subarray(4)])), {
      name: "dns.leak.test",
      type: 1
    })
    assert.strictEqual(answer.length, asked.length - 11)
  })
})

describe("answered", () => {
  it.prop("answers any A query with its addresses, and any other type with none", [Name, Type, Addresses], (
    [labels, type, addresses]
  ) => {
    const asked = query(labels.join("."), type)
    const answer = answered(asked, addresses.map((address) => address.join(".")))
    assert.isDefined(answer)
    const end = question(asked)?.end ?? 0
    const records = type === 1 ? addresses : []
    assert.deepStrictEqual([...answer.subarray(0, 2)], [0x12, 0x34])
    // The response, recursion and recursion-available bits, no error, one question and the records.
    assert.deepStrictEqual([...answer.subarray(2, 8)], [0x81, 0x80, 0, 1, records.length >> 8, records.length & 0xff])
    assert.deepStrictEqual([...answer.subarray(12, end)], [...asked.subarray(12, end)])
    // Each record: a pointer to the question's name, type A, class IN, a minute to live, and its address.
    assert.strictEqual(answer.length, end + 16 * records.length)
    records.forEach((address, index) => {
      const at = end + 16 * index
      assert.deepStrictEqual([...answer.subarray(at, at + 16)], [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address])
    })
  })

  it.prop("answers any bytes without throwing, with an answer or none", [Bytes, Addresses], ([bytes, addresses]) => {
    const answer = answered(Uint8Array.from(bytes), addresses.map((address) => address.join(".")))
    assert.isTrue(answer === undefined || answer.length >= 12)
  })
})
