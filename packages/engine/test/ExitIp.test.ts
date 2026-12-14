// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { CountryCode } from "xrio-contract"
import { parseEcho } from "../src/ExitIp.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Group = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))
const Ipv4 = Schema.Tuple([Byte, Byte, Byte, Byte]).pipe(Arbitrary.schema, Arbitrary.map((bytes) => bytes.join(".")))
const Ipv6 = Schema.Tuple([Group, Group, Group, Group, Group, Group, Group, Group]).pipe(
  Arbitrary.schema,
  Arbitrary.map((groups) => groups.map((group) => group.toString(16)).join(":"))
)
/** An IPv4 or an IPv6 address, as an endpoint may write it. */
const Address = Schema.Boolean.pipe(Arbitrary.schema, Arbitrary.flatMap((v6) => v6 ? Ipv6 : Ipv4))
/** Two letters that are not one of the codes ISO 3166 leaves for private use: AA, QM to QZ, XA to XZ and ZZ. */
const Country = Schema.String.check(Schema.isPattern(/^([B-PR-WY][A-Z]|A[B-Z]|Q[A-L]|Z[A-Y])$/))

/** A country as the contract writes it. */
const countryCode = Schema.decodeSync(CountryCode)

/** An address written the one way it can be. */
const canonical = (address: string) =>
  address.includes(":") ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address

describe("parseEcho", () => {
  it("reads an answer of one ip= line with no country, the default endpoint's form, for either kind of address", () => {
    assert.deepStrictEqual(parseEcho("ip=203.0.113.9\n"), { address: "203.0.113.9", country: undefined })
    assert.deepStrictEqual(parseEcho("ip=2001:db8::1\n"), { address: "2001:db8::1", country: undefined })
  })

  it("reads the address and country of a trace answer in lines of key=value", () => {
    const answer =
      "fl=29f\nh=cloudflare.com\nip=93.184.216.34\nts=1759575000.1\nvisit_scheme=https\nloc=de\ntls=TLSv1.3\n"
    assert.deepStrictEqual(parseEcho(answer), { address: "93.184.216.34", country: countryCode("DE") })
  })

  it("reads an answer that is the address alone", () => {
    assert.deepStrictEqual(parseEcho(" 198.51.100.4\n"), { address: "198.51.100.4", country: undefined })
  })

  it("writes an address the one way it can be, so the same address always compares equal", () => {
    assert.strictEqual(parseEcho("2001:DB8:0:0:0:0:0:1")?.address, "2001:db8::1")
    assert.strictEqual(parseEcho("ip=::ffff:203.0.113.9")?.address, "203.0.113.9")
  })

  it("leaves out a country that is no country", () => {
    // XX and ZZ are for private use, which endpoints answer with for an address they cannot place.
    for (const loc of ["XX", "zz", "AA", "qm", "T1", "XX1", "ß", "ıd", ""]) {
      assert.deepStrictEqual(parseEcho(`ip=93.184.216.34\nloc=${loc}`), {
        address: "93.184.216.34",
        country: undefined
      }, loc)
    }
  })

  it("finds no address in an answer without one, or with one that only a local network has", () => {
    for (
      const answer of [
        "",
        "hello",
        "ip=not-an-ip\nloc=US",
        "<html>93.184.216.34</html>",
        "ip=999.1.1.1",
        "fe80::1%eth0"
      ]
    ) {
      assert.isUndefined(parseEcho(answer), answer)
    }
  })

  it.prop(
    "reads back any address, written the one way it can be, and any country, in either form of answer",
    [Address, Country],
    ([address, country]) => {
      const expected = canonical(address)
      assert.deepStrictEqual(parseEcho(`h=example\r\nip=${address}\r\nloc=${country.toLowerCase()}\r\n`), {
        address: expected.startsWith("::ffff:") ? parseEcho(expected)?.address ?? "" : expected,
        country: countryCode(country)
      })
      assert.strictEqual(parseEcho(address)?.address, parseEcho(`ip=${address}`)?.address)
    }
  )
})
