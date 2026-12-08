// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { noPersonaAnswer, PersonaRegression, skipReason } from "./NoPersona.ts"

// The build's whole answer, as Xrio Browser gives it off Linux.
const refusal = `${noPersonaAnswer}; a Session on this system presents the machine itself, so make it without one`

describe("the build's answer to a Session with a Persona", () => {
  it("skips the cases with the build's refusal as the reason, where Personas are not expected", () => {
    assert.strictEqual(skipReason(refusal, false), refusal)
  })

  it("fails the run instead, where Personas are expected, as on Linux", () => {
    assert.throws(() => skipReason(refusal, true), PersonaRegression, refusal)
  })

  it.each<readonly [string, string | undefined]>([
    ["a Session it made", undefined],
    ["a refusal of the Persona's fields", "persona/id: is required"],
    ["Chrome's answer to a command it does not know", "'Xrio.createSessionContext' wasn't found"]
  ])("runs the cases on %s, wherever Personas are expected", (_, answer) => {
    assert.isUndefined(skipReason(answer, false))
    assert.isUndefined(skipReason(answer, true))
  })
})
