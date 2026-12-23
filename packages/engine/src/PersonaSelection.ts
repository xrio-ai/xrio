// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Random, Schema } from "effect"
import type { Persona, PersonaOs } from "xrio-contract"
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

const osNames: Record<PersonaOs, string> = { windows: "Windows", macos: "macOS", linux: "Linux" }

const ofOs = (entries: ReadonlyArray<Entry>, os: PersonaOs) =>
  entries.filter((entry) => entry.device.operatingSystem.name === os)

/** A count with its noun, as "1 CPU thread" or "4 CPU threads". */
const threadsText = (threads: number) => `${threads} CPU ${threads === 1 ? "thread" : "threads"}`

/** The least a device of `entries` asks of a machine in each way, or none for no entries. */
const leastOf = (entries: ReadonlyArray<Entry>) =>
  entries.length === 0 ? undefined : {
    threads: Math.min(...entries.map((entry) => entry.device.hardware.concurrency)),
    memory: Math.min(...entries.map(memoryOf))
  }

/**
 * The physical memory, in GiB, that Chrome rounds to `bucket` or more
 * (`memoryBucket`): more than three quarters of it, since the bucket is the
 * nearer power of two, the lower one on a tie.
 */
const memoryForBucket = (bucket: number) => (bucket * 3) / 4

/**
 * What of `host` falls short of every device of `entries`: its processor
 * architecture where no device has it, else its threads or its memory, or
 * both, where each is below the least a device asks; or, where a device asks
 * less of each but none asks less of both at once, its threads and memory
 * together. The memory a host's bucket stands for is at most one and a half
 * times the bucket (`memoryForBucket`).
 */
const shortOf = (entries: ReadonlyArray<Entry>, host: Host): string => {
  const least = leastOf(entries.filter((entry) => entry.device.operatingSystem.architecture === host.architecture))
  if (least === undefined) return `${host.architecture === "arm" ? "Arm" : "x86"} processor`
  const memory = `${host.memory * 1.5} GiB of memory or less`
  const threadsShort = host.threads < least.threads
  const memoryShort = Number.isFinite(least.memory) && host.memory < least.memory
  if (threadsShort && memoryShort) return `${threadsText(host.threads)} and ${memory}`
  if (memoryShort) return memory
  return threadsShort ? threadsText(host.threads) : `${threadsText(host.threads)} and memory together`
}

/** What a device of `entries` asks of a machine at least, as "at least 8 CPU threads and more than 6 GiB of memory". */
const needsOf = (entries: ReadonlyArray<Entry>, host: Host) => {
  const least = leastOf(entries.filter((entry) => entry.device.operatingSystem.architecture === host.architecture)) ??
    leastOf(entries)
  if (least === undefined) return "a device"
  const memory = Number.isFinite(least.memory) ? ` and more than ${memoryForBucket(least.memory)} GiB of memory` : ""
  return `at least ${threadsText(least.threads)}${memory}`
}

/**
 * Why no device of `os` in `library` fits `host`, as a clause: what of the
 * machine falls short, and what that system's devices ask of it at least.
 */
const osTooLarge = (library: ReadonlyArray<Entry>, os: PersonaOs, host: Host) => {
  const devices = ofOs(library, os)
  return `no ${osNames[os]} device in the Persona library fits this machine's ${shortOf(devices, host)}, and ` +
    `${osNames[os]} needs ${needsOf(devices, host)}`
}

/**
 * Why no device in `library` fits `host`, as a clause for a person: what of
 * the machine falls short, what a Session asks of it at least, what Windows
 * asks where it asks more, and the ways out.
 */
