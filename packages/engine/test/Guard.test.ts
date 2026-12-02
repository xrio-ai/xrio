// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Option, Schema } from "effect"
import * as Guard from "../src/Guard.ts"

const isAllowed = (check: Effect.Effect<void, Guard.ForbiddenDestination>) =>
  Effect.map(Effect.exit(check), Exit.isSuccess)

const Octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

const hex = (high: number, low: number) => ((high << 8) | low).toString(16)

describe("Guard.checkAddress", () => {
  it.effect("refuses every reserved IPv4 range", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const address of [
          "0.0.0.0",
          "10.0.0.1",
          "100.64.0.1",
          "100.100.100.200",
          "127.0.0.1",
          "127.255.255.254",
          "169.254.169.254",
          "172.16.0.1",
          "172.31.255.255",
          "192.0.0.1",
          "192.0.2.1",
          "192.168.1.1",
          "198.18.0.1",
          "198.51.100.1",
          "203.0.113.1",
          "224.0.0.1",
          "240.0.0.1",
          "255.255.255.255"
        ]
      ) {
        assert.isFalse(yield* isAllowed(guard.checkAddress(address)), address)
      }
    }))

  it.effect("lets through public IPv4 addresses, including those just outside the reserved ranges", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const address of [
          "1.1.1.1",
          "8.8.8.8",
          "9.255.255.255",
          "11.0.0.0",
          "100.63.255.255",
          "100.128.0.0",
          "126.255.255.255",
          "128.0.0.0",
          "169.253.255.255",
          "169.255.0.0",
          "172.15.255.255",
          "172.32.0.0",
          "192.167.255.255",
          "192.169.0.0",
          "198.17.255.255",
          "198.20.0.0",
          "223.255.255.255"
        ]
      ) {
        assert.isTrue(yield* isAllowed(guard.checkAddress(address)), address)
      }
    }))

  it.effect("refuses the reserved IPv6 ranges and lets public IPv6 through", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const address of [
          "::",
          "::1",
          "[::1]",
          "::127.0.0.1",
          "fe80::1",
          "fe80::1%eth0",
          "fc00::1",
          "fd00:ec2::254",
          "fec0::1",
          "ff02::1",
          "2001:db8::1",
          "100::1",
          "64:ff9b:1::1"
        ]
      ) {
        assert.isFalse(yield* isAllowed(guard.checkAddress(address)), address)
      }
      for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888", "64:ff9b::808:808"]) {
        assert.isTrue(yield* isAllowed(guard.checkAddress(address)), address)
      }
    }))

  it.effect("says why it refused", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      const error = yield* Effect.flip(guard.checkAddress("169.254.169.254"))
      assert.strictEqual(error.destination, "169.254.169.254")
      assert.include(error.reason, "link-local")
    }))

  it.effect("refuses what is not an IP address", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      assert.isFalse(yield* isAllowed(guard.checkAddress("example.com")))
    }))

  it.effect.prop(
    "refuses every address in 10.0.0.0/8",
    [Octet, Octet, Octet],
    ([b, c, d]) =>
      Effect.gen(function*() {
        const guard = yield* Guard.make({ allow: [] })
        assert.isFalse(yield* isAllowed(guard.checkAddress(`10.${b}.${c}.${d}`)))
      })
  )

  it.effect.prop(
    "judges an IPv4 address the same in its IPv6 disguises",
    [Octet, Octet, Octet, Octet],
    ([a, b, c, d]) =>
      Effect.gen(function*() {
        const guard = yield* Guard.make({ allow: [] })
        const plain = yield* isAllowed(guard.checkAddress(`${a}.${b}.${c}.${d}`))
        for (
          const disguise of [
            `::ffff:${a}.${b}.${c}.${d}`,
            `::ffff:${hex(a, b)}:${hex(c, d)}`,
            `64:ff9b::${a}.${b}.${c}.${d}`,
            `64:ff9b::${hex(a, b)}:${hex(c, d)}`
          ]
        ) {
          assert.strictEqual(yield* isAllowed(guard.checkAddress(disguise)), plain, disguise)
        }
      })
  )
})

