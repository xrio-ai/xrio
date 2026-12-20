// SPDX-License-Identifier: AGPL-3.0-only
import type { Reads } from "./Settings.ts"

/**
 * How old, in milliseconds, a cached result may be for a Fetch an agent asks
 * for, through the MCP server's fetch tool or `xrio fetch`, when the request
 * gives no maximum age of its own: 10 minutes. An agent often asks again for
 * a page it has just read, and taking the result it was given then answers at
 * once. The REST API and the SDKs keep the Engine's own default, which reads
 * every page live, since a program that asks again usually wants the page as
 * it is now.
 */
export const agentMaxAgeMs = 10 * 60 * 1_000

/**
 * The maximum age a Fetch an agent asks for takes when its request gives
 * none: `agentMaxAgeMs` where the settings leave `maxAge` at its default, and
 * otherwise none, so that the Engine's own setting, which the user chose,
 * applies to agents as it does to every other request.
 */
export const agentMaxAgeMsOf = (reads: Pick<Reads, "maxAge">): number | undefined =>
  reads.maxAge.source._tag === "Default" ? agentMaxAgeMs : undefined

const units = [
  { name: "day", ms: 24 * 60 * 60 * 1_000 },
  { name: "hour", ms: 60 * 60 * 1_000 },
  { name: "minute", ms: 60 * 1_000 },
  { name: "second", ms: 1_000 }
] as const

/**
 * How long `ms` milliseconds is, in words read at a glance: in the largest
 * whole unit it reaches, from seconds to days, rounded down, as "2 minutes"
 * for 150,000; "less than a second" below one.
 */
export const durationInWords = (ms: number): string => {
  const unit = units.find((each) => ms >= each.ms)
  if (unit === undefined) return "less than a second"
  const count = Math.floor(ms / unit.ms)
  return `${count.toLocaleString("en-US")} ${unit.name}${count === 1 ? "" : "s"}`
}