const noDeviceFits = (library: ReadonlyArray<Entry>, host: Host) => {
  const windows = ofOs(library, "windows")
  const windowsNeeds = needsOf(windows, host)
  const needs = needsOf(library, host)
  const forWindows = windows.length === 0 || windowsNeeds === needs ? "" : `, and Windows, the default, ${windowsNeeds}`
  const least = leastOf(library.filter((entry) => entry.device.operatingSystem.architecture === host.architecture))
  const threadsShort = least !== undefined && host.threads < least.threads
  const memoryShort = least !== undefined && Number.isFinite(least.memory) && host.memory < least.memory
  const waysOut = least === undefined
    ? "Run Xrio on an x86 machine"
    : threadsShort && memoryShort
    ? "Run Xrio on a machine with more CPU threads and memory"
    : memoryShort
    ? "Run Xrio on a machine with more memory: a container's memory limit is not what counts, the machine's memory is"
    : "Give Xrio more CPU threads, as by raising its container's CPU limit, or run it on a larger machine"
  return `no device in the Persona library fits this machine's ${shortOf(library, host)}: a Session needs ${needs}` +
    `${forWindows}. ${waysOut}`
}

/**
 * What a Session on `host` draws its device among, for `os`, the operating
 * system asked for, or, where none was (`asked` false), the default:
 *
 * - `Fits`: the devices of the system it presents that the host can back.
 *   For the default, that is `os` where any fits; where the default is
 *   Windows and no Windows device fits, but a Linux one does, it is Linux,
 *   with `fallback`, the warning that says why, rather than no Session.
 * - `OsTooLarge`: an operating system asked for, no device of which fits,
 *   though another system's does: presenting another than asked for is no
 *   answer to the request.
 * - `NothingFits`: no device of any system fits.
 *
 * Each reason says what of the machine falls short and what is needed.
 */
export type SessionDevices =
  | {
    readonly _tag: "Fits"
    readonly os: PersonaOs
    readonly entries: ReadonlyArray<Entry>
    readonly fallback: string | undefined
  }
  | { readonly _tag: "OsTooLarge"; readonly reason: string }
  | { readonly _tag: "NothingFits"; readonly reason: string }

/** What a Session on `host` draws its device among from `library` (`SessionDevices`). */
export const sessionDevices = (
  library: ReadonlyArray<Entry>,
  os: PersonaOs,
  asked: boolean,
  host: Host
): SessionDevices => {
  const fitting = eligible(ofOs(library, os), host)
  if (fitting.length > 0) return { _tag: "Fits", os, entries: fitting, fallback: undefined }
  const linux = eligible(ofOs(library, "linux"), host)
  if (!asked && os === "windows" && linux.length > 0) {
    return {
      _tag: "Fits",
      os: "linux",
      entries: linux,
      fallback: `Sessions present Linux rather than Windows, the default: ${osTooLarge(library, "windows", host)}.`
    }
  }
  return eligible(library, host).length > 0
    ? { _tag: "OsTooLarge", reason: osTooLarge(library, os, host) }
    : { _tag: "NothingFits", reason: noDeviceFits(library, host) }
}

/**
 * The operating system a Session presents where none is asked for, on a
 * `machine` whose browser presents Personas of `oses`: Windows where there
 * are Windows Personas, and otherwise the machine's own.
 */
export const defaultOs = (oses: ReadonlyArray<PersonaOs>, machine: PersonaOs): PersonaOs =>
  oses.includes("windows") ? "windows" : machine

/**
 * The warning a person running Sessions on `host` from `library` needs
 * before the first: that Sessions without an operating system asked for
 * present Linux rather than Windows, the default (`defaultOs`), or that no
 * Session can start, and why; none where the default fits. Linux is the one
 * system whose browser presents Personas.
 */
export const machineWarning = (library: ReadonlyArray<Entry>, host: Host): string | undefined => {
  const oses = library.map((entry) => entry.device.operatingSystem.name)
  const devices = sessionDevices(library, defaultOs(oses, "linux"), false, host)
  return devices._tag === "Fits"
    ? devices.fallback
    : `No Session can start: ${devices.reason}.`
}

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
      return yield* new PersonaUnavailable({ reason: noDeviceFits(entries, host) })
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
