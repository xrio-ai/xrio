// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import {
  browserProcesses,
  connectedAmong,
  descendants,
  listedMemberships,
  listedProcesses,
  listeningAmong,
  lsofListing,
  openSockets,
  processesOfTypeIn,
  udpOffLoopback
} from "./MacSockets.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
const Pid = Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 99999 }))
/** A folder or file name in an executable's path, spaces and parentheses among its characters. */
const PathPart = Schema.String.check(Schema.isPattern(/^[A-Za-z][\w .()-]{0,20}[\w)]$/))
const Interface = Schema.Literals(["lo0", "en0", "en5", "awdl0", "utun3", "bridge0"])
const Group16 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))

describe("listedProcesses and descendants", () => {
  const listing = [
    "    1     0 /sbin/launchd",
    "  100     1 /Applications/Chromium.app/Contents/MacOS/Chromium",
    "  101   100 /Applications/Chromium.app/Contents/Frameworks/Chromium Framework.framework/Versions/1/Helpers/" +
    "Chromium Helper.app/Contents/MacOS/Chromium Helper",
    "  102   101 /bin/sh",
    "  103     1 /Applications/Chromium.app/Contents/Frameworks/Chromium Framework.framework/Versions/1/Helpers/" +
    "chrome_crashpad_handler",
    "  200     1 /usr/sbin/sshd"
  ].join("\n")

  it("reads each process's ID, its parent's and its executable's name, spaces in its path among them", () => {
    assert.deepStrictEqual(listedProcesses(listing)[2], { pid: 101, parent: 100, name: "Chromium Helper" })
  })

  it("finds a process and every process below it, and none beside it", () => {
    assert.deepStrictEqual(descendants(listedProcesses(listing), 100).map(({ pid }) => pid), [100, 101, 102])
    assert.deepStrictEqual(descendants(listedProcesses(listing), 999), [])
  })

  it("adds the browser's helpers that PID 1 holds, as Crashpad's handler, and no other process of PID 1's", () => {
    const executables = new Set(["Chromium", "Chromium Helper", "chrome_crashpad_handler"])
    assert.deepStrictEqual(
      browserProcesses(listedProcesses(listing), 100, executables).map(({ pid }) => pid),
      [100, 101, 102, 103]
    )
  })

  it.prop(
    "reads back any process's IDs and the name of its executable, however its path is written",
    [
      Pid,
      Pid,
      Schema.Array(PathPart).check(Schema.isBetweenLength(1, 6)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))
    ],
    ([pid, parent, parts, padding]) => {
      const path = `/${parts.join("/")}`
      const line = `${" ".repeat(padding)}${pid} ${" ".repeat(padding)}${parent} ${path}`
      assert.deepStrictEqual(listedProcesses(`${line}\n`), [{ pid, parent, name: parts.at(-1) ?? "" }])
    }
  )
})

describe("processesOfTypeIn", () => {
  // As ps -axo pid=,ppid=,command= lists a browser, two of its helpers and a
  // helper of another browser, each command line with its switches.
  const helper = "/Applications/Chromium.app/Contents/Frameworks/Chromium Framework.framework/Versions/1/Helpers/" +
    "Chromium Helper.app/Contents/MacOS/Chromium Helper"
  const listing = [
    "  100     1 /Applications/Chromium.app/Contents/MacOS/Chromium --headless --user-data-dir=/tmp/a b",
    `  101   100 ${helper} --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-US`,
    `  102   100 ${helper} --type=gpu-process --lang=en-US`,
    `  300     1 ${helper} --type=utility --utility-sub-type=network.mojom.NetworkService`
  ].join("\n")

  it("finds the processes of a type among a browser's, by their switches, spaces in the path among them", () => {
    assert.deepStrictEqual(processesOfTypeIn(listing, 100, "utility network.mojom.NetworkService"), [101])
    assert.deepStrictEqual(processesOfTypeIn(listing, 100, "gpu-process"), [102])
    assert.deepStrictEqual(processesOfTypeIn(listing, 100, "browser"), [100])
    assert.deepStrictEqual(processesOfTypeIn(listing, 999, "browser"), [])
  })
})

