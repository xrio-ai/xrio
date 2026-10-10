// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { proxySourceResumption as captured } from "./captured/ProxySourceResumption.ts"
import { clientHelloRecordsLength, parseClientHello, parseHttp2Start } from "./Tls.ts"

const u8 = (value: number) => [value & 0xff]
const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff]
const u24 = (value: number) => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
const with16 = (bytes: ReadonlyArray<number>) => [...u16(bytes.length), ...bytes]
const with8 = (bytes: ReadonlyArray<number>) => [...u8(bytes.length), ...bytes]
const extension = (type: number, data: ReadonlyArray<number>) => [...u16(type), ...with16(data)]
const ascii = (text: string) => [...Buffer.from(text, "latin1")]

/** The GREASE values of RFC 8701. */
const greaseValues = Array.from({ length: 16 }, (_, index) => index * 0x1010 + 0x0a0a)

/** What changes between Chromium's ClientHellos without changing what they offer. */
interface Random {
  readonly grease: number
  readonly key: ReadonlyArray<number>
  readonly echKey: ReadonlyArray<number>
  readonly echPayload: ReadonlyArray<number>
}

const fixed: Random = {
  grease: 0x2a2a,
  key: Array.from({ length: 32 }, () => 1),
  echKey: Array.from({ length: 32 }, () => 2),
  echPayload: [3]
}

/** A ClientHello's handshake message, as Chromium sends one, with two GREASE extensions among the real ones. */
const clientHello = (random: Random = fixed, extra: ReadonlyArray<number> = []) => {
  const body = [
    ...u16(0x0303),
    ...Array.from({ length: 32 }, (_, index) => index),
    ...with8(Array.from({ length: 32 }, () => 7)),
    ...with16([...u16(random.grease), ...u16(0x1301), ...u16(0xc02b)]),
    ...with8([0]),
    ...with16([
      ...extension(random.grease, []),
      ...extension(0, with16([0, ...with16(ascii("localhost"))])),
      ...extension(10, [...with16([...u16(random.grease), ...u16(4588), ...u16(29)]), ...extra]),
      ...extension(16, with16([...with8(ascii("h2")), ...with8(ascii("http/1.1"))])),
      ...extension(43, with8([...u16(random.grease), ...u16(0x0304), ...u16(0x0303)])),
      ...extension(51, with16([...u16(random.grease), ...with16([0]), ...u16(29), ...with16(random.key)])),
      ...extension(65037, [0, ...u16(1), ...u16(1), 0x42, ...with16(random.echKey), ...with16(random.echPayload)]),
      ...extension(21, [0, 0, 0]),
      ...extension(0xfafa, [0])
    ])
  ]
  return [1, ...u24(body.length), ...body]
}
const record = (payload: ReadonlyArray<number>, version = 0x0301) => [22, ...u16(version), ...with16(payload)]

/** The message in records split at `points`. */
const split = (message: ReadonlyArray<number>, points: ReadonlyArray<number>) => {
  const cuts = [...new Set(points.map((point) => point % message.length).filter((point) => point > 0))]
    .toSorted((a, b) => a - b)
  return [0, ...cuts].flatMap((from, index) => record(message.slice(from, cuts[index] ?? message.length)))
}

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

