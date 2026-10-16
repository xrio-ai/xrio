// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"

/**
 * The packets each network device has sent, from `/proc/net/dev`: two header
 * lines, then a line for each device, its name and a colon, then its
 * counters, the eight received ones first. The tenth counter is the packets
 * sent.
 */
export const packetsSent = (text: string): ReadonlyMap<string, number> =>
  new Map(
    text.split("\n").slice(2).flatMap((line) => {
      const colon = line.indexOf(":")
      const sent = line.slice(colon + 1).trim().split(/\s+/)[9]
      return colon === -1 || sent === undefined ? [] : [[line.slice(0, colon).trim(), Number(sent)] as const]
    })
  )

/**
 * The router solicitations a device has sent, from its
 * `/proc/net/dev_snmp6/<device>`: a counter's name and value on each line.
 */
export const routerSolicitations = (text: string): number =>
  Number(/^Icmp6OutRouterSolicits\s+(\d+)$/m.exec(text)?.[1] ?? 0)

/** The router solicitations each device but `lo` has sent, by device; none for a device without IPv6. */
const solicitationsByDevice = Effect.fn("Packets.solicitationsByDevice")(function*(devices: ReadonlyArray<string>) {
  const fileSystem = yield* FileSystem.FileSystem
  const solicitations = new Map<string, number>()
  for (const device of devices) {
    const snmp6 = `/proc/net/dev_snmp6/${device}`
    solicitations.set(
      device,
      (yield* fileSystem.exists(snmp6)) ? routerSolicitations(yield* fileSystem.readFileString(snmp6)) : 0
    )
  }
  return solicitations
})

/**
 * The packets this process's network namespace has sent off the loopback,
 * by device: all those of every device but `lo`, less the router
 * solicitations the kernel sends by itself for IPv6, which no process asks
 * for. A packet to an address of the namespace's own goes through `lo`,
 * whichever device holds the address, so these are the packets that left.
 * The kernel counts them whichever process sent them, and from before a
 * browser starts until after it exits. The two counters are read from
 * different files, so the solicitations are read before and after the
 * packets, and all again should one be sent in between: it would otherwise
 * be counted as a packet of a process's, or hide one.
 */
export const sentOffLoopback = Effect.fn("Packets.sentOffLoopback")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  for (;;) {
    const devices = [...packetsSent(yield* fileSystem.readFileString("/proc/net/dev")).keys()].filter((device) =>
      device !== "lo"
    )
    const before = yield* solicitationsByDevice(devices)
    const packets = packetsSent(yield* fileSystem.readFileString("/proc/net/dev"))
    const after = yield* solicitationsByDevice(devices)
    if (devices.some((device) => before.get(device) !== after.get(device))) continue
    return new Map(devices.map((device) => [device, (packets.get(device) ?? 0) - (after.get(device) ?? 0)] as const))
  }
})

/** The devices that sent packets between two readings of `sentOffLoopback`, with how many each sent. */
export const sentBetween = (before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>) =>
  [...after].flatMap(([device, packets]) => {
    const sent = packets - (before.get(device) ?? 0)
    return sent === 0 ? [] : [`${device}: ${sent}`]
  })
