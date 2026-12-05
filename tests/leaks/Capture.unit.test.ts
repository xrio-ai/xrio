// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Schema } from "effect"
import { shownAddress } from "./Addresses.ts"
import {
  askedCounts,
  type CapturedPacket,
  capturedPacket,
  catchUp,
  type Counts,
  describedSent,
  droppedIn,
  listenerKey,
  reachesListener,
  reportedCounts,
  sentFor
} from "./Capture.ts"
import { CommandError } from "./Command.ts"
import { isNamed } from "./MacBrowser.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const Pid = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99999 }))
/** A process name as a capture can give one: a letter, then letters, digits, spaces and `_().:-`; no comma, which ends a mark. */
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][\w ().:-]{0,30}$/))
const Address = Schema.Tuple([Byte, Byte, Byte, Byte])
const Direction = Schema.Literals(["in", "out"])
const Protocol = Schema.Literals(["tcp", "udp"])

/** What tcpdump prints after the ends for a packet of `protocol`. */
const decoded = { tcp: "Flags [S], seq 1, win 65535, length 0", udp: "UDP, length 20" } as const

const browser = new Set(["Chromium", "Chromium Helper", "Chromium Helper (Renderer)", "chrome_crashpad_handler"])

describe("capturedPacket", () => {
  it.prop(
    "reads the process, the effective process, the direction, both ends and the protocol of any packet with ports",
    [Name, Pid, Schema.Option(Schema.Tuple([Name, Pid])), Direction, Address, Port, Address, Port, Protocol],
    ([name, pid, effective, direction, source, sourcePort, destination, destinationPort, protocol]) => {
      const marks = [
        `proc ${name}:${pid}`,
        ...(effective._tag === "Some" ? [`eproc ${effective.value[0]}:${effective.value[1]}`] : []),
        direction
      ].join(", ")
      const line = `13:08:25.587567 (${marks}) IP ${source.join(".")}.${sourcePort} > ${
        destination.join(".")
      }.${destinationPort}: ${decoded[protocol]}`
      assert.deepStrictEqual(capturedPacket(line), {
        process: { name, pid },
        ...(effective._tag === "Some" ? { effective: { name: effective.value[0], pid: effective.value[1] } } : {}),
        direction,
        source: { address: source.join("."), port: sourcePort },
        destination: { address: destination.join("."), port: destinationPort },
        protocol
      })
    }
  )

  it("reads a packet with no mark, an effective process with no name, IPv6 ends and a packet without ports", () => {
    assert.deepStrictEqual(
      capturedPacket("13:08:25.443885 (out) IP 192.0.2.10.51727 > 192.0.2.53.53: 62773+ A? example.com. (37)"),
      {
        direction: "out",
        source: { address: "192.0.2.10", port: 51727 },
        destination: { address: "192.0.2.53", port: 53 },
        protocol: "udp"
      }
    )
    assert.deepStrictEqual(
      capturedPacket(
        "13:11:08.106324 (proc mDNSResponder:533, eproc :533, in) IP6 2001:db8::1.5353 > ff02::fb.5353: 0 [1q] [|domain]"
      ),
      {
        process: { name: "mDNSResponder", pid: 533 },
        effective: { name: "", pid: 533 },
        direction: "in",
        source: { address: "2001:db8::1", port: 5353 },
        destination: { address: "ff02::fb", port: 5353 },
        protocol: "udp"
      }
    )
    assert.deepStrictEqual(
      capturedPacket("13:11:08.572178 () IP6 fe80::1 > ff02::1:ff00:1: ICMP6, neighbor solicitation [|icmp6]"),
      { source: { address: "fe80::1" }, destination: { address: "ff02::1:ff00:1" }, protocol: "ICMP6" }
    )
  })

  it("reads no packet from tcpdump's other lines", () => {
    assert.isUndefined(capturedPacket("reading from PCAP-NG file capture.pcapng"))
    assert.isUndefined(capturedPacket(""))
  })
})

