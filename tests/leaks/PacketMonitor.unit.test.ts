// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { queriesIn, queryIn } from "./PacketMonitor.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
const Id = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const QueryType = Schema.Literals(["A", "AAAA", "Type65", "PTR"])
const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]([A-Za-z0-9-]{0,20}[A-Za-z0-9])?$/))

/** The line `pktmon` prints for a query sent on Ethernet, after its header line. */
const onEthernet = (source: string, port: number, id: number, type: string, name: string) =>
  `\t7C-ED-8D-89-56-BF > 12-34-56-78-9A-BC, ethertype IPv4 (0x0800), length 77: ${source}.${port} > ` +
  `192.0.2.53.53: ${id}+ ${type}? ${name}. (35)`

/** How `etl2txt` heads each packet it writes, before the line that decodes it. */
const header = (group: number) =>
  `[00]151C.0CB4::2026-12-13 14:20:27.855315500 [Microsoft-Windows-PktMon] PktGroupId ${group}, PktNumber 1, ` +
  "Appearance 0, Direction Tx , Type Ethernet , Component 23, Edge 1, Filter 1, OriginalSize 77, LoggedSize 77 "

describe("queryIn", () => {
  it.prop(
    "reads where a query was sent from, its ID, its type and its name, lowercase and without the root's dot",
    [Byte, Byte, Port, Id, QueryType, Schema.NonEmptyArray(Label)],
    ([third, fourth, port, id, type, labels]) => {
      const source = `198.51.${third}.${fourth}`
      const name = labels.join(".")
      assert.deepStrictEqual(queryIn(onEthernet(source, port, id, type, name)), {
        source,
        sourcePort: port,
        id,
        type,
        name: name.toLowerCase()
      })
    }
  )

  it("reads a query printed without its Ethernet header, with EDNS's mark, and over IPv6", () => {
    assert.deepStrictEqual(
      queryIn("    198.51.100.4.63900 > 192.0.2.53.53: 5390+ A? wpad.example.internal. (74)"),
      { source: "198.51.100.4", sourcePort: 63900, id: 5390, type: "A", name: "wpad.example.internal" }
    )
    assert.deepStrictEqual(
      queryIn("    198.51.100.4.50677 > 192.0.2.53.53: 20115+ [1au] AAAA? clients2.google.com. (48)"),
      { source: "198.51.100.4", sourcePort: 50677, id: 20115, type: "AAAA", name: "clients2.google.com" }
    )
    assert.deepStrictEqual(
      queryIn("    fe80::1.54073 > fe80::2.53: 29816+ Type65? update.leak.test. (34)"),
      { source: "fe80::1", sourcePort: 54073, id: 29816, type: "Type65", name: "update.leak.test" }
    )
  })

  it("reads nothing from an answer, a packet's header line, or `pktmon`'s own lines", () => {
    assert.isUndefined(
      queryIn("    192.0.2.53.53 > 198.51.100.4.63900: 5390 NXDomain q: A? wpad.example.internal. 0/1/0 (160)")
    )
    assert.isUndefined(
      queryIn(
        "10:12:12.817423400 PktGroupId 1, PktNumber 1, Appearance 0, Direction Tx , Type Ethernet , Component 23"
      )
    )
    assert.isUndefined(queryIn("Processing..."))
  })
})

describe("queriesIn", () => {
  const query = onEthernet("198.51.100.4", 55288, 24075, "A", "control.leak.test")

  // `pktmon` records a packet at each component it passes.
  it("gives each query once, in the order first sent, and no answer", () => {
    const text = [
      "[00]0BCC.1674::2026-12-13 14:20:27.729807800 [MSNT_SystemTrace] Event: Header, BufferSize: 16777216",
      header(1),
      query,
      header(2),
      query,
      header(3),
      onEthernet("198.51.100.4", 55288, 24076, "AAAA", "control.leak.test"),
      header(4),
      "\t12-34-56-78-9A-BC > 7C-ED-8D-89-56-BF, ethertype IPv4 (0x0800), length 152: 192.0.2.53.53 > " +
      "198.51.100.4.55288: 24075 NXDomain 0/1/0 (110)"
    ].join("\r\n")
    assert.deepStrictEqual(queriesIn(text).map(({ id, type }) => `${id} ${type}`), ["24075 A", "24076 AAAA"])
  })
})
