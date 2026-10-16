// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, PlatformError, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  hasExited,
  igmp6Groups,
  igmpGroups,
  isLoopback,
  joinedByTheKernel,
  listeningSockets,
  parentIn,
  processType,
  socketTable,
  tcpListening
} from "./Sockets.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const V4 = Schema.Tuple([Byte, Byte, Byte, Byte])
const V6 = Schema.Array(Byte).check(Schema.isBetweenLength(16, 16))
const Device = Schema.Literals(["lo", "eth0", "leak0", "docker0", "br-0123456789ab", "tailscale0"])

/** An address's bytes as the kernel writes them: 32-bit words, each backwards on a machine that stores its lowest byte first. */
const written = (bytes: ReadonlyArray<number>, lowestFirst: boolean) =>
  Array.from({ length: bytes.length / 4 }, (_, word) => {
    const inWord = bytes.slice(4 * word, 4 * word + 4)
    return (lowestFirst ? inWord.toReversed() : inWord).map((byte) => byte.toString(16).padStart(2, "0")).join("")
  }).join("").toUpperCase()

/** A UDP table with one socket, from `local` to `remote`, as the kernel writes one. */
const table = (local: string, remote: string) =>
  [
    "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops",
    ` 1159: ${local} ${remote} 07 00000000:00000000 00:00000000 00000000  1001        0 391979205 2 0000000000000000 0`
  ].join("\n")

/** An IPv6 address's bytes in the shortest form. */
const shortest = (bytes: ReadonlyArray<number>) => {
  const groups = Array.from(
    { length: 8 },
    (_, group) => (((bytes[2 * group] ?? 0) << 8) | (bytes[2 * group + 1] ?? 0)).toString(16)
  )
  return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1)
}

describe("socketTable", () => {
  it.prop("reads any IPv4 endpoint, whichever byte the machine stores first", [V4, Port, Schema.Boolean], (
    [bytes, port, lowestFirst]
  ) => {
    const field = `${written(bytes, lowestFirst)}:${port.toString(16).toUpperCase().padStart(4, "0")}`
    assert.deepStrictEqual(socketTable(table(field, "00000000:0000"), lowestFirst), [{
      inode: "391979205",
      state: 7,
      local: { address: bytes.join("."), port },
      remote: { address: "0.0.0.0", port: 0 }
    }])
  })

  it.prop("reads any IPv6 endpoint, whichever byte the machine stores first", [V6, Port, Schema.Boolean], (
    [bytes, port, lowestFirst]
  ) => {
    const field = `${written(bytes, lowestFirst)}:${port.toString(16).toUpperCase().padStart(4, "0")}`
    const [row] = socketTable(table(field, `${"0".repeat(32)}:0000`), lowestFirst)
    assert.deepStrictEqual(row?.local, { address: shortest(bytes), port })
    assert.deepStrictEqual(row?.remote, { address: "::", port: 0 })
  })

  it("reads the kernel's table on a machine that stores its lowest byte first", () => {
    const text = [
      "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops",
      " 1159: FB0000E0:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 391979205 2 0000000000000000 0",
      "28965: 076433C6:8187 357100CB:0035 01 00000000:00000000 00:00000000 00000000     0        0 392024100 2 0000000000000000 0",
      ""
    ].join("\n")
    assert.deepStrictEqual(socketTable(text, true), [
      {
        inode: "391979205",
        state: 7,
        local: { address: "224.0.0.251", port: 5353 },
        remote: { address: "0.0.0.0", port: 0 }
      },
      {
        inode: "392024100",
        state: 1,
        local: { address: "198.51.100.7", port: 33159 },
        remote: { address: "203.0.113.53", port: 53 }
      }
    ])
  })

  it("reads IPv6 addresses in their shortest form, on a machine that stores its lowest byte first", () => {
    const text = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops",
      ...[
        "00000000000000000000000000000000:E236",
        "B80D0120000000000000000007000000:14E9",
        "B80D0120000000000000010005000000:0035",
        "0000000000000000FFFF00000100007F:1F90"
      ].map((local, slot) =>
        `${slot}: ${local} 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 ${slot} 2 0000000000000000 0`
      ),
      ""
    ].join("\n")
    assert.deepStrictEqual(socketTable(text, true).map((row) => row.local), [
      { address: "::", port: 57910 },
      { address: "2001:db8::7", port: 5353 },
      { address: "2001:db8::1:0:0:5", port: 53 },
      { address: "::ffff:7f00:1", port: 8080 }
    ])
  })

  it("reads a TCP socket that listens, and one connected", () => {
    const text = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:A1C3 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 4071 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:A1C3 0100007F:D2F4 01 00000000:00000000 00:00000000 00000000  1001        0 4072 1 0000000000000000 20 4 30 10 -1",
      ""
    ].join("\n")
    assert.deepStrictEqual(socketTable(text, true).map(({ local, state }) => ({ local, state })), [
      { local: { address: "127.0.0.1", port: 41411 }, state: tcpListening },
      { local: { address: "127.0.0.1", port: 41411 }, state: 1 }
    ])
  })
})

