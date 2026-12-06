// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import type { Persona } from "xrio-contract"
import { windowsSession } from "../persona/Sessions.ts"
import { serve } from "../persona/Site.ts"
import { launch } from "./Launch.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const availabilitySchema = Schema.Struct({
  fontAccess: Schema.Boolean,
  cpuPerformance: Schema.NullOr(Schema.Number),
  userAgentPlatform: Schema.String,
  hevcSupport: Schema.String
})
const personaValuesSchema = Schema.Struct({
  cpuPerformance: Schema.NullOr(Schema.Number),
  fontNames: Schema.Array(Schema.String)
})
const readPersonaValues = Effect.fn("SessionFeatureAdmission.readPersonaValues")(function*(page: Page.Page) {
  const result = yield* page.send("Runtime.evaluate", {
    expression: `queryLocalFonts().then((fonts) => ({
      cpuPerformance: navigator.cpuPerformance ?? null,
      fontNames: fonts.map(({ postscriptName }) => postscriptName)
    }))`,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  })
  assert.isUndefined(result.exceptionDetails)
  return yield* Schema.decodeUnknownEffect(personaValuesSchema)(result.result.value)
})
const readAvailability = Effect.fn("SessionFeatureAdmission.readAvailability")(function*(page: Page.Page) {
  const result = yield* page.send("Runtime.evaluate", {
    expression: `({
      fontAccess: typeof queryLocalFonts === "function",
      cpuPerformance: navigator.cpuPerformance ?? null,
      userAgentPlatform: navigator.userAgentData?.platform ?? "",
      hevcSupport: document.createElement("video").canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"')
    })`,
    returnByValue: true
  })
  assert.isUndefined(result.exceptionDetails)
  return yield* Schema.decodeUnknownEffect(availabilitySchema)(result.result.value)
})