describe("parseClientHello", () => {
  it.effect("reads what a ClientHello offers, without what is random or GREASE", () =>
    Effect.gen(function*() {
      const { extensionOrder, hello } = yield* parseClientHello(new Uint8Array(record(clientHello())))
      assert.deepStrictEqual(hello.cipherSuites, ["GREASE", 0x1301, 0xc02b])
      assert.strictEqual(hello.sessionIdLength, 32)
      assert.deepStrictEqual(hello.extensionTypes, [0, 10, 16, 21, 43, 51, 65037])
      assert.deepStrictEqual(hello.greaseExtensions, ["", "00"])
      assert.deepStrictEqual(hello.extensions["0"], ["localhost"])
      assert.deepStrictEqual(hello.extensions["10"], ["GREASE", 4588, 29])
      assert.deepStrictEqual(hello.extensions["16"], ["h2", "http/1.1"])
      assert.deepStrictEqual(hello.extensions["43"], ["GREASE", 0x0304, 0x0303])
      assert.deepStrictEqual(hello.extensions["51"], [["GREASE", 1], [29, 32]])
      assert.deepStrictEqual(hello.extensions["65037"], { kind: 0, kdf: 1, aead: 1, encLength: 32 })
      assert.strictEqual(hello.extensions["21"], "present")
      assert.deepStrictEqual(extensionOrder, ["GREASE", 0, 10, 16, 43, 51, 65037, 21, "GREASE"])
      assert.deepStrictEqual([hello.recordVersion, hello.recordCount], [0x0301, 1])
    }))

  it.effect("tells ClientHellos apart by their record's version", () =>
    Effect.gen(function*() {
      const first = yield* parseClientHello(new Uint8Array(record(clientHello(), 0x0301)))
      const other = yield* parseClientHello(new Uint8Array(record(clientHello(), 0x0303)))
      assert.notDeepEqual(first.hello, other.hello)
      assert.strictEqual(other.hello.recordVersion, 0x0303)
    }))

  it.effect.prop(
    "reads the same ClientHello however it is split into records, its handshake header too, but for the count",
    [Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })))],
    ([points]) =>
      Effect.gen(function*() {
        const message = clientHello()
        const records = split(message, points)
        assert.isUndefined(clientHelloRecordsLength(new Uint8Array(records.slice(0, records.length - 1))))
        assert.strictEqual(clientHelloRecordsLength(new Uint8Array([...records, 23, 3, 3])), records.length)
        const whole = yield* parseClientHello(new Uint8Array(record(message)))
        const parts = yield* parseClientHello(new Uint8Array(records))
        // The same but for how many records carried it.
        assert.deepStrictEqual({ ...parts, hello: { ...parts.hello, recordCount: 1 } }, whole)
        assert.strictEqual(
          parts.hello.recordCount,
          new Set(points.map((point) => point % message.length).filter((point) => point > 0)).size + 1
        )
      })
  )

  it.effect.prop(
    "reads the same ClientHello whatever GREASE values, keys and Encrypted Client Hello payload it carries",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
      Schema.Array(Byte).check(Schema.isBetweenLength(32, 32)),
      Schema.Array(Byte).check(Schema.isBetweenLength(1, 300))
    ],
    ([greaseIndex, key, echPayload]) =>
      Effect.gen(function*() {
        const random: Random = { grease: greaseValues[greaseIndex] ?? 0x0a0a, key, echKey: key, echPayload }
        assert.deepStrictEqual(
          (yield* parseClientHello(new Uint8Array(record(clientHello(random))))).hello,
          (yield* parseClientHello(new Uint8Array(record(clientHello())))).hello
        )
      })
  )

  it.effect("reads a resumption's pre-shared key as the lengths of its tickets and binders", () =>
    Effect.gen(function*() {
      // A full handshake and a resumption of its session, as Chrome for Testing sent them in a CI run.
      const [full, resumption] = captured.headful.network.hellos.map(({ evidence }) =>
        Buffer.from(evidence.records, "hex")
      )
      assert.isDefined(full)
      assert.isDefined(resumption)
      const fullHello = (yield* parseClientHello(full)).hello
      const { hello } = yield* parseClientHello(resumption)
      const { "41": psk, ...others } = hello.extensions
      assert.deepStrictEqual(psk, { identities: [192], binders: [32] })
      // The tickets, ages and binders are new on every connection: the
      // ticket and its age come before the binders' two length fields.
      const other = Buffer.from(resumption)
      for (let index = other.length - 231; index < other.length; index++) {
        if (index < other.length - 35 || index >= other.length - 32) other[index] = (other[index] ?? 0) ^ 0xff
      }
      assert.deepStrictEqual((yield* parseClientHello(other)).hello, hello)
      // Otherwise the same ClientHello as the full handshake's.
      assert.deepStrictEqual(
        { ...hello, extensionTypes: hello.extensionTypes.filter((type) => type !== 41), extensions: others },
        fullHello
      )
    }))

  it.effect("fails with a typed error on bytes that are not a ClientHello, or have bytes to spare", () =>
    Effect.gen(function*() {
      const notHello = yield* Effect.flip(parseClientHello(new Uint8Array(record([2, ...u24(0)]))))
      assert.strictEqual(notHello._tag, "TlsParseError")
      assert.include(notHello.message, "not a ClientHello")
      const short = yield* Effect.flip(parseClientHello(new Uint8Array(record(clientHello().slice(0, 20)))))
      assert.include(short.message, "end early")
      const spare = yield* Effect.flip(parseClientHello(new Uint8Array(record(clientHello(fixed, [0])))))
      assert.include(spare.message, "Extension 10 has 1 bytes too many")
    }))
})

