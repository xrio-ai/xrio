// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Persona } from "@xrio/contract"
import { Effect } from "effect"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import { makeFakeBrowser } from "./FakeBrowser.ts"

const persona: Persona = {
  schemaVersion: 1,
  id: "context-test",
  browserVersion: "156.0.8078.80",
  operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: false },
  hardware: { concurrency: 8, deviceMemory: 8 },
  display: {
    width: 1920,
    height: 1080,
    availableWidth: 1920,
    availableHeight: 1040,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 1,
    availableLeft: 0,
    availableTop: 0,
    colorGamut: "srgb",
    highDynamicRange: false
  },
  input: { maxTouchPoints: 0, pointer: "fine", hover: true },
  window: { state: "maximized", bookmarksBar: false },
  preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false },
  fonts: { packs: ["japanese"], extraFamilies: ["Century Gothic", "MingLiU_HKSCS-ExtB"] },
  graphics: {
    gpu: { vendorId: 0x8086, deviceId: 0x4688, description: "Intel(R) UHD Graphics" },
    webgl: { maxSamples: 8 },
    webgpu: {
      subgroupMinSize: 8,
      subgroupMaxSize: 16,
      optionalFeatures: [
        "timestamp-query",
        "shader-f16",
        "subgroups",
        "subgroup-size-control",
        "bgra8unorm-storage",
        "texture-formats-tier2"
      ]
    }
  },
  audio: {
    sampleRate: 48000,
    maxChannelCount: 2,
    periodFrames: 480,
    outputLatencyMs: { interactive: 48, balanced: 40, playback: 48 }
  },
  speech: {
    voices: [
      { name: "Microsoft David - English (United States)", lang: "en-US" },
      { name: "Microsoft Mark - English (United States)", lang: "en-US" },
      { name: "Microsoft Zira - English (United States)", lang: "en-US" }
    ]
  },
  fieldTrials: { unloadBucket: 2, unloadRolloutPercent: 80 },
  mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
  media: {
    videoDecoders: [
      { profile: "h264", maxResolution: "4096x4096", portrait: false },
      { profile: "vp9Profile0", maxResolution: "16384x16384", portrait: false },
      { profile: "vp9Profile2", maxResolution: "16384x16384", portrait: false },
      { profile: "av1Main", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain10", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcRangeExtensions", maxResolution: "16384x16384", portrait: false }
    ],
    videoEncoders: []
  }
}

const answerContexts = (command: { readonly method: string }) =>
  command.method.endsWith("Context") ? { result: { browserContextId: "c1" } } : { result: {} }

describe("BrowserContext", () => {
  it.effect("creates the context any Chrome creates when there is no Session to apply", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, { proxyServer: "http://127.0.0.1:8080" })
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Target.createBrowserContext")
      assert.deepStrictEqual(sent.params, { proxyServer: "http://127.0.0.1:8080", proxyBypassList: "<-loopback>" })
      assert.strictEqual(context.id, "c1")
    }).pipe(Effect.scoped))

  it.effect("creates a Session's context with its Persona, timezone and languages in one command", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, {
        proxyServer: "http://127.0.0.1:8080",
        session: { persona, timezone: "Europe/Berlin", languages: ["de-DE", "de", "en"] }
      })
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Xrio.createSessionContext")
      assert.deepStrictEqual(sent.params, {
        persona,
        proxyServer: "http://127.0.0.1:8080",
        proxyBypassList: "<-loopback>",
        timezone: "Europe/Berlin",
        languages: ["de-DE", "de", "en"]
      })
      assert.strictEqual(context.id, "c1")
    }).pipe(Effect.scoped))

  it.effect("says whether a Session's proxy carries UDP, either way", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      for (const proxyCarriesUdp of [true, false]) {
        yield* BrowserContext.make(connection, {
          proxyServer: "http://127.0.0.1:8080",
          session: { persona, proxyCarriesUdp }
        })
        const sent = yield* browser.nextSent
        assert.deepStrictEqual(sent.params, {
          persona,
          proxyServer: "http://127.0.0.1:8080",
          proxyBypassList: "<-loopback>",
          proxyCarriesUdp
        })
      }
    }).pipe(Effect.scoped))

  it.effect("sends only the Session settings it has", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, { session: { persona } })
      const sent = yield* browser.nextSent
      assert.deepStrictEqual(sent.params, { persona })
    }).pipe(Effect.scoped))

  it.effect("disposes of a Session's context when its scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, { session: { persona } }).pipe(Effect.scoped)
      const disposed = yield* browser.waitFor("Target.disposeBrowserContext")
      assert.deepStrictEqual(disposed.params, { browserContextId: "c1" })
    }).pipe(Effect.scoped))

  it.effect("tells the browser whether a context's navigations ignore Early Hints, either way", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, { session: { persona } })
      yield* browser.nextSent
      for (const ignored of [true, false]) {
        yield* BrowserContext.setEarlyHintsIgnored(context, ignored)
        const sent = yield* browser.nextSent
        assert.strictEqual(sent.method, "Xrio.setEarlyHintsIgnored")
        assert.deepStrictEqual(sent.params, { browserContextId: "c1", ignored })
      }
    }).pipe(Effect.scoped))

  it.effect("fails with the browser's refusal and creates no context", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Xrio.createSessionContext"
          ? { error: { code: -32602, message: "$/hardware/concurrency: The number is below its minimum" } }
          : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      const error = yield* BrowserContext.make(connection, { session: { persona } }).pipe(Effect.scoped, Effect.flip)
      assert.include(error.message, "$/hardware/concurrency")
    }).pipe(Effect.scoped))
})
