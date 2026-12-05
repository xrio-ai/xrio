// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import {
  addressesIn,
  addressLines,
  counts,
  nameserversIn,
  searchDomainsIn,
  withAddressesShown,
  withoutSearchDomains
} from "./Fixtures.ts"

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
      candidate("2001:db8:5::21")
    ].join("\n")
    assert.deepStrictEqual(withAddressesShown(sdp, own).split("\n"), [
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("<local network>"),
      candidate("::ffff:203.0.113.21"),
      candidate("2001:db8:5::21")
    ])
  })

  it.prop("hides any private IPv4 address in a candidate", [Byte, Byte, Byte], ([second, third, fourth]) => {
    assert.strictEqual(
      withAddressesShown(candidate(`10.${second}.${third}.${fourth}`), new Set()),
      candidate("<local network>")
    )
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

// Labels of names and of search domains, apart, so that no name ends in a
// search domain by chance.
const NameLabel = Schema.String.check(Schema.isPattern(/^n[\da-z]{0,5}$/))
const DomainLabel = Schema.String.check(Schema.isPattern(/^d[\da-z]{0,5}$/))
const Name = Schema.Array(NameLabel).check(Schema.isBetweenLength(1, 3))

/**
 * A search list: a domain and domains under it, longest last, as in
 * `search example.test corp.example.test`, where a name with the second
 * appended also ends in the first.
 */
const SearchList = Schema.Struct({
  base: Schema.Array(DomainLabel).check(Schema.isBetweenLength(1, 2)),
  under: Schema.Array(DomainLabel).check(Schema.isMaxLength(2))
})
const domainsOf = ({ base, under }: typeof SearchList.Type) => [
  base.join("."),
  ...under.map((label) => `${label}.${base.join(".")}`)
]

describe("withoutSearchDomains", () => {
  it.prop("writes any of the search list's domains at a name's end, the longest, as <search domain>", [
    Name,
    SearchList,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))
  ], ([labels, list, which]) => {
    const domains = domainsOf(list)
    const name = labels.join(".")
    const appended = domains[Math.min(which, domains.length - 1)] ?? ""
    assert.strictEqual(withoutSearchDomains(`${name}.${appended}`, domains), `${name}.<search domain>`)
    assert.strictEqual(withoutSearchDomains(name, domains), name)
  })

  it("matches whole labels, in any case, and a domain written with its final dot", () => {
    assert.strictEqual(withoutSearchDomains("host.notexample.test", ["example.test"]), "host.notexample.test")
    assert.strictEqual(withoutSearchDomains("HOST.Example.Test", ["example.test."]), "HOST.<search domain>")
  })
})

describe("searchDomainsIn", () => {
  it("reads search and domain lines, and nothing else", () => {
    const configuration = [
      "# Generated by the host",
      "nameserver 203.0.113.53",
      "search example.test corp.example.test",
      "domain lan.test",
      "options ndots:1",
      ""
    ].join("\n")
    assert.deepStrictEqual(searchDomainsIn(configuration), ["example.test", "corp.example.test", "lan.test"])
  })
})

/** How a resolver configuration's line may be indented. */
const Indent = Schema.Literals(["", " ", "  ", "\t"])

/** Lines of a resolver configuration that name no resolver. */
const Other = Schema.Literals(["# nameserver 203.0.113.9", "search example.test", "nameserver", "options ndots:1", ""])

/** A resolver's line: its indent and its address, IPv4 or IPv6 written in full. */
const Resolver = Schema.Union([Schema.Tuple([Indent, V4]), Schema.Tuple([Indent, V6])])

/** An address of `Resolver`'s, as a configuration writes it. */
const written = (address: ReadonlyArray<number>) =>
  address.length === 4 ? address.join(".") : address.map((group) => group.toString(16)).join(":")

describe("nameserversIn", () => {
  it.prop(
    "reads every nameserver line's address, in order, among any other lines",
    [Schema.Array(Schema.Union([Resolver, Other]))],
    ([lines]) => {
      const configuration = lines.map((line) =>
        typeof line === "string" ? line : `${line[0]}nameserver ${written(line[1])}`
      )
      assert.deepStrictEqual(
        nameserversIn(configuration.join("\n")),
        lines.flatMap((line) => typeof line === "string" ? [] : [written(line[1])])
      )
    }
  )

  it("reads the address of each nameserver line, and nothing else", () => {
    const configuration = [
      "# Generated by the host",
      "nameserver 203.0.113.53",
      "  nameserver 2001:db8::53",
      "search example.test",
      "nameserver",
      ""
    ].join("\n")
    assert.deepStrictEqual(nameserversIn(configuration), ["203.0.113.53", "2001:db8::53"])
  })
})

describe("counts", () => {
  it("counts each name's queries, with search domains written apart", () => {
    const queries = [{ name: "a.example" }, { name: "a.example.corp.test" }, { name: "a.example" }, { name: null }]
    assert.strictEqual(
      counts(queries, ["corp.test"]),
      JSON.stringify([["a.example", 2], ["a.example.<search domain>", 1], ["?", 1]])
    )
  })
})