const frame = (type: number, flags: number, stream: number, payload: ReadonlyArray<number>) => [
  ...u24(payload.length),
  type,
  flags,
  ...u16(stream >> 16),
  ...u16(stream & 0xffff),
  ...payload
]
const preface = ascii("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
// A SETTINGS parameter with the value 1.
const parameter = (id: number) => [...u16(id), ...u16(0), ...u16(1)]
const settings = frame(4, 0, 0, [...u16(1), ...u16(1), ...u16(0), ...u16(2), ...u16(0), ...u16(0)])
const start = [
  ...preface,
  ...settings,
  ...frame(8, 0, 0, [...u16(0x00ef), ...u16(0x0001)]),
  ...frame(1, 0x25, 1, [0x80, 0, 0, 0, 255, 0x82])
]

describe("parseHttp2Start", () => {
  it.effect("reads the SETTINGS in order, the window update and the first request's priority", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* parseHttp2Start(new Uint8Array(start)), {
        frames: [
          { type: "SETTINGS", stream: 0, ack: false, settings: [[1, 65536], [2, 0]] },
          { type: "WINDOW_UPDATE", stream: 0, increment: 0x00ef0001 },
          { type: "HEADERS", stream: 1, flags: 0x25, priority: [true, 0, 256] }
        ],
        requested: true
      })
    }))

  it.effect("waits for the first HEADERS frame, and reads what a connection closed without one sent", () =>
    Effect.gen(function*() {
      const beforeHeaders = new Uint8Array([...preface, ...settings])
      assert.isUndefined(yield* parseHttp2Start(beforeHeaders))
      assert.deepStrictEqual(yield* parseHttp2Start(beforeHeaders, true), {
        frames: [{ type: "SETTINGS", stream: 0, ack: false, settings: [[1, 65536], [2, 0]] }],
        requested: false
      })
      const cut = yield* Effect.flip(parseHttp2Start(new Uint8Array(start.slice(0, start.length - 3)), true))
      assert.include(cut.message, "middle of a frame")
      // A frame's header alone, its payload never sent.
      const header = yield* Effect.flip(parseHttp2Start(new Uint8Array([...preface, ...settings.slice(0, 9)]), true))
      assert.include(header.message, "middle of a frame")
    }))

  it.effect("tells HTTP/2 starts apart by the order of their frames", () =>
    Effect.gen(function*() {
      const update = frame(8, 0, 0, [...u16(0), ...u16(1)])
      const priority = frame(2, 0, 3, [0, 0, 0, 0, 15])
      const headers = frame(1, 0x05, 1, [0x82])
      const one = yield* parseHttp2Start(new Uint8Array([...preface, ...settings, ...update, ...priority, ...headers]))
      const other = yield* parseHttp2Start(
        new Uint8Array([...preface, ...settings, ...priority, ...update, ...headers])
      )
      assert.notDeepEqual(one, other)
      assert.deepStrictEqual(one?.frames.map((sent) => sent.type), ["SETTINGS", "WINDOW_UPDATE", "PRIORITY", "HEADERS"])
    }))

  it.effect("tells HTTP/2 starts apart by which SETTINGS frame carried each parameter", () =>
    Effect.gen(function*() {
      const headers = frame(1, 0x05, 1, [0x82])
      const two = yield* parseHttp2Start(
        new Uint8Array([...preface, ...frame(4, 0, 0, parameter(1)), ...frame(4, 0, 0, parameter(2)), ...headers])
      )
      const merged = yield* parseHttp2Start(
        new Uint8Array([
          ...preface,
          ...frame(4, 0, 0, [...parameter(1), ...parameter(2)]),
          ...frame(4, 0, 0, []),
          ...headers
        ])
      )
      assert.notDeepEqual(two, merged)
    }))

  it.effect("fails on a connection without the preface", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(parseHttp2Start(new Uint8Array(ascii("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))))
      assert.include(error.message, "preface")
    }))

  it.effect.prop(
    "fails on a SETTINGS, WINDOW_UPDATE or PRIORITY frame of the wrong length",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40 }))],
    ([length]) =>
      Effect.gen(function*() {
        const payload = Array.from({ length }, () => 0)
        const parse = (type: number) =>
          Effect.exit(
            parseHttp2Start(new Uint8Array([...preface, ...frame(type, 0, type === 2 ? 3 : 0, payload)]), true)
          )
        assert.strictEqual((yield* parse(4))._tag, length % 6 === 0 ? "Success" : "Failure")
        assert.strictEqual((yield* parse(8))._tag, length === 4 ? "Success" : "Failure")
        assert.strictEqual((yield* parse(2))._tag, length === 5 ? "Success" : "Failure")
      })
  )
})