/** A datagram leaving the machine for a STUN server, with `marks`. */
const packet = (marks: Partial<CapturedPacket>): CapturedPacket => ({
  direction: "out",
  destination: { address: "203.0.113.9", port: 3478 },
  protocol: "udp",
  ...marks
})

describe("sentFor", () => {
  it("counts a packet leaving for the browser, marked with it as its process or as the effective one", () => {
    assert.isTrue(sentFor(packet({ process: { name: "Chromium Helper", pid: 7 } }), browser))
    assert.isTrue(
      sentFor(packet({ process: { name: "trustd", pid: 3 }, effective: { name: "Chromium Helper", pid: 7 } }), browser)
    )
    // The kernel keeps 16 characters of a name.
    assert.isTrue(sentFor(packet({ process: { name: "chrome_crashpad_", pid: 8 } }), browser))
    assert.isTrue(sentFor({ protocol: "udp", process: { name: "Chromium", pid: 6 } }, browser))
  })

  it("leaves out packets coming in, other processes' and the lookups mDNSResponder makes", () => {
    assert.isFalse(sentFor(packet({ direction: "in", effective: { name: "Chromium Helper", pid: 7 } }), browser))
    assert.isFalse(sentFor(packet({ process: { name: "tailscaled", pid: 680 } }), browser))
    assert.isFalse(sentFor(packet({}), browser))
    assert.isFalse(
      sentFor(
        packet({ process: { name: "mDNSResponder", pid: 533 }, effective: { name: "Chromium", pid: 6 } }),
        browser
      )
    )
  })
})

describe("isNamed", () => {
  it("takes a name as it is, or cut to the kernel's 16 characters, and no other", () => {
    assert.isTrue(isNamed("Chromium Helper (Renderer)", browser))
    assert.isTrue(isNamed("Chromium Helper ", browser))
    assert.isFalse(isNamed("Chromium Help", browser))
    assert.isFalse(isNamed("Google Chrome", browser))
  })
})

describe("describedSent", () => {
  it("names the sender, the process it sent for, the protocol and where it went, never the machine's own network", () => {
    assert.strictEqual(
      describedSent({
        process: { name: "trustd", pid: 3 },
        effective: { name: "Chromium", pid: 6 },
        direction: "out",
        destination: { address: "192.0.2.80", port: 80 },
        protocol: "tcp"
      }),
      "trustd for Chromium: tcp to 192.0.2.80.80"
    )
    assert.strictEqual(
      describedSent({
        process: { name: "Chromium Helper", pid: 7 },
        direction: "out",
        destination: { address: "192.168.1.1", port: 53 },
        protocol: "udp"
      }),
      "Chromium Helper: udp to <local network>.53"
    )
  })

  it.prop("shows no address of a private, shared or link-local block", [Byte, Byte, Byte], ([a, b, c]) => {
    for (
      const address of [`10.${a}.${b}.${c}`, `192.168.${b}.${c}`, `169.254.${b}.${c}`, `100.${64 + (a % 64)}.${b}.${c}`]
    ) {
      assert.strictEqual(shownAddress(address), "<local network>")
    }
  })

  it("shows public addresses, and an address it cannot read, as they are", () => {
    assert.strictEqual(shownAddress("203.0.113.9"), "203.0.113.9")
    assert.strictEqual(shownAddress("fe80::1%en0"), "<local network>")
    assert.strictEqual(shownAddress("not an address"), "not an address")
  })
})

/** What tcpdump says as it ends, the kernel having dropped `dropped` packets. */
const ending = (dropped: number) => [
  "tcpdump: listening on pktap,all, link-type PKTAP (Apple DLT_PKTAP), snapshot length 230 bytes",
  "617 packets captured",
  "618 packets received by filter",
  `${dropped} packets dropped by kernel`
]

/** A packet the browser sent over `protocol` to `address` and `port`. */
const sentTo = (protocol: "tcp" | "udp", address: string, port: number): CapturedPacket => ({
  process: { name: "Chromium Helper", pid: 7 },
  direction: "out",
  destination: { address, port },
  protocol
})

