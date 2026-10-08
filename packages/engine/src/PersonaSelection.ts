// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"
import { Effect, Random, Schema } from "effect"
import { complete, type Entry } from "./PersonaLibrary.ts"

/** What the machine running the browser can back. */
export interface Host {
  /** Its logical processors: a Session never claims more threads than it has. */
  readonly threads: number
  /**
   * Its CPU architecture. `OfflineAudioContext` renders with the host's
   * arithmetic, which differs between x86 and ARM, so a device's must match.
   */
  readonly architecture: "x86" | "arm"
}

/** No library device fits the Session. */
export class PersonaUnavailable extends Schema.TaggedError<PersonaUnavailable>()("PersonaUnavailable", {
  reason: Schema.String
}) {}

/** The entries whose device the host can back. */
export const eligible = (entries: ReadonlyArray<Entry>, host: Host): ReadonlyArray<Entry> =>
  entries.filter((entry) =>
    entry.device.hardware.concurrency <= host.threads && entry.device.operatingSystem.architecture === host.architecture
  )

/** The entry at `point`, from 0 to 1, when each takes a share of the line as large as its weight. */
export const atPoint = <E extends { readonly weight: number }>(
  entries: ReadonlyArray<E>,
  point: number
): E | undefined => {
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0)
  let remaining = point * total
  for (const entry of entries) {
    remaining -= entry.weight
    if (remaining < 0) return entry
  }
  return entries.at(-1)
}

/** The color scheme of a user at `point`, from 0 to 1: dark for about 3 users in 10, which is judgment. */
export const colorSchemeAt = (point: number): Persona["preferences"]["colorScheme"] => point < 0.3 ? "dark" : "light"

/**
 * A Session's Persona: a device the host can back, drawn by weight, with what
 * its Windows installs in `windowsLocale` and a drawn color scheme. Fails
 * when no device fits the host, and when Windows' voices for the locale are
 * not known yet.
 */
export const choose = Effect.fn("PersonaSelection.choose")(
  function*(entries: ReadonlyArray<Entry>, host: Host, windowsLocale: string) {
    const entry = atPoint(eligible(entries, host), yield* Random.next)
    if (entry === undefined) {
      const otherArchitecture = entries.filter((e) => e.device.operatingSystem.architecture !== host.architecture)
      const moreThreads = entries.filter((e) => e.device.hardware.concurrency > host.threads)
      return yield* new PersonaUnavailable({
        reason:
          `no device in the Persona library fits this ${host.architecture} machine with ${host.threads} threads: ` +
          `${otherArchitecture.length} of ${entries.length} have another CPU architecture and ` +
          `${moreThreads.length} more threads`
      })
    }
    const persona = complete(entry.device, windowsLocale, colorSchemeAt(yield* Random.next))
    if (persona === undefined) {
      return yield* new PersonaUnavailable({
        reason: `the names of Windows' voices for ${windowsLocale} are not known yet`
      })
    }
    return persona
  }
)
