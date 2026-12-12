// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach } from "vitest"

export { personasHere, withoutPersonas } from "@xrio-dev/engine/test/Presenting"
// A case that asks for a Session with a Persona and expects any answer but
// the build's refusal of every Persona reads `buildPersonaSkip` first, and
// skips with that refusal as its note on a build that gives it where
// Personas are not expected (`PersonaSkips.ts`).
export { buildPersonaSkip } from "../PersonaSkips.ts"

// The conditions under which a parity case does not hold on the system it
// runs on, each with the reason its skip prints: a case skips by one of them
// in its body, by Vitest's own `test.skip(condition, note)`, or every case of
// a block where all of them do (`skipAllUnless`).

/** Whether this is Linux, whose own facilities some cases read. */
export const onLinux = process.platform === "linux"

/** Whether this is macOS, whose own facilities some cases read. */
export const onMac = process.platform === "darwin"

/** Why a case that reads the browser's seccomp-BPF filter skips off Linux. */
export const withoutSeccomp = "the system call filter this case reads, seccomp-BPF, is Linux's"

/** Why a case that reads macOS's sandbox skips elsewhere. */
export const withoutSeatbelt =
  "the sandbox this case reads, Seatbelt, is macOS's; other systems' sandboxes have cases of their own"

/** Why a case that starts PulseAudio and the host's speech service skips off Linux. */
export const withoutHostSpeech =
  "the host's audio and speech services this case starts, PulseAudio among them, are Linux's"

/**
 * Why a case that trusts a local certificate authority skips off Linux: it
 * trusts it through an NSS store the browser alone reads (`Trust.ts`), and
 * elsewhere that trust would be the system's, a setting of the machine that
 * no test changes.
 */
export const withoutTrustStore =
  "a local certificate authority is trusted through an NSS store on Linux alone; elsewhere the trust is the machine's, which no test changes"

/**
 * Why a case that sets the browser's language through `LANG` and `LC_ALL`
 * skips off Linux: the browser takes its interface language from them on
 * Linux, and on macOS from the user's language settings, which no test changes.
 */
export const withoutLangLocale =
  "the browser takes its interface language from LANG and LC_ALL on Linux alone; on macOS it takes the user's language settings, which no test changes"

/**
 * Why a case that gives the browser a system proxy setting skips off Linux:
 * it gives it through a KDE desktop's settings in its own home directory,
 * which Chromium reads on Linux alone; elsewhere the setting is the
 * machine's, which no test changes.
 */
export const withoutDesktopProxySetting =
  "the system proxy setting this case gives the browser, a KDE desktop's kioslaverc, is read on Linux alone; elsewhere the setting is the machine's, which no test changes"

/** Why a case that times the GPU process's SwiftShader routines skips where it runs another GL. */
export const withoutSwiftShader = "the GPU process here does not run SwiftShader, whose routines this case times"

/** Why a case that times ANGLE's Metal shader libraries skips where the GPU process runs another GL. */
export const withoutMetal = "the GPU process here does not run ANGLE on Metal, whose shader libraries this case times"

/** Why a case of ANGLE's Direct3D 11 backend's shaders skips where the GPU process runs another. */
export const withoutDirect3D11 =
  "the GPU process here does not run ANGLE on Direct3D 11, whose blitter's shaders and cache partitions these cases read"

/**
 * Whether the browser here takes its default time zone from the `TZ`
 * variable, as on Linux and macOS. ICU gives the browser its default zone,
 * and on Windows `uprv_tzname` returns the system's,
 * `uprv_detectWindowsTimeZone()`, and reads `TZ` only on other systems
 * (`third_party/icu/source/common/putil.cpp`, at the revision Chromium 156's
 * DEPS pins). On a hosted Windows runner whose zone is UTC, a browser started
 * with `TZ=America/New_York` read UTC.
 */
export const withTzVariable = process.platform !== "win32"

/** Why a case that sets the browser's own time zone by `TZ` skips where the browser does not read it. */
export const withoutTzVariable =
  "on Windows, ICU gives the browser the system's time zone and never reads the TZ variable"

/**
 * Why a case of the machine's voices skips on Linux: a Session without a
 * Persona lists only those of a build that applies no Persona, and on Linux
 * lists none, as Chrome there does without the speech service the Engine
 * never gives it.
 */
export const withoutMachineVoices =
  "a Linux build applies Personas, and there a Session without one lists no voice, as Chrome does without a speech service"

/**
 * Skips every case of the block it is called in, with `reason`, unless
 * `condition` holds. Called first in the block, before its cases.
 */
export const skipAllUnless = (condition: boolean, reason: string): void => {
  if (!condition) beforeEach((test) => test.skip(reason))
}
