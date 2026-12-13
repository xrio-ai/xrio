// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { auditedConnections, isProgram } from "./WindowsAudit.ts"

const Pid = Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 99999 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const Record = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 ** 40 }))
const Direction = Schema.Literals(["%%14592", "%%14593"])
const Protocol = Schema.Literals([6, 17, 1])
const Address = Schema.Literals(["127.0.0.1", "198.51.100.4", "192.0.2.53", "::1", "fe80::1c4f:2d3a:9b1e:42ab"])

/** An event 5156 as `wevtutil qe Security /f:xml` prints it, with the fields the reader takes and others. */
const event = (fields: {
  readonly record: number
  readonly pid: number
  readonly application: string
  readonly direction: string
  readonly source: string
  readonly sourcePort: number
  readonly destination: string
  readonly destinationPort: number
  readonly protocol: number
}) =>
  "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider " +
  "Name='Microsoft-Windows-Security-Auditing' Guid='{54849625-5478-4994-a5ba-3e3b0328c30d}'/><EventID>5156</EventID>" +
  `<EventRecordID>${fields.record}</EventRecordID></System><EventData>` +
  `<Data Name='ProcessID'>${fields.pid}</Data><Data Name='Application'>${fields.application}</Data>` +
  `<Data Name='Direction'>${fields.direction}</Data><Data Name='SourceAddress'>${fields.source}</Data>` +
  `<Data Name='SourcePort'>${fields.sourcePort}</Data><Data Name='DestAddress'>${fields.destination}</Data>` +
  `<Data Name='DestPort'>${fields.destinationPort}</Data><Data Name='Protocol'>${fields.protocol}</Data>` +
  "<Data Name='FilterRTID'>0</Data><Data Name='LayerName'>%%14611</Data><Data Name='LayerRTID'>48</Data>" +
  "<Data Name='RemoteUserID'>S-1-0-0</Data><Data Name='RemoteMachineID'>S-1-0-0</Data></EventData></Event>"

const chrome = "\\device\\harddiskvolume3\\a\\_temp\\xrio\\chrome.exe"

describe("auditedConnections", () => {
  it.prop(
    "reads each connection's record, process, program, direction, protocol and ends",
    [Record, Pid, Direction, Protocol, Address, Port, Address, Port],
    ([record, pid, direction, protocol, source, sourcePort, destination, destinationPort]) => {
      const text = event({
        record,
        pid,
        application: chrome,
        direction,
        source,
        sourcePort,
        destination,
        destinationPort,
        protocol
      })
      assert.deepStrictEqual(auditedConnections(`${text}\r\n${text}\r\n`)[1], {
        record,
        pid,
        application: chrome,
        outbound: direction === "%%14593",
        protocol,
        source: { address: source, port: sourcePort },
        destination: { address: destination, port: destinationPort }
      })
    }
  )

  it("reads a program's escaped characters, and passes over an event of another kind", () => {
    const connection = event({
      record: 7,
      pid: 4321,
      application: "\\device\\harddiskvolume3\\a\\R&amp;D\\chrome.exe",
      direction: "%%14593",
      source: "198.51.100.4",
      sourcePort: 55288,
      destination: "192.0.2.53",
      destinationPort: 53,
      protocol: 17
    })
    const bind =
      "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><EventID>5158</EventID>" +
      "<EventRecordID>8</EventRecordID></System><EventData><Data Name='ProcessID'>4321</Data>" +
      "<Data Name='Application'>x</Data><Data Name='SourceAddress'>0.0.0.0</Data>" +
      "<Data Name='SourcePort'>55288</Data><Data Name='Protocol'>17</Data></EventData></Event>"
    assert.deepStrictEqual(
      auditedConnections(connection + bind).map(({ application, record }) => ({ application, record })),
      [{ application: "\\device\\harddiskvolume3\\a\\R&D\\chrome.exe", record: 7 }]
    )
    assert.deepStrictEqual(auditedConnections(""), [])
  })
})

describe("isProgram", () => {
  it("takes the kernel's name of a file for its path with a drive, whatever their case and slashes", () => {
    assert.isTrue(isProgram(chrome, "D:\\a\\_temp\\Xrio\\chrome.exe"))
    assert.isTrue(isProgram(chrome, "d:/a/_temp/xrio/chrome.exe"))
    assert.isFalse(isProgram(chrome, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"))
    assert.isFalse(isProgram("\\device\\harddiskvolume3\\windows\\system32\\svchost.exe", "D:\\a\\_temp\\chrome.exe"))
  })
})
