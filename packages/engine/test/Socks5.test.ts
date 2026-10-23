// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import * as Socks5 from "../src/Socks5.ts"
import { addressBytes } from "./DnsAnswers.ts"

/** A byte, for the property tests. */
const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const word = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))
const portNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
/** A name of 1 to 255 bytes, as a request names a host for the proxy to resolve. */
const name = Schema.String.check(Schema.isPattern(/^[a-z0-9.-]{1,255}$/))

const requestFor = (target: Socks5.Endpoint) => {
  const bytes = Socks5.request("connect", target)
  assert.isDefined(bytes)
  return Array.from(bytes)
}

/** A reply as a server sends it, binding `bound`, encoded as `request` encodes a target. */
const replyBinding = (code: number, bound: Socks5.Endpoint) => Uint8Array.from([5, code, ...requestFor(bound).slice(2)])

describe("Socks5's messages", () => {
  it("offers the user name and password only when there are credentials", () => {
    assert.deepStrictEqual(Array.from(Socks5.greeting({ user: "u", password: "p" })), [5, 1, 2])
    assert.deepStrictEqual(Array.from(Socks5.greeting(undefined)), [5, 1, 0])
  })

  it("sends the user name and password as RFC 1929 does, in UTF-8", () => {
    assert.deepStrictEqual(Array.from(Socks5.authentication({ user: "user-session-1", password: "pé" })), [
      1,
      14,
      ...Buffer.from("user-session-1"),
      3,
      ...Buffer.from("pé")
    ])
  })

  it("takes credentials of 1 to 255 bytes each", () => {
    assert.isTrue(Socks5.canCarry({ user: "u", password: "p" }))
    assert.isTrue(Socks5.canCarry({ user: "u".repeat(255), password: "p".repeat(255) }))
    assert.isFalse(Socks5.canCarry({ user: "", password: "p" }))
    assert.isFalse(Socks5.canCarry({ user: "u", password: "" }))
    // 128 characters of two bytes each.
    assert.isFalse(Socks5.canCarry({ user: "é".repeat(128), password: "p" }))
  })

  it("names an address as such and anything else as a name, for the proxy to resolve", () => {
    assert.deepStrictEqual(requestFor({ host: "example.com", port: 443 }), [
      5,
      1,
      0,
      3,
      11,
      ...Buffer.from("example.com"),
      1,
      187
    ])
    assert.deepStrictEqual(requestFor({ host: "93.184.215.14", port: 80 }), [5, 1, 0, 1, 93, 184, 215, 14, 0, 80])
    assert.deepStrictEqual(requestFor({ host: "2001:db8::1", port: 8443 }), [
      5,
      1,
      0,
      4,
      ...addressBytes("2001:db8::1"),
      0x20,
      0xfb
    ])
    // An IPv4 tail, which the URL parser writes in hex.
    assert.deepStrictEqual(requestFor({ host: "::ffff:192.0.2.1", port: 1 }).slice(4, 20), [
      ...Array<number>(10).fill(0),
      0xff,
      0xff,
      192,
      0,
      2,
      1
    ])
  })

  it("names no target SOCKS5 cannot carry", () => {
    for (const host of ["", "a".repeat(256), "fe80::1%eth0"]) {
      assert.isUndefined(Socks5.request("connect", { host, port: 443 }), host)
    }
    assert.isDefined(Socks5.request("connect", { host: "a".repeat(255), port: 443 }))
  })

  it.prop(
    "names every IPv6 address by its sixteen bytes",
    [Schema.Array(word).check(Schema.isBetweenLength(8, 8)), portNumber],
    ([words, port]) => {
      const host = words.map((group) => group.toString(16)).join(":")
      const bytes = words.flatMap((group) => [group >> 8, group & 0xff])
      assert.deepStrictEqual(requestFor({ host, port }), [5, 1, 0, 4, ...bytes, port >> 8, port & 0xff])
    }
  )
})

/** That a reply binding `bound` reads back as it, and that every shorter part of it reads as incomplete. */
const assertReadsBack = (bound: Socks5.Endpoint) => {
  const bytes = replyBinding(0, bound)
  assert.deepStrictEqual(Socks5.reply(bytes), { _tag: "Read", value: { code: 0, bound }, length: bytes.length })
  for (let end = 0; end < bytes.length; end++) {
    assert.deepStrictEqual(Socks5.reply(bytes.subarray(0, end)), { _tag: "Incomplete" }, `${end} bytes`)
  }
}

describe("Socks5's parsers", () => {
  it("reads the method the proxy chose, and its answer to the credentials", () => {
    assert.deepStrictEqual(Socks5.methodChoice(Uint8Array.of(5, 2, 9)), { _tag: "Read", value: 2, length: 2 })
    assert.deepStrictEqual(Socks5.methodChoice(Uint8Array.of(5)), { _tag: "Incomplete" })
    assert.strictEqual(Socks5.methodChoice(Uint8Array.of(4, 0))._tag, "Malformed")
    assert.deepStrictEqual(Socks5.authenticationStatus(Uint8Array.of(1, 0)), { _tag: "Read", value: true, length: 2 })
    assert.deepStrictEqual(Socks5.authenticationStatus(Uint8Array.of(1, 1)), { _tag: "Read", value: false, length: 2 })
    assert.strictEqual(Socks5.authenticationStatus(Uint8Array.of(5, 0))._tag, "Malformed")
  })

  it("reads a reply's code and bound address, and leaves what follows it", () => {
    const bytes = Uint8Array.from([...replyBinding(0, { host: "198.51.100.7", port: 1080 }), 0x99])
    assert.deepStrictEqual(Socks5.reply(bytes), {
      _tag: "Read",
      value: { code: 0, bound: { host: "198.51.100.7", port: 1080 } },
      length: bytes.length - 1
    })
    assert.deepStrictEqual(Socks5.reply(replyBinding(5, { host: "2001:db8::7", port: 9 })), {
      _tag: "Read",
      value: { code: 5, bound: { host: "2001:db8::7", port: 9 } },
      length: 22
    })
    assert.strictEqual(Socks5.replyReason(5), "connection refused")
    assert.strictEqual(Socks5.replyReason(42), "reply code 42")
  })

  it("finds a reply malformed that is not SOCKS5's or names an unknown kind of address", () => {
    assert.strictEqual(Socks5.reply(Uint8Array.of(4, 0, 0, 1, 1, 2, 3, 4, 0, 1))._tag, "Malformed")
    assert.strictEqual(Socks5.reply(Uint8Array.of(5, 0, 0, 2, 1, 2, 3, 4, 0, 1))._tag, "Malformed")
  })

  it.prop(
    "reads back every IPv4 address a reply binds, and waits for every part of one",
    [Schema.Tuple([octet, octet, octet, octet]), portNumber],
    ([octets, port]) => assertReadsBack({ host: octets.join("."), port })
  )

  it.prop(
    "reads back every name a reply binds, and waits for every part of one",
    [name, portNumber],
    ([host, port]) => assertReadsBack({ host, port })
  )

  it.prop(
    "reads any bytes without failing, taking no more than they hold",
    [Schema.Array(octet).check(Schema.isMaxLength(300))],
    ([bytes]) => {
      for (const parse of [Socks5.reply, Socks5.methodChoice, Socks5.authenticationStatus]) {
        const parsed = parse(Uint8Array.from(bytes))
        if (parsed._tag === "Read") assert.isAtMost(parsed.length, bytes.length)
      }
    }
  )
})
