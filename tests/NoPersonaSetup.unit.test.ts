// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { ProvidedContext } from "vitest"
import { noPersonaAnswer, skipReason } from "./NoPersona.ts"
import { provideBuildAnswer } from "./NoPersonaSetup.ts"
import { skipAllBy } from "./PersonaSkips.ts"

// The refusal carried from the setup to a block's skip, as on a build that
// applies no Persona where Personas are not expected: the setup asks a stand-in
// for the build, which answers with the build's refusal, and provides it, and
// a block that skips by it never runs its case, while a block that does not
// still runs its own.

const refusal = `${noPersonaAnswer}; a Session on this system presents the machine itself, so make it without one`

const provided = new Map<string, unknown>()
const asked: Array<string> = []
await provideBuildAnswer(
  {
    name: "persona",
    provide: <T extends keyof ProvidedContext>(key: T, value: ProvidedContext[T]) => {
      provided.set(key, value)
    }
  },
  "/build/Chromium",
  (executablePath) => Effect.sync(() => (asked.push(executablePath), refusal))
)
const answer = provided.get("buildPersonaAnswer")

describe("a block of cases that need a Persona, given the build's refusal through the setup", () => {
  skipAllBy(skipReason(typeof answer === "string" ? answer : undefined, false))

  it("skips its case, which fails if it runs", () => {
    assert.fail("the case ran, so the setup's answer did not reach the skip")
  })
})

describe("a block of cases that need no Persona, beside it", () => {
  it("runs its case, after the setup asked the build named and provided its answer whole", () => {
    assert.deepStrictEqual(asked, ["/build/Chromium"])
    assert.strictEqual(answer, refusal)
  })

  it("provides null when no build is named, and asks nothing", async () => {
    const none = new Map<string, unknown>()
    await provideBuildAnswer(
      {
        name: "parity",
        provide: <T extends keyof ProvidedContext>(key: T, value: ProvidedContext[T]) => {
          none.set(key, value)
        }
      },
      undefined,
      () => Effect.die("asked")
    )
    assert.deepStrictEqual([...none], [["buildPersonaAnswer", null]])
  })
})
