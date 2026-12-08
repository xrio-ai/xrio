// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { serve } from "../persona/Site.ts"
import { launch } from "./Launch.ts"
import { buildPersonaSkip, personasHere, withoutPersonas } from "./Skips.ts"

const availabilitySchema = Schema.Tuple([Schema.Boolean, Schema.Boolean, Schema.Boolean])

const readAvailability = Effect.fn("SessionAdmission.readAvailability")(function*(page: Page.Page) {
  const result = yield* page.send("Runtime.evaluate", {
    expression:
      "[Boolean(document.createElement('canvas').getContext('webgl')), Boolean(document.createElement('canvas').getContext('webgl2')), typeof speechSynthesis === 'object']",
    returnByValue: true
  })
  assert.isUndefined(result.exceptionDetails)
  return yield* Schema.decodeUnknownEffect(availabilitySchema)(result.result.value)
})

layer(NodeServices.layer, { excludeTestServices: true })("Session admission", (it) => {
  for (
    const { name, switches, reason, expected } of [
      {
        name: "disabled 3D APIs",
        switches: ["--disable-3d-apis"],
        reason: "graphics: the launch disables WebGL required by the Persona",
        expected: [false, false, true]
      },
      {
        name: "disabled WebGL",
        switches: ["--disable-webgl"],
        reason: "graphics: the launch disables WebGL required by the Persona",
        expected: [false, false, true]
      },
      {
        name: "disabled WebGL 2",
        switches: ["--disable-webgl2"],
        reason: "graphics: the launch disables WebGL 2 required by the Persona",
        expected: [true, false, true]
      },
      {
        name: "disabled speech APIs",
        switches: ["--disable-speech-api"],
        reason: "speech: the launch disables the Persona's speech synthesis API",
        expected: [true, true, false]
      },
      {
        name: "speech synthesis disabled before another feature switch",
        switches: [
          "--disable-blink-features=ScriptedSpeechSynthesis",
          "--disable-blink-features=ScriptedSpeechRecognition"
        ],
        reason: "speech: the launch disables the Persona's speech synthesis API",
        expected: [true, true, false]
      },
      {
        name: "disabled speech synthesis",
        switches: ["--disable-blink-features=ScriptedSpeechSynthesis"],
        reason: "speech: the launch disables the Persona's speech synthesis API",
        expected: [true, true, false]
      },
      {
        name: "speech synthesis disabled among other features",
        switches: [
          "--disable-blink-features=NavigatorContentUtils, ScriptedSpeechSynthesis ,ScriptedSpeechRecognition"
        ],
        reason: "speech: the launch disables the Persona's speech synthesis API",
        expected: [true, true, false]
      },
      {
        name: "speech synthesis both enabled and disabled",
        switches: [
          "--enable-blink-features=ScriptedSpeechSynthesis",
          "--disable-blink-features=ScriptedSpeechSynthesis"
        ],
        reason: "speech: the launch disables the Persona's speech synthesis API",
        expected: [true, true, false]
      }
    ] as const
  ) {
    it.effect(`refuses ${name} before allocation and leaves ordinary contexts usable`, (test) =>
      Effect.gen(function*() {
        const noPersona = yield* buildPersonaSkip
        test.skip(noPersona !== undefined, noPersona)
        const connection = yield* launch(switches)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const ordinary = yield* BrowserContext.make(connection)
        const page = yield* Page.open(ordinary)
        const site = yield* serve()
        yield* Page.navigate(page, new URL("/plain", site.url).href, { maxWait: "15 seconds" })
        assert.deepStrictEqual(yield* readAvailability(page), expected)
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", {
          persona: windowsSession(product.slice(product.indexOf("/") + 1)).persona
        }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
        assert.deepStrictEqual(yield* readAvailability(page), expected)
        const document = yield* page.send("DOM.getDocument", {})
        assert.strictEqual(document.root.nodeName, "#document")
        const another = yield* BrowserContext.make(connection)
        assert.notStrictEqual(another.id, ordinary.id)
      }).pipe(Effect.scoped))
  }

  for (
    const { name, switches } of [
      {
        name: "an unrelated speech feature is disabled",
        switches: ["--disable-blink-features=ScriptedSpeechRecognition"]
      },
      { name: "an unforwarded speech switch is present", switches: ["--disable-speech-synthesis-api"] },
      {
        name: "Blink explicitly re-enables speech synthesis",
        switches: ["--disable-speech-api", "--enable-blink-features=ScriptedSpeechSynthesis"]
      }
    ]
  ) {
    it.effect(`accepts a Persona when ${name}`, (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch(switches)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const ordinary = yield* BrowserContext.make(connection)
        const page = yield* Page.open(ordinary)
        const site = yield* serve()
        yield* Page.navigate(page, new URL("/plain", site.url).href, { maxWait: "15 seconds" })
        assert.deepStrictEqual(yield* readAvailability(page), [true, true, true])
        const context = yield* BrowserContext.make(connection, {
          session: windowsSession(product.slice(product.indexOf("/") + 1))
        })
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.include(browserContextIds, context.id)
      }).pipe(Effect.scoped))
  }
})
