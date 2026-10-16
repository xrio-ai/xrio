// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { packetsSent, routerSolicitations, sentBetween, sentOffLoopback } from "./Packets.ts"

const Counter = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const Device = Schema.Literals(["lo", "eth0", "leak0", "exit0", "far0", "br-0123456789ab"])

/** `/proc/net/dev` for devices, each with its packets sent; its other counters are made up. */
const devText = (devices: ReadonlyArray<readonly [string, number]>) =>
  [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    ...devices.map(([device, sent]) => `${device.padStart(6)}: 1234 5 0 0 0 0 0 0 ${sent * 70} ${sent} 0 0 0 0 0 0`),
    ""
  ].join("\n")

describe("packetsSent", () => {
  it.prop("reads any devices' packets sent", [Schema.Array(Schema.Tuple([Device, Counter]))], ([devices]) => {
    assert.deepStrictEqual(packetsSent(devText(devices)), new Map(devices))
  })

  it("reads the kernel's table, a counter run into the device's name included", () => {
    const text = [
      "Inter-|   Receive                                                |  Transmit",
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
      "    lo:   45324     532    0    0    0     0          0         0    45324     532    0    0    0     0       0          0",
      " leak0:       0       0    0    0    0     0          0         0     1400      12    0    0    0     0       0          0",
      "eth0:123456789 99 0 0 0 0 0 0 70 1 0 0 0 0 0 0",
      ""
    ].join("\n")
    assert.deepStrictEqual(packetsSent(text), new Map([["lo", 532], ["leak0", 12], ["eth0", 1]]))
  })
})

/** Counters `/proc/net/dev_snmp6/<device>` lists beside router solicitations. */
const OtherCounter = Schema.Literals([
  "Ip6InReceives",
  "Ip6OutRequests",
  "Icmp6OutMsgs",
  "Icmp6OutRouterAdvertisements",
  "Icmp6OutNeighborSolicits",
  "Icmp6InRouterSolicits"
])

describe("routerSolicitations", () => {
  it.prop("reads the counter among any others, in any order", [
    Counter,
    Schema.Array(Schema.Tuple([OtherCounter, Counter])),
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))
  ], ([solicitations, others, at]) => {
    const lines = others.map(([name, value]) => `${name.padEnd(32)}\t${value}`)
    lines.splice(Math.min(at, lines.length), 0, `${"Icmp6OutRouterSolicits".padEnd(32)}\t${solicitations}`)
    assert.strictEqual(routerSolicitations([`${"ifIndex".padEnd(32)}\t2`, ...lines, ""].join("\n")), solicitations)
  })

  it("reads the counter among a device's others, and none where it is missing", () => {
    const text = [
      "ifIndex                         \t2",
      "Ip6InReceives                   \t0",
      "Icmp6OutMsgs                    \t3",
      "Icmp6OutRouterSolicits          \t3",
      "Icmp6OutRouterAdvertisements    \t0",
      ""
    ].join("\n")
    assert.strictEqual(routerSolicitations(text), 3)
    assert.strictEqual(routerSolicitations("ifIndex\t2\n"), 0)
  })
})

describe("sentBetween", () => {
  it("names each device that sent between two readings, with how many it sent", () => {
    const before = new Map([["leak0", 1], ["exit0", 2]])
    assert.deepStrictEqual(sentBetween(before, new Map([["leak0", 18], ["exit0", 2], ["far0", 1]])), [
      "leak0: 17",
      "far0: 1"
    ])
    assert.deepStrictEqual(sentBetween(before, before), [])
  })
})

/**
 * `/proc/net/dev` and `leak0`'s `dev_snmp6` as the kernel serves them:
 * `leak0` has sent 7 packets for processes and 3 router solicitations, and
 * sends a fourth solicitation after read `at` of a reading's four (devices,
 * solicitations, packets, solicitations), or after none.
 */
const kernel = (at: number | undefined) => {
  let reads = 0
  let solicitations = 3
  const read = (text: () => string) =>
    Effect.sync(() => {
      const served = text()
      reads += 1
      if (reads === at) solicitations += 1
      return served
    })
  return FileSystem.layerNoop({
    exists: (path) => Effect.succeed(path === "/proc/net/dev_snmp6/leak0"),
    readFileString: (path) =>
      path === "/proc/net/dev"
        ? read(() => devText([["lo", 532], ["leak0", 7 + solicitations]]))
        : read(() => `Icmp6OutMsgs\t${solicitations}\nIcmp6OutRouterSolicits\t${solicitations}\n`)
  })
}

describe("sentOffLoopback", () => {
  it.effect.prop(
    "counts the packets processes sent, whenever a router solicitation lands",
    [Schema.Literals([0, 1, 2, 3, 4])],
    ([at]) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* sentOffLoopback(), new Map([["leak0", 7]]))
      }).pipe(Effect.provide(kernel(at === 0 ? undefined : at)))
  )
})
