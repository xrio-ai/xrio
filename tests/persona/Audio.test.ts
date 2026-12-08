// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { windowsSound } from "./Measured.ts"
import { linuxSound } from "./MeasuredLinux.ts"
import { audioSessionsFor, linuxSessionsFor, readEachSession, readSound } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

type Audio = BrowserContext.SessionSettings["persona"]["audio"]

const hints = ["interactive", "balanced", "playback"] as const

/**
 * Chrome on Windows sizes each latency hint's buffer from the device's
 * engine period: interactive and balanced use the period itself, and
 * playback rounds 20 ms up to whole periods. `baseLatency` is that buffer,
 * at least one 128-frame render quantum, in seconds.
 */
const windowsBaseLatency = (audio: Audio, hint: (typeof hints)[number]) => {
  const frames = hint === "playback"
    ? Math.max(audio.periodFrames, Math.ceil(2 * audio.sampleRate / 100 / audio.periodFrames) * audio.periodFrames)
    : audio.periodFrames
  return Math.max(frames, 128) / audio.sampleRate
}

// Without microphone permission, pages read the output latency rounded to 8 ms.
const pageOutputLatency = (milliseconds: number) => Math.round(milliseconds / 1000 / 0.008) * 0.008

/** Reads every audio Session's sound at once, so a value that leaks from one Session into another shows. */
const readAudioSessions = readEachSession(audioSessionsFor, readSound)

layer(NodeServices.layer, { excludeTestServices: true })("Audio", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("audio"))

  run("every window's audio contexts report its own Session's output device", () =>
    Effect.gen(function*() {
      const { results } = yield* readAudioSessions
      for (const { session, report } of results) {
        const { audio } = session.persona
        for (const scope of windowScopes) {
          for (const hint of hints) {
            const where = `${session.persona.id} ${scope} ${hint}`
            const context = report[scope].contexts[hint]
            assert.strictEqual(context?.sampleRate, audio.sampleRate, where)
            assert.strictEqual(context?.maxChannelCount, audio.maxChannelCount, where)
            assert.strictEqual(context?.baseLatency, windowsBaseLatency(audio, hint), where)
          }
          // A context created with its own sample rate keeps it, whatever the device's.
          for (const sampleRate of [44100, 96000]) {
            const context = report[scope].contexts[`rate ${sampleRate}`]
            assert.strictEqual(context?.sampleRate, sampleRate, `${session.persona.id} ${scope} rate ${sampleRate}`)
            assert.strictEqual(
              context?.maxChannelCount,
              audio.maxChannelCount,
              `${session.persona.id} ${scope} rate ${sampleRate}`
            )
          }
        }
      }
    }).pipe(Effect.scoped))

  run(
    "a running audio context reports its Session's output latency for its hint, and a suspended one none",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readAudioSessions
        for (const { session, report } of results) {
          const { audio } = session.persona
          // Only the page has the gesture that lets its contexts run.
          for (const hint of hints) {
            const where = `${session.persona.id} ${hint}`
            assert.strictEqual(report.page.contexts[hint]?.state, "running", where)
            assert.strictEqual(
              report.page.contexts[hint]?.outputLatency,
              pageOutputLatency(audio.outputLatencyMs[hint]),
              where
            )
            assert.strictEqual(report.frame.contexts[hint]?.state, "suspended", `${where} frame`)
            assert.strictEqual(report.frame.contexts[hint]?.outputLatency, 0, `${where} frame`)
          }
        }
      }).pipe(Effect.scoped)
  )

  run("a Windows Session renders audio offline exactly as Chrome on Windows does", () =>
    Effect.gen(function*() {
      const { results } = yield* readAudioSessions
      for (const { session, report } of results) {
        const { operatingSystem } = session.persona
        // Measured on an x86 CPU with AVX and FMA, which the rendering depends on.
        if (operatingSystem.name !== "windows" || operatingSystem.architecture !== "x86") continue
        for (const scope of windowScopes) {
          assert.deepStrictEqual(report[scope].offline, windowsSound.offline, `${session.persona.id} ${scope}`)
        }
      }
    }).pipe(Effect.scoped))

  it.effect.skipIf(!implemented.has("linuxAudio"))(
    "a Linux Session's audio is its device on PipeWire, with Chrome on Linux's buffers and offline rendering",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readEachSession(linuxSessionsFor, readSound)
        for (const { session, report } of results) {
          const { audio } = session.persona
          for (const scope of windowScopes) {
            for (const hint of hints) {
              const where = `${session.persona.id} ${scope} ${hint}`
              const context = report[scope].contexts[hint]
              assert.strictEqual(context?.sampleRate, audio.sampleRate, where)
              assert.strictEqual(context?.maxChannelCount, audio.maxChannelCount, where)
              assert.strictEqual(context?.baseLatency, linuxSound.baseLatency[hint], where)
            }
            // A context created with its own sample rate keeps it, and its buffer.
            for (const sampleRate of [44100, 96000] as const) {
              const where = `${session.persona.id} ${scope} rate ${sampleRate}`
              const context = report[scope].contexts[`rate ${sampleRate}`]
              assert.strictEqual(context?.sampleRate, sampleRate, where)
              assert.strictEqual(context?.maxChannelCount, audio.maxChannelCount, where)
              assert.strictEqual(context?.baseLatency, linuxSound.baseLatency[`rate ${sampleRate}`], where)
            }
            assert.deepInclude(report[scope].offline, linuxSound.offline, `${session.persona.id} ${scope} offline`)
          }
          // Only the page has the gesture that lets its contexts run.
          for (const hint of hints) {
            const where = `${session.persona.id} ${hint}`
            assert.strictEqual(report.page.contexts[hint]?.state, "running", where)
            assert.strictEqual(
              report.page.contexts[hint]?.outputLatency,
              pageOutputLatency(audio.outputLatencyMs[hint]),
              where
            )
            assert.strictEqual(report.frame.contexts[hint]?.outputLatency, 0, `${where} frame`)
          }
        }
      }).pipe(Effect.scoped)
  )
})
