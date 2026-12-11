// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { buildStandInsFirst, standInBrowser } from "@xrio-dev/driver/test/StandInBrowser"
import { Effect } from "effect"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ProvidedContext } from "vitest"
import { askBuild, noPersonaAnswer, skipReason } from "./NoPersona.ts"
import { provideBuildAnswer, setup } from "./NoPersonaSetup.ts"
import { skipAllBy } from "./PersonaSkips.ts"

buildStandInsFirst()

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

/** A `project` for `setup` that records what it provides. */
const capturing = (name: string) => {
  const provides = new Map<string, unknown>()
  const project = {
    name,
    provide: <T extends keyof ProvidedContext>(key: T, value: ProvidedContext[T]) => {
      provides.set(key, value)
    }
  }
  return { project, provides }
}

/** Sets the environment variable `name` to `value`, or unsets it for undefined, and gives back what it was. */
const setEnvironment = (name: string, value: string | undefined) => {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return previous
}

/**
 * Runs `effect`, which launches a browser, with `TMPDIR` at a fresh folder of
 * its own, so that the launch's cleanup of earlier launches
 * (`UserDataDir.removeAbandoned`) reads that folder alone. Around it, `TMPDIR`
 * is another fresh folder standing for the shared one, holding a folder of
 * this user's that the cleanup would remove (`xrio-removed-…`), which must be
 * there still after. Both folders are removed, and `TMPDIR` put back, after.
 */
const launchingAlone = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const shared = mkdtempSync(join(tmpdir(), "no-persona-shared-"))
      const decoy = join(shared, "xrio-removed-decoy")
      mkdirSync(decoy)
      const previous = setEnvironment("TMPDIR", shared)
      const own = mkdtempSync(join(shared, "no-persona-own-"))
      setEnvironment("TMPDIR", own)
      return { shared, decoy, previous }
    }),
    ({ decoy }) =>
      Effect.tap(effect, () =>
        Effect.sync(() => assert.isTrue(existsSync(decoy), "the launch removed a folder outside its own"))),
    ({ shared, previous }) =>
      Effect.sync(() => {
        setEnvironment("TMPDIR", previous)
        rmSync(shared, { recursive: true, force: true })
      })
  )

describe("the registered setup", () => {
  it.effect("provides a build's refusal of every Persona, as it answered the setup's own launch", () =>
    launchingAlone(
      Effect.gen(function*() {
        const build = yield* standInBrowser(0, 300, undefined, undefined, { "Xrio.createSessionContext": refusal })
        const { project, provides } = capturing("persona")
        const previous = setEnvironment("XRIO_BROWSER_PATH", build)
        yield* Effect.promise(() => setup(project)).pipe(
          Effect.ensuring(Effect.sync(() => setEnvironment("XRIO_BROWSER_PATH", previous)))
        )
        assert.deepStrictEqual([...provides], [["buildPersonaAnswer", refusal]])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    ))

  it.effect("gives no answer for a build that cannot be launched, so the cases run", () =>
    launchingAlone(
      askBuild(join(import.meta.dirname, "no-such-browser")).pipe(
        Effect.map((given) => assert.isUndefined(given)),
        Effect.provide(NodeServices.layer)
      )
    ))
})
