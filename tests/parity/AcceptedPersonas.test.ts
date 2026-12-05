// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import type { Persona } from "xrio-contract"
import { windowsSession } from "../persona/Sessions.ts"
import { launch } from "./Launch.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const acceptedPersonas: ReadonlyArray<{
  readonly name: string
  readonly switches?: ReadonlyArray<string>
  readonly input: (persona: Persona) => Persona
}> = [
  {
    name: "16 WebGL samples",
    input: (persona) => ({ ...persona, graphics: { ...persona.graphics, webgl: { maxSamples: 16 } } })
  },
  {
    name: "Japanese fonts and an extra family",
    input: (persona) => ({ ...persona, fonts: { packs: ["japanese"], extraFamilies: ["Century Gothic"] } })
  },
  {
    name: "an H.264 hardware encoder range",
    input: (persona) => ({
      ...persona,
      media: {
        ...persona.media,
        videoEncoders: [{ profile: "h264High", maxWidth: 4096, maxHeight: 2304, maxFramerate: 60 }]
      }
    })
  },
  {
    name: "automatic touch detection",
    switches: ["--touch-events=auto"],
    input: (persona) => persona
  }
]

layer(NodeServices.layer, { excludeTestServices: true })("Accepted Personas", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  for (const { name, switches, input } of acceptedPersonas) {
    it.effect(`accepts a Persona with ${name}`, () =>
      Effect.gen(function*() {
        const connection = yield* launch(switches)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const session = windowsSession(product.slice(product.indexOf("/") + 1))
        const context = yield* BrowserContext.make(connection, {
          session: { ...session, persona: input(session.persona) }
        })
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.include(browserContextIds, context.id)
      }).pipe(Effect.scoped))
  }
})