/** Devices, each with the bytes of the groups joined on it. */
type DeviceGroups = ReadonlyArray<readonly [device: string, groups: ReadonlyArray<ReadonlyArray<number>>]>

/** `/proc/net/igmp` for `devices`, whose group bytes the kernel writes as `written` does. */
const igmpText = (devices: DeviceGroups, lowestFirst: boolean) =>
  [
    "Idx\tDevice    : Count Querier\tGroup    Users Timer\tReporter",
    ...devices.flatMap(([device, groups], index) => [
      `${index + 1}\t${device.padEnd(10)}: ${String(groups.length).padStart(5)} ${"V3".padStart(7)}`,
      ...groups.map((group) => `\t\t\t\t${written(group, lowestFirst)}     1 0:00000000\t\t0`)
    ]),
    ""
  ].join("\n")

/** `/proc/net/igmp6` for `devices`. */
const igmp6Text = (devices: DeviceGroups) =>
  [
    ...devices.flatMap(([device, groups], index) =>
      groups.map((group) =>
        `${String(index + 1).padEnd(4)} ${device.padEnd(15)} ${written(group, false).toLowerCase()}     1 0000000C 0`
      )
    ),
    ""
  ].join("\n")

describe("igmpGroups", () => {
  it.prop(
    "reads any devices' IPv4 groups, whichever byte the machine stores first",
    [Schema.Array(Schema.Tuple([Device, Schema.Array(V4)])), Schema.Boolean],
    ([devices, lowestFirst]) => {
      assert.deepStrictEqual(
        igmpGroups(igmpText(devices, lowestFirst), lowestFirst),
        devices.flatMap(([device, groups]) => groups.map((group) => ({ device, group: group.join(".") })))
      )
    }
  )

  it("reads each device's groups, on a machine that stores its lowest byte first", () => {
    const text = [
      "Idx\tDevice    : Count Querier\tGroup    Users Timer\tReporter",
      "1\tlo        :     1      V3",
      "\t\t\t\t010000E0     1 0:00000000\t\t0",
      "2\tleak0     :     2      V3",
      "\t\t\t\tFB0000E0     1 0:00000000\t\t0",
      "\t\t\t\t010000E0     1 0:00000000\t\t0",
      ""
    ].join("\n")
    assert.deepStrictEqual(igmpGroups(text, true), [
      { device: "lo", group: "224.0.0.1" },
      { device: "leak0", group: "224.0.0.251" },
      { device: "leak0", group: "224.0.0.1" }
    ])
  })
})

describe("igmp6Groups", () => {
  it.prop("reads any devices' IPv6 groups", [Schema.Array(Schema.Tuple([Device, Schema.Array(V6)]))], ([devices]) => {
    assert.deepStrictEqual(
      igmp6Groups(igmp6Text(devices)),
      devices.flatMap(([device, groups]) => groups.map((group) => ({ device, group: shortest(group) })))
    )
  })

  it("reads each device's groups", () => {
    const text = [
      "1    lo              ff020000000000000000000000000001     1 0000000C 0",
      "2    leak0           ff0200000000000000000000000000fb     1 00000004 0",
      ""
    ].join("\n")
    assert.deepStrictEqual(igmp6Groups(text), [
      { device: "lo", group: "ff02::1" },
      { device: "leak0", group: "ff02::fb" }
    ])
  })
})

describe("joinedByTheKernel", () => {
  it("holds for the groups the kernel joins by itself, not for mDNS's", () => {
    for (const group of ["224.0.0.1", "ff01::1", "ff02::1", "ff02::1:ff00:7"]) {
      assert.isTrue(joinedByTheKernel(group), group)
    }
    for (const group of ["224.0.0.251", "ff02::fb", "239.255.255.250"]) assert.isFalse(joinedByTheKernel(group), group)
  })
})

describe("isLoopback", () => {
  it("holds for loopback addresses, IPv4 ones written as IPv6 included, and nothing else", () => {
    for (const address of ["127.0.0.1", "127.0.0.5", "::1", "::ffff:7f00:1"]) {
      assert.isTrue(isLoopback(address), address)
    }
    for (const address of ["0.0.0.0", "::", "198.51.100.7", "224.0.0.251", "2001:db8::7"]) {
      assert.isFalse(isLoopback(address), address)
    }
  })
})

const ProcessKind = Schema.NullOr(Schema.Literals(["renderer", "gpu-process", "utility", "zygote"]))
const SubType = Schema.NullOr(
  Schema.Literals(["network.mojom.NetworkService", "storage.mojom.StorageService", "audio.mojom.AudioService"])
)
const OtherSwitch = Schema.Literals([
  "--headless",
  "--lang=en-US",
  "--user-data-dir=/tmp/xrio-browser-1",
  "--enable-features=First,Second",
  "--field-trial-handle=3,i,1",
  "about:blank"
])