describe("openSockets, listeningAmong and connectedAmong", () => {
  // As lsof -n -P -a -p <pid> -i -T s -F pctPnT printed a node process's
  // listening TCP socket, unconnected UDP socket and connected UDP socket.
  const listed = [
    "p88570",
    "cnode",
    "f12",
    "tIPv4",
    "PTCP",
    "n127.0.0.1:52412",
    "TST=LISTEN",
    "TQR=0",
    "TQS=0",
    "f13",
    "tIPv4",
    "PUDP",
    "n127.0.0.1:60434",
    "f14",
    "tIPv4",
    "PUDP",
    "n127.0.0.1:57485->127.0.0.1:9",
    "p88571",
    "cChromium Helper",
    "f20",
    "tIPv6",
    "PUDP",
    "n*:5353",
    "f21",
    "tIPv6",
    "PTCP",
    "n[2001:db8::7]:50000->[2001:db8::9]:443",
    "TST=ESTABLISHED"
  ].join("\n")

  it("reads each socket's process, protocol, ends and state", () => {
    assert.deepStrictEqual(openSockets(listed), [
      { pid: 88570, process: "node", protocol: "tcp", local: { address: "127.0.0.1", port: 52412 }, state: "LISTEN" },
      { pid: 88570, process: "node", protocol: "udp", local: { address: "127.0.0.1", port: 60434 } },
      {
        pid: 88570,
        process: "node",
        protocol: "udp",
        local: { address: "127.0.0.1", port: 57485 },
        remote: { address: "127.0.0.1", port: 9 }
      },
      { pid: 88571, process: "Chromium Helper", protocol: "udp", local: { address: "::", port: 5353 } },
      {
        pid: 88571,
        process: "Chromium Helper",
        protocol: "tcp",
        local: { address: "2001:db8::7", port: 50000 },
        remote: { address: "2001:db8::9", port: 443 },
        state: "ESTABLISHED"
      }
    ])
  })

  it("keeps the sockets any host may send to: listening TCP and unconnected UDP", () => {
    assert.deepStrictEqual(listeningAmong(openSockets(listed)), [
      { process: "node 88570", protocol: "tcp", local: { address: "127.0.0.1", port: 52412 } },
      { process: "node 88570", protocol: "udp", local: { address: "127.0.0.1", port: 60434 } },
      { process: "Chromium Helper 88571", protocol: "udp", local: { address: "::", port: 5353 } }
    ])
  })

  it("leaves out a UDP socket with no address and no port, which nothing can send to, and keeps a bound one", () => {
    // As lsof printed a helper's IPv6 UDP socket that had neither bound nor
    // connected, as one whose connect failed is left until it closes, beside
    // one bound to a port on every address.
    const unbound = [
      "p39023",
      "cChromium Helper",
      "f31",
      "tIPv6",
      "PUDP",
      "n*:*",
      "f32",
      "tIPv6",
      "PUDP",
      "n*:5353"
    ].join("\n")
    assert.deepStrictEqual(listeningAmong(openSockets(unbound)), [
      { process: "Chromium Helper 39023", protocol: "udp", local: { address: "::", port: 5353 } }
    ])
  })

  it("keeps the sockets connected to a host off the loopback, a UDP socket that sent nothing among them", () => {
    // As lsof printed a node process's UDP socket on the loopback, connected
    // to an address off it, which had sent no datagram.
    const quiet = ["p77120", "cnode", "f11", "tIPv4", "PUDP", "n127.0.0.1:52666->203.0.113.9:9"].join("\n")
    assert.deepStrictEqual(connectedAmong(openSockets(`${listed}\n${quiet}`)), [
      {
        pid: 88571,
        process: "Chromium Helper",
        protocol: "tcp",
        local: { address: "2001:db8::7", port: 50000 },
        remote: { address: "2001:db8::9", port: 443 },
        state: "ESTABLISHED"
      },
      {
        pid: 77120,
        process: "node",
        protocol: "udp",
        local: { address: "127.0.0.1", port: 52666 },
        remote: { address: "203.0.113.9", port: 9 }
      }
    ])
  })

  it.prop(
    "reads back any IPv4 socket written as lsof writes it",
    [Pid, Schema.Tuple([Byte, Byte, Byte, Byte]), Port, Schema.Literals(["TCP", "UDP"]), Schema.Boolean],
    ([pid, address, port, protocol, connected]) => {
      const local = address.join(".")
      const text = [
        `p${pid}`,
        "cChromium",
        "f3",
        "tIPv4",
        `P${protocol}`,
        `n${local}:${port}${connected ? "->203.0.113.9:443" : ""}`,
        ...(protocol === "TCP" ? [`TST=${connected ? "ESTABLISHED" : "LISTEN"}`] : [])
      ].join("\n")
      assert.deepStrictEqual(openSockets(text), [{
        pid,
        process: "Chromium",
        protocol: protocol === "TCP" ? "tcp" : "udp",
        local: { address: local, port },
        ...(connected ? { remote: { address: "203.0.113.9", port: 443 } } : {}),
        ...(protocol === "TCP" ? { state: connected ? "ESTABLISHED" : "LISTEN" } : {})
      }])
    }
  )
})

/** A group's line in a section of `netstat -g -n`. */
const row = ({ device, group }: { device: string; group: string }) => `${group.padEnd(20)}\t<none>          \t${device}`