layer(NodeServices.layer, { excludeTestServices: true })("Session feature admission", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  for (
    const { name, switches, disabledFeatures, fontAccess, cpuPerformance, reason, omitCpuPerformance } of [
      {
        name: "Blink disables font access",
        switches: ["--disable-blink-features=FontAccess"],
        disabledFeatures: [],
        fontAccess: false,
        cpuPerformance: true,
        reason: "fonts: the launch disables the local font access API",
        omitCpuPerformance: false
      },
      {
        name: "the base feature disables font access",
        switches: [],
        disabledFeatures: ["FontAccess"],
        fontAccess: false,
        cpuPerformance: true,
        reason: "fonts: the launch disables the local font access API",
        omitCpuPerformance: false
      },
      {
        name: "an earlier Blink switch disables font access",
        switches: ["--disable-blink-features=FontAccess", "--disable-blink-features=ScriptedSpeechRecognition"],
        disabledFeatures: [],
        fontAccess: false,
        cpuPerformance: true,
        reason: "fonts: the launch disables the local font access API",
        omitCpuPerformance: false
      },
      {
        name: "the base feature disables the CPU API",
        switches: [],
        disabledFeatures: ["CpuPerformance"],
        fontAccess: true,
        cpuPerformance: false,
        reason: "hardware/cpuPerformance: conflicts with the disabled native API",
        omitCpuPerformance: false
      },
      {
        name: "Blink re-enables font access while its browser feature is disabled",
        switches: ["--enable-blink-features=FontAccess"],
        disabledFeatures: ["FontAccess"],
        fontAccess: true,
        cpuPerformance: true,
        reason: "fonts: the launch disables the local font access API",
        omitCpuPerformance: false
      },
      {
        name: "Blink re-enables the CPU API",
        switches: ["--enable-blink-features=CpuPerformance"],
        disabledFeatures: ["CpuPerformance"],
        fontAccess: true,
        cpuPerformance: true,
        reason: null,
        omitCpuPerformance: false
      },
      {
        name: "the disabled CPU API is not claimed",
        switches: [],
        disabledFeatures: ["CpuPerformance"],
        fontAccess: true,
        cpuPerformance: false,
        reason: null,
        omitCpuPerformance: true
      },
      {
        name: "Blink disables the UserAgentClientHint name",
        switches: ["--disable-blink-features=UserAgentClientHint"],
        disabledFeatures: [],
        fontAccess: true,
        cpuPerformance: true,
        reason: null,
        omitCpuPerformance: false
      },
      {
        name: "the host platform HEVC decoder is disabled",
        switches: [],
        disabledFeatures: ["PlatformHEVCDecoderSupport"],
        fontAccess: true,
        cpuPerformance: true,
        reason: null,
        omitCpuPerformance: false
      },
      {
        name: "font access appears in both Blink lists",
        switches: ["--enable-blink-features=FontAccess", "--disable-blink-features=FontAccess"],
        disabledFeatures: [],
        fontAccess: false,
        cpuPerformance: true,
        reason: "fonts: the launch disables the local font access API",
        omitCpuPerformance: false
      }
    ] as const
  ) {
    it.effect(`${reason === null ? "accepts" : "refuses"} a Persona when ${name}`, () =>
      Effect.gen(function*() {
        const connection = yield* launch(switches, undefined, {}, {
          ...Browser.requestSettings,
          disabledFeatures: [...Browser.requestSettings.disabledFeatures, ...disabledFeatures]
        })
        const { product } = yield* connection.send("Browser.getVersion", {})
        const session = windowsSession(product.slice(product.indexOf("/") + 1))
        const { concurrency, deviceMemory } = session.persona.hardware
        const ordinary = yield* BrowserContext.make(connection)
        const page = yield* Page.open(ordinary)
        const site = yield* serve()
        yield* Page.navigate(page, new URL("/plain", site.url).href, { maxWait: "15 seconds" })
        const native = yield* readAvailability(page)
        assert.strictEqual(native.fontAccess, fontAccess)
        assert.strictEqual(native.cpuPerformance !== null, cpuPerformance)
        assert.strictEqual(native.userAgentPlatform, "Linux")
        const persona: Persona = omitCpuPerformance
          ? { ...session.persona, hardware: { concurrency, deviceMemory } }
          : {
            ...session.persona,
            hardware: { ...session.persona.hardware, cpuPerformance: native.cpuPerformance === 2 ? 3 : 2 }
          }
        const before = yield* connection.send("Target.getBrowserContexts", {})
        if (reason !== null) {
          const error = yield* connection.send("Xrio.createSessionContext", { persona }).pipe(Effect.flip)
          assert.strictEqual(error.message, reason)
          assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
        } else {
          const context = yield* BrowserContext.make(connection, { session: { ...session, persona } })
          const assigned = yield* Page.open(context)
          yield* Page.navigate(assigned, new URL("/plain", site.url).href, { maxWait: "15 seconds" })
          const values = yield* readAvailability(assigned)
          assert.isTrue(values.fontAccess)
          assert.strictEqual(values.cpuPerformance, persona.hardware.cpuPerformance ?? null)
          assert.strictEqual(values.userAgentPlatform, "Windows")
          assert.strictEqual(values.hevcSupport, "probably")
          yield* connection.send("Browser.grantPermissions", {
            origin: new URL(site.url).origin,
            permissions: ["localFonts"],
            browserContextId: context.id
          })
          const applied = yield* readPersonaValues(assigned)
          assert.strictEqual(applied.cpuPerformance, persona.hardware.cpuPerformance ?? null)
          if (!omitCpuPerformance) assert.notStrictEqual(applied.cpuPerformance, native.cpuPerformance)
          assert.lengthOf(applied.fontNames, 252)
          assert.include(applied.fontNames, "Arial-BoldItalicMT")
          assert.include(applied.fontNames, "Segoe-UI-Variable-Display-Semilight")
        }
        assert.deepStrictEqual(yield* readAvailability(page), native)
      }).pipe(Effect.scoped))
  }
})