describe("processType", () => {
  it.prop(
    "reads any type and sub-type among other switches, separated by NULs or by spaces",
    [ProcessKind, SubType, Schema.Array(OtherSwitch), Schema.Array(OtherSwitch), Schema.Boolean],
    ([type, subType, before, after, nuls]) => {
      const switches = [
        "/opt/xrio/chrome",
        ...before,
        ...(type === null ? [] : [`--type=${type}`]),
        ...(type === null || subType === null ? [] : [`--utility-sub-type=${subType}`]),
        ...after
      ]
      const cmdline = nuls ? `${switches.join("\0")}\0` : switches.join(" ")
      assert.strictEqual(processType(cmdline), type === null ? "browser" : [type, subType ?? []].flat().join(" "))
    }
  )

  it("reads the type from switches separated by NULs, as the browser keeps them, or by spaces, as its children write them", () => {
    assert.strictEqual(processType("/opt/chrome\0--headless\0--user-data-dir=/tmp/p\0about:blank\0"), "browser")
    assert.strictEqual(processType("/opt/chrome --type=renderer --lang=en-US"), "renderer")
    assert.strictEqual(
      processType("/opt/chrome --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-US"),
      "utility network.mojom.NetworkService"
    )
  })
})

const Pid = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_194_304 }))

describe("parentIn", () => {
  it.prop("reads the parent after any process name, spaces and parentheses included", [
    Pid,
    Schema.String.check(Schema.isMaxLength(15)),
    Pid
  ], ([pid, name, parent]) => {
    assert.strictEqual(parentIn(`${pid} (${name}) S ${parent} ${pid} ${pid} 0 -1 4194560 1234 0 0 0`), parent)
  })

  it("reads past a name that looks like the fields after it", () => {
    assert.strictEqual(parentIn("4321 (x) S 7 (y) R 99 4321 4321 0 -1"), 99)
  })
})

describe("hasExited", () => {
  it.prop("reads the state after any process name, spaces and parentheses included", [
    Pid,
    Schema.String.check(Schema.isMaxLength(15)),
    Schema.Literals(["R", "S", "D", "T", "t", "Z", "X", "I"]),
    Pid
  ], ([pid, name, state, parent]) => {
    assert.strictEqual(
      hasExited(`${pid} (${name}) ${state} ${parent} ${pid} ${pid} 0 -1 4194560 1234 0 0 0`),
      state === "Z" || state === "X"
    )
  })

  it("reads past a name that looks like an exited process's fields", () => {
    assert.isFalse(hasExited("4321 (x) Z 7 (y) S 99 4321 4321 0 -1"))
  })
})

/** A refusal of `method` on `path`, as for a process the reader may not see. */
const refused = (method: string, path: string) =>
  PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method, pathOrDescriptor: path })

/**
 * `/proc` with one running process, 100, whose state reads once, for the
 * process tree, and is then refused, as its descriptors are.
 */
const unreadableProcess = () => {
  let stateReads = 0
  return FileSystem.layerNoop({
    readDirectory: (path) => path === "/proc" ? Effect.succeed(["100"]) : Effect.fail(refused("readDirectory", path)),
    readFileString: (path) =>
      path === "/proc/100/stat" && stateReads++ === 0
        ? Effect.succeed("100 (chrome) S 1 100 100 0 -1")
        : Effect.fail(refused("readFileString", path))
  })
}

describe("listeningSockets", () => {
  it.live("fails for a running process whose descriptors and state cannot be read", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(listeningSockets(100))
      assert.strictEqual(error.reason._tag, "PermissionDenied")
    }).pipe(Effect.provide(unreadableProcess())))

  // A process whose child has exited, unreaped: the shell starts `sleep 0`
  // and becomes `sleep 30`, which never waits for it. The kernel refuses to
  // list a zombie's descriptors and has no network tables for it.
  it.live.skipIf(process.platform !== "linux")(
    "reads a process tree that holds a zombie, and the zombie",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const parent = yield* spawner.spawn(
          ChildProcess.make("sh", ["-c", "sleep 0 & exec sleep 30"], { stdin: "ignore", stdout: "ignore" })
        )
        const zombie = Effect.gen(function*() {
          for (const entry of yield* fileSystem.readDirectory("/proc")) {
            if (!/^\d+$/.test(entry)) continue
            const stat = yield* fileSystem.readFileString(`/proc/${entry}/stat`).pipe(
              Effect.catch(() => Effect.succeed(""))
            )
            if (stat !== "" && parentIn(stat) === parent.pid && hasExited(stat)) return Number(entry)
          }
          return undefined
        })
        const zombiePid = yield* Effect.gen(function*() {
          for (;;) {
            const found = yield* zombie
            if (found !== undefined) return found
            yield* Effect.sleep("50 millis")
          }
        }).pipe(Effect.timeout("5 seconds"))
        // As a descendant, which the tree leaves out, and as the root, which is
        // read whatever it is, as a process that exits while it is read would be.
        assert.deepStrictEqual(yield* listeningSockets(parent.pid), [])
        assert.deepStrictEqual(yield* listeningSockets(zombiePid), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