describe("listedMemberships", () => {
  it.prop(
    "reads back any IPv4 and IPv6 groups on any interfaces, and none from the link-layer section",
    [
      Schema.Array(Schema.Tuple([Schema.Tuple([Byte, Byte, Byte]), Interface])).check(Schema.isBetweenLength(0, 5)),
      Schema.Array(Schema.Tuple([Group16, Group16, Interface])).check(Schema.isBetweenLength(0, 5))
    ],
    ([v4, v6]) => {
      const v4Groups = v4.map(([[a, b, c], device]) => ({ device, group: `239.${a}.${b}.${c}` }))
      const v6Groups = v6.map(([a, b, device]) => ({
        device,
        group: `ff02::${a.toString(16)}:${b.toString(16)}%${device}`
      }))
      const listing = [
        "Link-layer Multicast Group Memberships",
        "Group               \tLink-layer Address\tNetif",
        ...v4Groups.map((group) => `1:0:5e:0:0:fb       \t<none>          \t${group.device}`),
        "",
        "IPv4 Multicast Group Memberships",
        "Group               \tLink-layer Address\tNetif",
        ...v4Groups.map(row),
        "",
        "IPv6 Multicast Group Memberships",
        "Group               \tLink-layer Address\tNetif",
        ...v6Groups.map(row)
      ].join("\n")
      assert.deepStrictEqual(listedMemberships(listing), [...v4Groups, ...v6Groups])
    }
  )

  it("reads the IPv4 and IPv6 groups netstat -g -n lists by interface, and not its link-layer section", () => {
    const listing = [
      "Link-layer Multicast Group Memberships",
      "Group               \tLink-layer Address\tNetif",
      "1:0:5e:0:0:fb       \t<none>          \ten0",
      "",
      "IPv4 Multicast Group Memberships",
      "Group               \tLink-layer Address\tNetif",
      "224.0.0.251         \t<none>          \tlo0",
      "224.0.0.251         \t1:0:5e:0:0:fb   \ten0",
      "",
      "IPv6 Multicast Group Memberships",
      "Group               \tLink-layer Address\tNetif",
      "ff02::fb%en0        \t33:33:0:0:0:fb  \ten0"
    ].join("\n")
    assert.deepStrictEqual(listedMemberships(listing), [
      { device: "lo0", group: "224.0.0.251" },
      { device: "en0", group: "224.0.0.251" },
      { device: "en0", group: "ff02::fb%en0" }
    ])
  })
})

describe("udpOffLoopback", () => {
  it("keeps the UDP sockets off the loopback, connected or not, an unconnected one with a remote end of zeros", () => {
    // f19 has neither bound nor connected, as Chromium's IPv6 reachability
    // probe leaves its socket while the connect fails: it is not kept.
    const listed = [
      "p88571",
      "cChromium Helper",
      "f19",
      "tIPv6",
      "PUDP",
      "n*:*",
      "f20",
      "tIPv6",
      "PUDP",
      "n*:5353",
      "f21",
      "tIPv4",
      "PUDP",
      "n192.168.1.20:50111->203.0.113.9:3478",
      "f22",
      "tIPv4",
      "PUDP",
      "n127.0.0.1:60434",
      "f23",
      "tIPv4",
      "PTCP",
      "n*:8080",
      "TST=LISTEN"
    ].join("\n")
    assert.deepStrictEqual(udpOffLoopback(openSockets(listed)), [
      {
        process: "Chromium Helper 88571",
        local: { address: "::", port: 5353 },
        remote: { address: "::", port: 0 }
      },
      {
        process: "Chromium Helper 88571",
        local: { address: "192.168.1.20", port: 50111 },
        remote: { address: "203.0.113.9", port: 3478 }
      }
    ])
  })
})

describe("lsofListing", () => {
  it.effect("reads an exit of 1 with nothing on the error output as no socket", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* lsofListing({ stdout: "", stderr: "", exitCode: 1 }), "")
    }))

  it.effect("reads an exit of 0 with a warning that leaves the listing whole as the listing", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* lsofListing({ stdout: "p1\n", stderr: "lsof: WARNING: -S time (1) changed to 2\n", exitCode: 0 }),
        "p1\n"
      )
    }))

  it.effect("fails an exit of 1 with something on the error output", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(
        lsofListing({ stdout: "", stderr: "lsof: can't read kernel memory\n", exitCode: 1 })
      )
      assert.include(failure.message, "lsof could not list the sockets: lsof: can't read kernel memory")
    }))

  it.effect("fails a listing lsof says may be incomplete, with an exit of 0 and a socket listed", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(lsofListing({
        stdout: "p1\nf20\ntUDP\nn127.0.0.1:5353\n",
        stderr: "lsof: WARNING: can't stat() smbfs file system /Volumes/share\n" +
          "      Output information may be incomplete.\n",
        exitCode: 0
      }))
      assert.include(failure.message, "Output information may be incomplete")
    }))
})
