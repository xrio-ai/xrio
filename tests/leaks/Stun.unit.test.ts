// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import {
  attributeTypes,
  messageLength,
  messageTypes,
  readMessage,
  readXorAddress,
  writeMessage,
  xorAddress
} from "./Stun.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Bytes = Schema.Array(Byte).check(Schema.isMaxLength(96))
const TransactionId = Schema.Array(Byte).check(Schema.isMinLength(12), Schema.isMaxLength(12))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const Group = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const V4 = Schema.Tuple([Byte, Byte, Byte, Byte])
const V6 = Schema.Tuple([Group, Group, Group, Group, Group, Group, Group, Group])
const Attribute = Schema.Struct({
  type: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x7fff })),
  value: Bytes
})
const Attributes = Schema.Array(Attribute).check(Schema.isMaxLength(4))

/** An IPv6 address in the shortest form, as `readXorAddress` writes one. */
const shortest = (address: string) => new URL(`http://[${address}]`).hostname.slice(1, -1)

describe("readXorAddress", () => {
  it.prop("reads back any IPv4 address and port", [V4, Port, TransactionId], ([bytes, port, id]) => {
    const address = bytes.join(".")
    const transactionId = Uint8Array.from(id)
    assert.deepStrictEqual(readXorAddress(xorAddress(address, port, transactionId), transactionId), { address, port })
  })

  it.prop("reads back any IPv6 address, in its shortest form, and port", [V6, Port, TransactionId], (
    [groups, port, id]
  ) => {
    const address = groups.map((group) => group.toString(16)).join(":")
    const transactionId = Uint8Array.from(id)
    assert.deepStrictEqual(readXorAddress(xorAddress(address, port, transactionId), transactionId), {
      address: shortest(address),
      port
    })
  })

  it.prop("reads any bytes without throwing, as an address or none", [Bytes, Bytes], ([value, id]) => {
    const read = readXorAddress(Uint8Array.from(value), Uint8Array.from(id))
    assert.isTrue(read === undefined || typeof read.address === "string")
  })

  it("reads none from a value too short for its family", () => {
    const transactionId = new Uint8Array(12)
    assert.isUndefined(readXorAddress(new Uint8Array(2), transactionId))
    assert.isUndefined(readXorAddress(Uint8Array.of(0, 2, 0, 0, 1, 2, 3, 4), transactionId))
  })
})

describe("readMessage", () => {
  it.prop("reads back any message's type, transaction ID and attributes", [Attributes, TransactionId], (
    [attributes, id]
  ) => {
    const transactionId = Uint8Array.from(id)
    const written = attributes.map((entry) => ({ type: entry.type, value: Uint8Array.from(entry.value) }))
    const message = readMessage(writeMessage(messageTypes.bindingRequest, transactionId, written))
    assert.isDefined(message)
    assert.strictEqual(message.type, messageTypes.bindingRequest)
    assert.deepStrictEqual(message.transactionId, transactionId)
    assert.deepStrictEqual(message.attributes, written)
  })

  it.prop("ends a signed message with MESSAGE-INTEGRITY and FINGERPRINT", [Attributes, TransactionId], (
    [attributes, id]
  ) => {
    const transactionId = Uint8Array.from(id)
    const written = attributes.map((entry) => ({ type: entry.type, value: Uint8Array.from(entry.value) }))
    const bytes = writeMessage(messageTypes.bindingSuccess, transactionId, written, {
      key: Uint8Array.of(1, 2, 3),
      fingerprint: true
    })
    assert.strictEqual(messageLength(bytes), bytes.length)
    const types = readMessage(bytes)?.attributes.map((entry) => entry.type)
    assert.deepStrictEqual(types?.slice(-2), [attributeTypes.messageIntegrity, attributeTypes.fingerprint])
  })

  it.prop("reads any bytes without throwing, as a message or none", [Bytes], ([bytes]) => {
    const message = readMessage(Uint8Array.from(bytes))
    assert.isTrue(message === undefined || typeof message.type === "number")
  })

  it("reads none from an incomplete message or one without the magic cookie", () => {
    const whole = writeMessage(messageTypes.bindingRequest, new Uint8Array(12), [{
      type: attributeTypes.username,
      value: Uint8Array.of(1, 2, 3, 4)
    }])
    assert.isUndefined(readMessage(whole.subarray(0, whole.length - 1)))
    const other = Uint8Array.from(whole)
    other[4] = 0
    assert.isUndefined(readMessage(other))
  })
})