describe("Guard.checkHost", () => {
  it.effect("refuses names that only a private network resolves", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const host of [
          "localhost",
          "LOCALHOST.",
          "app.localhost",
          "printer.local",
          "metadata.google.internal",
          "nas.home.arpa",
          // Multicast DNS answers these too (RFC 6762, section 4).
          "1.0.254.169.in-addr.arpa",
          "peer.254.169.in-addr.arpa",
          "x.8.e.f.ip6.arpa",
          "x.9.e.f.ip6.arpa",
          "x.a.e.f.ip6.arpa",
          "x.b.e.f.ip6.arpa",
          "router",
          "127.0.0.1",
          "[::1]",
          "169.254.169.254"
        ]
      ) {
        assert.isFalse(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))

  it.effect("lets through public names and addresses", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const host of ["example.com", "Example.COM.", "www.bbc.co.uk", "localhost.example.com", "8.8.8.8", "xrio.test"]
      ) {
        assert.isTrue(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))

  it.effect("gives the host as it read it", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      assert.strictEqual(yield* guard.checkHost("Peer.Example."), "peer.example")
      assert.strictEqual(yield* guard.checkHost("bücher.example"), "xn--bcher-kva.example")
      assert.strictEqual(yield* guard.checkHost("93.184.215.14"), "93.184.215.14")
      assert.strictEqual(yield* guard.checkHost("0x5d.184.215.14"), "93.184.215.14")
    }))
})

describe("Guard.checkHost reading hosts as a browser does", () => {
  it.effect("judges other spellings of an address as that address", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const host of [
          "127.1",
          "0177.0.0.1",
          "0x7f.0.0.1",
          "127.0.0.1.",
          "2130706433",
          "0x7f000001",
          "10.1",
          "0300.0250.1.1",
          "[::ffff:127.0.0.1]",
          "[::ffff:7f00:1]"
        ]
      ) {
        assert.isFalse(yield* isAllowed(guard.checkHost(host)), host)
      }
      // 8.8.8.8, spelled otherwise.
      for (const host of ["8.8.2056", "134744072", "0x8.0x8.0x8.0x8"]) {
        assert.isTrue(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))

  it.effect.prop(
    "judges an IPv4 address the same in every spelling a URL accepts",
    [Octet, Octet, Octet, Octet],
    ([a, b, c, d]) =>
      Effect.gen(function*() {
        const guard = yield* Guard.make({ allow: [] })
        const plain = yield* isAllowed(guard.checkHost(`${a}.${b}.${c}.${d}`))
        const number = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
        for (
          const spelling of [
            `${number}`,
            `0x${number.toString(16)}`,
            `${a}.${(b << 16) | (c << 8) | d}`,
            `${a}.${b}.${(c << 8) | d}`,
            [a, b, c, d].map((octet) => `0${octet.toString(8)}`).join("."),
            [a, b, c, d].map((octet) => `0x${octet.toString(16)}`).join("."),
            `${a}.${b}.${c}.${d}.`
          ]
        ) {
          assert.strictEqual(yield* isAllowed(guard.checkHost(spelling)), plain, spelling)
        }
      })
  )

  it.effect("refuses what is not a single valid host", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (
        const host of [
          "",
          "localhost..",
          "a..b.example",
          ".example.com",
          "exa mple.com",
          "1.2.3.999",
          "127.0.0.1@example.com",
          "example.com:443",
          "example.com/path",
          "example.com\\path",
          "example.com#part"
        ]
      ) {
        assert.isFalse(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))
})

describe("Guard.checkResolved", () => {
  it.effect("opens whatever a name on the allow-list resolves to", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["Intranet.Example"] })
      for (const host of ["intranet.example", "INTRANET.example."]) {
        assert.isTrue(yield* isAllowed(guard.checkResolved(host, ["10.0.0.5", "127.0.0.1"])), host)
      }
    }))

  it.effect("refuses any other host when one of its addresses is forbidden, and says which", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      assert.isTrue(yield* isAllowed(guard.checkResolved("example.com", ["93.184.216.34", "2606:2800:220:1::"])))
      const error = yield* Effect.flip(guard.checkResolved("rebound.example", ["93.184.216.34", "127.0.0.1"]))
      assert.strictEqual(error.destination, "rebound.example")
      assert.include(error.reason, "127.0.0.1")
      assert.include(error.reason, "loopback")
    }))
})