describe("reachesListener", () => {
  const tcpOnLoopback = new Set([
    listenerKey({ protocol: "tcp", local: { address: "127.0.0.1", port: 49152 } })
  ])

  it("matches a packet to a listener by its protocol, address and port, not by its port alone", () => {
    assert.isTrue(reachesListener(sentTo("tcp", "127.0.0.1", 49152), tcpOnLoopback))
    assert.isFalse(reachesListener(sentTo("udp", "::1", 49152), tcpOnLoopback))
    assert.isFalse(reachesListener(sentTo("udp", "127.0.0.1", 49152), tcpOnLoopback))
    assert.isFalse(reachesListener(sentTo("tcp", "127.0.0.2", 49152), tcpOnLoopback))
    assert.isFalse(reachesListener(sentTo("tcp", "127.0.0.1", 49153), tcpOnLoopback))
    assert.isFalse(
      reachesListener({ ...sentTo("tcp", "127.0.0.1", 49152), destination: { address: "127.0.0.1" } }, tcpOnLoopback)
    )
  })

  it("takes IPv4's any-address for IPv4's addresses, and IPv6's for both families'", () => {
    const anyV4 = new Set([
      listenerKey({ protocol: "udp", local: { address: "0.0.0.0", port: 53 } })
    ])
    assert.isTrue(reachesListener(sentTo("udp", "127.0.0.1", 53), anyV4))
    assert.isFalse(reachesListener(sentTo("udp", "::1", 53), anyV4))
    const anyV6 = new Set([listenerKey({ protocol: "tcp", local: { address: "::", port: 80 } })])
    assert.isTrue(reachesListener(sentTo("tcp", "::1", 80), anyV6))
    assert.isTrue(reachesListener(sentTo("tcp", "127.0.0.1", 80), anyV6))
    assert.isFalse(reachesListener(sentTo("udp", "127.0.0.1", 80), anyV6))
  })
})

/** A count as tcpdump writes it in what it says as it ends: "packet" for one, "packets" otherwise. */
const counted = (count: number, what: string) => `${count} ${count === 1 ? "packet" : "packets"} ${what}`

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))
const Padding = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))

describe("droppedIn", () => {
  it("reads the packets the kernel dropped from what tcpdump says as it ends, and none when it says nothing of them", () => {
    assert.strictEqual(droppedIn(ending(0)), 0)
    assert.strictEqual(droppedIn(ending(12)), 12)
    assert.strictEqual(droppedIn(["1 packet dropped by kernel"]), 1)
    assert.strictEqual(droppedIn(["tcpdump: data link type PKTAP"]), 0)
  })

  it.prop(
    "sums any counts of dropped packets, however padded, among tcpdump's other lines, and gives none without one",
    [Schema.Array(Schema.Tuple([Count, Padding, Count, Count])).check(Schema.isMaxLength(5)), Count, Count],
    ([drops, captured, received]) => {
      const others = [
        "tcpdump: listening on pktap,all, link-type PKTAP (Apple DLT_PKTAP), snapshot length 230 bytes",
        counted(captured, "captured"),
        counted(received, "received by filter")
      ]
      const lines = drops.flatMap(([dropped, padding, capturedAfter, receivedAfter]) => [
        `${" ".repeat(padding)}${counted(dropped, "dropped by kernel")}${" ".repeat(padding)}`,
        counted(capturedAfter, "captured"),
        counted(receivedAfter, "received by filter")
      ])
      assert.strictEqual(droppedIn([...others, ...lines]), drops.reduce((sum, [dropped]) => sum + dropped, 0))
      assert.strictEqual(droppedIn(others), 0)
    }
  )
})

