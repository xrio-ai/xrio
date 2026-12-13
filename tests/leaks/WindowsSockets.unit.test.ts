// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { connectedAmong, listeningAmong } from "./MacSockets.ts"
import { listedJoins, listedWindowsProcesses, netstatSockets } from "./WindowsSockets.ts"

const Pid = Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 99999 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const State = Schema.Literals(["ESTABLISHED", "SYN_SENT", "TIME_WAIT", "CLOSE_WAIT"])

describe("netstatSockets", () => {
  it.prop(
    "reads a TCP connection's ends, state and process",
    [Byte, Port, Byte, Port, State, Pid],
    ([local, localPort, remote, remotePort, state, pid]) => {
      const line =
        `  TCP    198.51.100.${local}:${localPort}     142.250.${remote}.4:${remotePort}    ${state}       ${pid}`
      assert.deepStrictEqual(netstatSockets(line), [{
        pid,
        process: "",
        protocol: "tcp",
        local: { address: `198.51.100.${local}`, port: localPort },
        remote: { address: `142.250.${remote}.4`, port: remotePort },
        state
      }])
    }
  )

  const listing = [
    "",
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1012",
    "  TCP    127.0.0.1:50123        127.0.0.1:443          ESTABLISHED     4321",
    "  TCP    [::]:445               [::]:0                 LISTENING       4",
    "  TCP    198.51.100.4:50200         142.250.1.4:443        ESTABLISHED     4321",
    "  UDP    0.0.0.0:5353           *:*                                    2468",
    "  UDP    [fe80::1c4f:2d3a:9b1e:42ab%7]:546  *:*                        1234",
    "  UDP    127.0.0.1:61000        *:*                                    4321"
  ].join("\r\n")

  it("reads each listening TCP socket and each UDP socket as one any host may send to, with no remote end", () => {
    const sockets = netstatSockets(listing)
    assert.deepStrictEqual(
      listeningAmong(sockets).map(({ local, protocol }) => `${protocol} ${local.address} ${local.port}`),
      ["tcp 0.0.0.0 135", "tcp :: 445", "udp 0.0.0.0 5353", "udp fe80::1c4f:2d3a:9b1e:42ab 546", "udp 127.0.0.1 61000"]
    )
    assert.deepStrictEqual(
      connectedAmong(sockets).map(({ pid, remote }) => `${pid} ${remote.address}.${remote.port}`),
      ["4321 142.250.1.4.443"]
    )
  })
})

const Word = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,10}$/))
/** A group as `netsh` writes it: an IPv4 multicast address, or an IPv6 one on the link. */
const Group = Schema.Union([
  Schema.Tuple([Schema.Int.check(Schema.isBetween({ minimum: 224, maximum: 239 })), Byte, Byte, Byte]),
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
])
const Interface = Schema.Struct({ words: Schema.NonEmptyArray(Word), groups: Schema.Array(Group) })
const groupText = (group: typeof Group.Type) =>
  typeof group === "number" ? `ff02::${group.toString(16)}` : group.join(".")

describe("listedJoins", () => {
  it.prop(
    "reads each group with the interface it is listed under",
    [Schema.NonEmptyArray(Interface)],
    ([interfaces]) => {
      const joins = interfaces.flatMap(({ groups, words }, index) => [
        "",
        `Interface ${index + 1}: ${words.join(" ")}`,
        "",
        "Scope       References  Last  Address",
        "----------  ----------  ----  ---------------------------------",
        ...groups.map((group) => `0                    0  Yes   ${groupText(group)}`)
      ]).join("\r\n")
      assert.deepStrictEqual(
        listedJoins(joins),
        interfaces.flatMap(({ groups, words }) =>
          groups.map((group) => ({ device: words.join(" "), group: groupText(group) }))
        )
      )
    }
  )

  it("reads each group joined on each interface, an interface's name with spaces among them", () => {
    const joins = [
      "",
      "Interface 1: Loopback Pseudo-Interface 1",
      "",
      "Scope       References  Last  Address",
      "----------  ----------  ----  ---------------------------------",
      "0                    0  Yes   239.255.255.250",
      "",
      "Interface 6: Ethernet",
      "",
      "Scope       References  Last  Address",
      "----------  ----------  ----  ---------------------------------",
      "0                    0  Yes   224.0.0.1",
      "0                    2  Yes   224.0.0.251",
      "0                    0  Yes   ff02::fb"
    ].join("\r\n")
    assert.deepStrictEqual(listedJoins(joins), [
      { device: "Loopback Pseudo-Interface 1", group: "239.255.255.250" },
      { device: "Ethernet", group: "224.0.0.1" },
      { device: "Ethernet", group: "224.0.0.251" },
      { device: "Ethernet", group: "ff02::fb" }
    ])
  })
})

describe("listedWindowsProcesses", () => {
  it.effect("reads each process, with an empty command line where Windows withholds it", () =>
    Effect.gen(function*() {
      const json = JSON.stringify([
        { ProcessId: 4, ParentProcessId: 0, Name: "System", CommandLine: null },
        {
          ProcessId: 4321,
          ParentProcessId: 1000,
          Name: "chrome.exe",
          CommandLine: "\"D:\\a\\chrome.exe\" --type=utility --utility-sub-type=network.mojom.NetworkService"
        }
      ])
      assert.deepStrictEqual(yield* listedWindowsProcesses(json), [
        { pid: 4, parent: 0, name: "System", commandLine: "" },
        {
          pid: 4321,
          parent: 1000,
          name: "chrome.exe",
          commandLine: "\"D:\\a\\chrome.exe\" --type=utility --utility-sub-type=network.mojom.NetworkService"
        }
      ])
    }))

  it.effect("fails on a list it cannot read, rather than give none", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(listedWindowsProcesses("{\"ProcessId\": 4}"))
      assert.include(failure.message, "PowerShell's list of processes")
    }))
})