describe("Guard allow-list", () => {
  it.effect("opens exactly the hosts, addresses and ranges it lists", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["10.1.0.0/16", "127.0.0.1", "router", "Printer.Local", "fd12::/16"] })
      for (const address of ["10.1.2.3", "127.0.0.1", "::ffff:10.1.0.9", "fd12::1"]) {
        assert.isTrue(yield* isAllowed(guard.checkAddress(address)), address)
      }
      for (const address of ["10.2.0.1", "127.0.0.2", "fd13::1"]) {
        assert.isFalse(yield* isAllowed(guard.checkAddress(address)), address)
      }
      for (const host of ["router", "printer.local", "10.1.200.1"]) {
        assert.isTrue(yield* isAllowed(guard.checkHost(host)), host)
      }
      // Matched exactly: neighbors of an allowed name stay refused.
      for (const host of ["other-router", "scanner.local", "localhost"]) {
        assert.isFalse(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))

  it.effect("reads entries as the same text in a request would be read", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["bücher.example", "[fd12::1]", "[fd34::]/16"] })
      for (const host of ["bücher.example", "xn--bcher-kva.example", "[fd12::1]", "fd34::9"]) {
        assert.isTrue(yield* isAllowed(guard.checkHost(host)), host)
      }
    }))

  it.effect("rejects an entry that is not a host, an address or a range", () =>
    Effect.gen(function*() {
      for (const entry of ["10.0.0.0/33", "300.1.1.1", "127.1", "a..b", "example.com:80", "not a host", ""]) {
        const error = yield* Effect.flip(Guard.make({ allow: [entry] }))
        assert.strictEqual(error._tag, "InvalidAllowEntry", entry)
      }
    }))
})

describe("Guard.opens", () => {
  it.effect("opens a name on the list, an address in one of its ranges, and nothing else", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["receiver.example", "10.1.0.0/16", "[fd12::1]"] })
      for (const host of ["receiver.example", "Receiver.Example.", "10.1.2.3", "0x0a.1.0.9", "[fd12::1]", "fd12::1"]) {
        assert.isTrue(guard.opens(host), host)
      }
      // An address outside the range, a neighbor of the name, a public host
      // the list does not name though the Guard lets it through, and no host.
      for (const host of ["10.2.0.1", "other.receiver.example", "example.com", "93.184.215.14", "fd12::2", "a b"]) {
        assert.isFalse(guard.opens(host), host)
      }
      assert.isTrue(yield* isAllowed(guard.checkHost("example.com")))
    }))

  it.effect("opens nothing with an empty list", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      for (const host of ["127.0.0.1", "localhost", "example.com", "93.184.215.14", "[::1]"]) {
        assert.isFalse(guard.opens(host), host)
      }
    }))
})

describe("Guard.resolveChecked", () => {
  it.effect("takes an address's brackets off without resolving it, checks every address a name resolves to, and gives none for a name with none", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["::1"] })
      const answers: Readonly<Record<string, ReadonlyArray<string>>> = {
        "example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
        "mixed.example": ["93.184.215.14", "127.0.0.1"]
      }
      const asked: Array<string> = []
      const resolve = (host: string) =>
        Effect.sync(() => {
          asked.push(host)
          return answers[host] ?? []
        })
      const resolved = (host: string) => Guard.resolveChecked(guard, resolve, host)
      assert.deepStrictEqual(yield* resolved("[::1]"), Option.some(["::1"]))
      assert.deepStrictEqual(yield* resolved("example.com"), Option.some(answers["example.com"]))
      assert.deepStrictEqual(yield* resolved("nowhere.example"), Option.none())
      // One address refused refuses the name.
      assert.isFalse(yield* isAllowed(Effect.asVoid(resolved("mixed.example"))))
      assert.deepStrictEqual(asked, ["example.com", "nowhere.example", "mixed.example"])
    }))
})
