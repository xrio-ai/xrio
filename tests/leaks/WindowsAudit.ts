// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { output } from "./Command.ts"
import type { Endpoint } from "./Sockets.ts"

/**
 * The audit subcategory "Filtering Platform Connection", by its GUID, which
 * names it in every language Windows runs in: once it audits successes,
 * Windows writes event 5156 to its Security log for each connection the
 * Filtering Platform allows, TCP or UDP, with the process that made it.
 */
const filteringPlatformConnection = "{0CCE9226-69AE-11D9-BED3-505054503030}"

/**
 * Whether Windows audits each allowed connection, as a check's setup turns
 * it on: `auditpol` reads the setting only as an administrator, so on any
 * other account, or where the audit is off, this is false.
 */
export const auditsConnections = () =>
  /Success/.test(
    spawnSync("auditpol", ["/get", `/subcategory:${filteringPlatformConnection}`], { encoding: "utf8" }).stdout ?? ""
  )

/** A connection the Filtering Platform allowed, as its event 5156 records it. */
export interface AuditedConnection {
  readonly record: number
  readonly pid: number
  /** The process's program, as the kernel names its file: `\device\harddiskvolume<n>\...`. */
  readonly application: string
  readonly outbound: boolean
  /** The IP protocol's number: 6 for TCP, 17 for UDP. */
  readonly protocol: number
  /** For an outbound connection, the machine's end. */
  readonly source: Endpoint
  readonly destination: Endpoint
}

/** The event's code for an outbound connection, in its `Direction` field. */
const outbound = "%%14593"

/** The five entities XML escapes. */
const unescaped = (text: string) =>
  text.replace(
    /&(lt|gt|quot|apos|amp);/g,
    (_, name: string) => ({ lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" })[name] ?? ""
  )

/**
 * The connections among the events `wevtutil qe Security /f:xml` printed:
 * each `<Event>` with an `EventRecordID` and its fields, by `Data`'s
 * `Name`. An event of another kind, missing any of these fields, is passed
 * over.
 */
export const auditedConnections = (text: string): ReadonlyArray<AuditedConnection> =>
  [...text.matchAll(/<Event[\s>][\s\S]*?<\/Event>/g)].flatMap(([event]) => {
    const fields = new Map(
      [...event.matchAll(/<Data Name=['"](\w+)['"]>([^<]*)<\/Data>/g)].map(([, name = "", value = ""]) =>
        [name, unescaped(value)] as const
      )
    )
    const record = /<EventRecordID>(\d+)<\/EventRecordID>/.exec(event)?.[1]
    const [pid, application, direction, sourceAddress, sourcePort, destinationAddress, destinationPort, protocol] = [
      "ProcessID",
      "Application",
      "Direction",
      "SourceAddress",
      "SourcePort",
      "DestAddress",
      "DestPort",
      "Protocol"
    ].map((name) => fields.get(name))
    if (
      record === undefined || pid === undefined || application === undefined || direction === undefined ||
      sourceAddress === undefined || sourcePort === undefined || destinationAddress === undefined ||
      destinationPort === undefined || protocol === undefined
    ) return []
    return [{
      record: Number(record),
      pid: Number(pid),
      application,
      outbound: direction === outbound,
      protocol: Number(protocol),
      source: { address: sourceAddress, port: Number(sourcePort) },
      destination: { address: destinationAddress, port: Number(destinationPort) }
    }]
  })

/** The Security log's newest event's record number, after which a reading starts. */
export const newestRecord = Effect.fn("WindowsAudit.newestRecord")(function*() {
  const text = yield* output("wevtutil", ["qe", "Security", "/c:1", "/rd:true", "/f:xml"])
  return Number(/<EventRecordID>(\d+)<\/EventRecordID>/.exec(text)?.[1] ?? 0)
})

/** The connections the audit has recorded since the record `after`, oldest first. */
export const connectionsSince = Effect.fn("WindowsAudit.connectionsSince")(function*(after: number) {
  return auditedConnections(
    yield* output("wevtutil", [
      "qe",
      "Security",
      `/q:*[System[(EventID=5156) and (EventRecordID>${after})]]`,
      "/f:xml"
    ])
  )
})

/**
 * Whether `application`, as the audit names a program, is the file at
 * `path`, as Windows names it with its drive, both in their long form: the
 * kernel's name starts with the volume's device, and Windows compares
 * names without regard to case.
 */
export const isProgram = (application: string, path: string) =>
  application.toLowerCase().endsWith(path.replace(/^[A-Za-z]:/, "").replaceAll("/", "\\").toLowerCase())