describe("reportedCounts", () => {
  it("reads the counts tcpdump reports while it runs, and nothing of the lines it writes as it ends", () => {
    // As tcpdump wrote them when asked by SIGINFO, then as it ended.
    assert.deepStrictEqual(
      reportedCounts("tcpdump: 44 packets captured, 44 packets received by filter, 0 packets dropped by kernel"),
      { captured: 44, received: 44, dropped: 0 }
    )
    assert.deepStrictEqual(
      reportedCounts("tcpdump: 1 packet captured, 3 packets received by filter, 1 packet dropped by kernel"),
      { captured: 1, received: 3, dropped: 1 }
    )
    assert.isUndefined(reportedCounts("70 packets captured"))
    assert.isUndefined(reportedCounts("71 packets received by filter"))
    assert.isUndefined(reportedCounts("tcpdump: listening on pktap,all, link-type PKTAP (Apple DLT_PKTAP)"))
  })

  it.prop(
    "reads any counts, however padded",
    [Count, Count, Count, Padding],
    ([captured, received, dropped, padding]) => {
      const line = `${" ".repeat(padding)}tcpdump: ${counted(captured, "captured")}, ${
        counted(received, "received by filter")
      }, ${counted(dropped, "dropped by kernel")}`
      assert.deepStrictEqual(reportedCounts(line), { captured, received, dropped })
    }
  )
})

/**
 * An ask that gives `answers` in turn, the last again once they run out,
 * each after its delay in milliseconds, and fails where that delay is
 * past the time it is given.
 */
const scripted = (answers: ReadonlyArray<readonly [number, Counts]>) => {
  let next = 0
  return (within: Duration.Duration) => {
    const [delay, counts] = answers[Math.min(next++, answers.length - 1)] ??
      [0, { captured: 0, received: 0, dropped: 0 }]
    return Effect.sleep(Duration.millis(delay)).pipe(
      Effect.as(counts),
      Effect.timeoutOption(within),
      Effect.flatMap((answered) =>
        answered._tag === "Some"
          ? Effect.succeed(answered.value)
          : Effect.fail(new CommandError({ message: "no counts within the time given" }))
      )
    )
  }
}
const counts = (captured: number, received: number): Counts => ({ captured, received, dropped: 0 })

describe("catchUp", () => {
  it.live("waits while tcpdump reads its backlog, and gives both counts once it has caught up", () =>
    Effect.gen(function*() {
      const caught = yield* catchUp(
        scripted([[10, counts(5, 10)], [10, counts(8, 12)], [10, counts(11, 15)]]),
        Duration.seconds(2)
      )
      assert.deepStrictEqual(caught, { taken: 10, read: 11 })
    }))

  it.live("fails where tcpdump would say it caught up only after the bound", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(
        catchUp(scripted([[10, counts(5, 10)], [400, counts(10, 12)]]), Duration.millis(300))
      )
      assert.instanceOf(failure, CommandError)
      assert.strictEqual(failure.message, "no counts within the time given")
    }))

  it.live("fails where tcpdump is still behind once the bound has passed", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(catchUp(scripted([[10, counts(5, 10)]]), Duration.millis(300)))
      assert.instanceOf(failure, CommandError)
      assert.include(failure instanceof CommandError ? failure.message : "", "read 5 of the 10 packets")
    }))
})

describe("askedCounts", () => {
  it.live("gives the report that comes after it asks, within the time given", () =>
    Effect.gen(function*() {
      const reports: Array<Counts> = [counts(1, 1)]
      const ask = Effect.sleep("10 millis").pipe(Effect.andThen(Effect.sync(() => reports.push(counts(2, 2)))))
      assert.deepStrictEqual(yield* askedCounts(ask, reports, Duration.millis(500)), counts(2, 2))
    }))

  it.live("fails where the signal's own command outlasts the time given, though a report came meanwhile", () =>
    Effect.gen(function*() {
      const reports: Array<Counts> = [counts(1, 1)]
      const ask = Effect.sync(() => reports.push(counts(2, 2))).pipe(Effect.andThen(Effect.sleep("400 millis")))
      const failure = yield* Effect.flip(askedCounts(ask, reports, Duration.millis(200)))
      assert.instanceOf(failure, CommandError)
    }))
})
