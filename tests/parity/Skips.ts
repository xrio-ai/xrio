// SPDX-License-Identifier: AGPL-3.0-only
import { SessionPool } from "@xrio-dev/engine"
import { beforeEach } from "vitest"

// The conditions under which a parity case does not hold on the system it
// runs on, each with the reason its skip prints: a case skips by one of them
// in its body (`skipUnless`), or every case of a block where all of them do
// (`skipAllUnless`).

/** A case's own context, as far as its skip goes. */
interface Skippable {
  readonly skip: (note?: string) => void
}

/**
 * Whether a Session here can carry a Persona: where the Engine presents
 * Personas (`SessionPool.presentsPersonasOn`). Elsewhere, as on macOS, it
 * presents the machine, and Xrio Browser refuses a Persona by name.
 */
export const personasHere = SessionPool.presentsPersonasOn(process.platform)

/** Whether this is Linux, whose own facilities some cases read. */
export const onLinux = process.platform === "linux"

/** Why a case that makes a Session with a Persona skips (`personasHere`). */
export const withoutPersonas = "the Engine presents this machine, so its Sessions carry no Persona"

/** Why a case that reads the browser's seccomp-BPF filter skips off Linux. */
export const withoutSeccomp = "the system call filter this case reads, seccomp-BPF, is Linux's"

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

/** Why a case that times the GPU process's SwiftShader routines skips where it runs another GL. */
export const withoutSwiftShader = "the GPU process here does not run SwiftShader, whose routines this case times"

/** Skips the case whose context is `test`, with `reason`, unless `condition` holds. */
export const skipUnless = (test: Skippable, condition: boolean, reason: string): void => {
  if (!condition) test.skip(reason)
}

/**
 * Skips every case of the block it is called in, with `reason`, unless
 * `condition` holds. Called first in the block, before its cases.
 */
export const skipAllUnless = (condition: boolean, reason: string): void => {
  if (!condition) beforeEach((test) => test.skip(reason))
}
