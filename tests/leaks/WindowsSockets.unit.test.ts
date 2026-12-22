// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { connectedAmong, listeningAmong } from "./MacSockets.ts"
import { listedJoins, listedWindowsProcesses, netstatSockets, windowsDescendants } from "./WindowsSockets.ts"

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

/**
 * A process as PowerShell writes it: IDs as Windows gives them, a start time
 * in milliseconds of a file time up to the year 3000, or 0, and a command line
 * Windows may withhold.
 */
const ListedRow = Schema.Struct({
  ProcessId: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 })),
  ParentProcessId: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 })),
  Name: Schema.String,
  CommandLine: Schema.NullOr(Schema.String),
  Started: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 44_585_000_000_000 }))
})

describe("listedWindowsProcesses", () => {
  it.effect("reads each process, with an empty command line where Windows withholds it", () =>
    Effect.gen(function*() {
      const json = JSON.stringify([
        { ProcessId: 4, ParentProcessId: 0, Name: "System", CommandLine: null, Started: 0 },
        {
          ProcessId: 4321,
          ParentProcessId: 1000,
          Name: "chrome.exe",
          CommandLine: "\"D:\\a\\chrome.exe\" --type=utility --utility-sub-type=network.mojom.NetworkService",
          Started: 13442435526029
        }
      ])
      assert.deepStrictEqual(yield* listedWindowsProcesses(json), [
        { pid: 4, parent: 0, name: "System", commandLine: "", started: 0 },
        {
          pid: 4321,
          parent: 1000,
          name: "chrome.exe",
          commandLine: "\"D:\\a\\chrome.exe\" --type=utility --utility-sub-type=network.mojom.NetworkService",
          started: 13442435526029
        }
      ])
    }))

  it.effect.prop(
    "reads each process's fields as Windows lists them, its start time among them",
    [Schema.Array(ListedRow).check(Schema.isMaxLength(20))],
    ([rows]) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(
          yield* listedWindowsProcesses(JSON.stringify(rows)),
          rows.map((row) => ({
            pid: row.ProcessId,
            parent: row.ParentProcessId,
            name: row.Name,
            commandLine: row.CommandLine ?? "",
            started: row.Started
          }))
        )
      })
  )

  it.effect("fails on a list it cannot read, rather than give none", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(listedWindowsProcesses("{\"ProcessId\": 4}"))
      assert.include(failure.message, "PowerShell's list of processes")
    }))
})

/** A process as `listedWindowsProcesses` gives one, with no command line. */
const processOf = (pid: number, parent: number, started: number, name = "chrome.exe") => ({
  pid,
  parent,
  name,
  commandLine: "",
  started
})

describe("windowsDescendants", () => {
  it("takes the browser's children and theirs, started with or after their parents", () => {
    const listed = [
      processOf(2368, 900, 5_000),
      processOf(2400, 2368, 5_000),
      processOf(2500, 2400, 6_000),
      processOf(77, 1, 10)
    ]
    assert.deepStrictEqual(windowsDescendants(listed, 2368).map(({ pid }) => pid), [2368, 2400, 2500])
  })

  // A program a job started and left running names its ended parent's ID,
  // which Windows then gave to the browser.
  it("leaves out a process whose parent ID was reused by a process started after it", () => {
    const listed = [processOf(6908, 2368, 4_000, "pwsh.exe"), processOf(2368, 900, 5_000), processOf(2400, 2368, 5_100)]
    assert.deepStrictEqual(windowsDescendants(listed, 2368).map(({ pid }) => pid), [2368, 2400])
  })
})
