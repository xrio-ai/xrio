// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"
import { Effect, Random, Schema } from "effect"
import { complete, type Device, type Entry } from "./PersonaLibrary.ts"

/** What the machine running the browser can back. */
export interface Host {
  /** Its logical processors: a Session never claims more threads than it has. */
  readonly threads: number
  /**
   * Its CPU architecture. `OfflineAudioContext` renders with the host's
   * arithmetic, which differs between x86 and ARM, so a device's must match.
   */
  readonly architecture: "x86" | "arm"
  /**
   * The memory bucket the browser reports for it, in GiB: the browser refuses
   * a Persona that claims more (`memoryBucket`).
   */
  readonly memory: number
}

/**
 * The memory bucket Chrome reports for `bytes` of physical memory, as
 * `navigator.deviceMemory`: the nearer power of two in MiB, the lower one on
 * a tie, in GiB, from 2 to 32 on desktops. Chromium's
 * `third_party/blink/common/device_memory/approximated_device_memory.cc`.
 */
export const memoryBucket = (bytes: number): number => {
  const mib = Math.floor(bytes / 2 ** 20)
  const lower = 2 ** (31 - Math.clz32(Math.max(1, mib)))
  const nearer = mib - lower <= lower * 2 - mib ? lower : lower * 2
  return Math.min(32, Math.max(2, nearer / 1024))
}

/** No library device fits the Session. */
export class PersonaUnavailable extends Schema.TaggedError<PersonaUnavailable>()("PersonaUnavailable", {
  reason: Schema.String
}) {}

// A device's memory, or more than any host has where its API is unavailable,
// which the browser refuses to present.
const memoryOf = (entry: Entry) => entry.device.hardware.deviceMemory ?? Number.POSITIVE_INFINITY

/** The entries whose device the host can back. */
export const eligible = (entries: ReadonlyArray<Entry>, host: Host): ReadonlyArray<Entry> =>
  entries.filter((entry) =>
    entry.device.hardware.concurrency <= host.threads &&
    entry.device.operatingSystem.architecture === host.architecture && memoryOf(entry) <= host.memory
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
 * The field-trial groups of a Chrome installation at `bucket`, from 0 to 1, as
 * Chrome 156's stable configuration draws them: the `unload` bucket uniform,
 * and 100% of other hosts for every installation.
 */
export const fieldTrialsAt = (bucket: number): Persona["fieldTrials"] => ({
  unloadBucket: Math.min(99, Math.floor(bucket * 100)),
  unloadRolloutPercent: 100
})

/**
 * What a Session draws before the place of its Exit IP is known: a device
 * the host can back, drawn by weight, the color scheme its user picked and
 * its Chrome installation's field-trial groups. No place weighs any of them,
 * so a Session draws them once, and the checks of its Exit IP present the
 * same device as its pages.
 */
export interface DrawnDevice {
  readonly device: Device
  readonly colorScheme: Persona["preferences"]["colorScheme"]
  readonly fieldTrials: Persona["fieldTrials"]
}

/** Draws a Session's device from `entries`. Fails when no device fits the host. */
export const drawDevice = Effect.fn("PersonaSelection.drawDevice")(
  function*(entries: ReadonlyArray<Entry>, host: Host) {
    const entry = atPoint(eligible(entries, host), yield* Random.next)
    if (entry === undefined) {
      const otherArchitecture = entries.filter((e) => e.device.operatingSystem.architecture !== host.architecture)
      const moreThreads = entries.filter((e) => e.device.hardware.concurrency > host.threads)
      const moreMemory = entries.filter((e) => memoryOf(e) > host.memory)
      return yield* new PersonaUnavailable({
        reason: `no device in the Persona library fits this ${host.architecture} machine with ${host.threads} ` +
          `threads and memory bucket ${host.memory}: ${otherArchitecture.length} of ${entries.length} have ` +
          `another CPU architecture, ${moreThreads.length} more threads and ${moreMemory.length} more memory`
      })
    }
    const drawn: DrawnDevice = {
      device: entry.device,
      colorScheme: colorSchemeAt(yield* Random.next),
      fieldTrials: fieldTrialsAt(yield* Random.next)
    }
    return drawn
  }
)

/**
 * A Session's Persona: its drawn device, with what a Windows device's Windows
 * installs in `windowsLocale`, and the drawn color scheme, which a Linux
 * device keeps light (`PersonaLibrary.complete`). Fails when `windowsLocale`
 * is not a language tag.
 */
export const personaOf = Effect.fn("PersonaSelection.personaOf")(
  function*(drawn: DrawnDevice, windowsLocale: string) {
    const persona = complete(drawn.device, windowsLocale, drawn.colorScheme, drawn.fieldTrials)
    if (persona === undefined) {
      return yield* new PersonaUnavailable({
        reason: `the Windows locale ${JSON.stringify(windowsLocale)} is not a language tag`
      })
    }
    return persona
  }
)
