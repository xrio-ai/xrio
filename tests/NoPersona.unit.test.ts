// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { askBuild, noPersonaAnswer, PersonaRegression, setupLogFile, skipReason } from "./NoPersona.ts"

// The build's whole answer, as Xrio Browser gives it off Linux.
const refusal = `${noPersonaAnswer}; a Session on this system presents the machine itself, so make it without one`

describe("the build's answer to a Session with a Persona", () => {
  it.effect("skips the cases with the build's refusal as the reason, where Personas are not expected", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* skipReason(refusal, false), refusal)
    }))

  it.effect("fails them instead, where Personas are expected, as on Linux", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(skipReason(refusal, true))
      assert.instanceOf(failure, PersonaRegression)
      assert.include(failure.message, refusal)
    }))

  for (
    const [name, answer] of [
      ["none, as for a Session it made", undefined],
      ["a refusal of the Persona's fields", "persona/id: is required"],
      ["Chrome's answer to a command it does not know", "'Xrio.createSessionContext' wasn't found"]
    ] as const
  ) {
    it.effect(`runs the cases on ${name}, wherever Personas are expected`, () =>
      Effect.gen(function*() {
        assert.isUndefined(yield* skipReason(answer, false))
        assert.isUndefined(yield* skipReason(answer, true))
      }))
  }

  it.effect("gives no answer for a build that cannot be launched, so the cases run", () =>
    askBuild(join(import.meta.dirname, "no-such-browser")).pipe(
      Effect.map((answer) => assert.isUndefined(answer)),
      Effect.provide(NodeServices.layer)
    ))
})

describe("the setup's browser log", () => {
  it("is named apart from the project's own, which the log check counts by the project's name", () => {
    const previous = process.env["XRIO_BROWSER_LOG_DIR"]
    process.env["XRIO_BROWSER_LOG_DIR"] = "/logs"
    try {
      const name = basename(setupLogFile("parity") ?? "")
      assert.match(name, /^setup-parity-.+\.log$/)
      assert.isFalse(name.startsWith("parity-"))
    } finally {
      if (previous === undefined) delete process.env["XRIO_BROWSER_LOG_DIR"]
      else process.env["XRIO_BROWSER_LOG_DIR"] = previous
    }
  })
})

/** The text of a file of this folder's `folder`. */
const source = (folder: string, file: string) => readFileSync(join(import.meta.dirname, folder, file), "utf8")

describe("where the cases ask", () => {
  // The Persona files whose cases need no Persona, and so run on any build.
  const withoutPersonas = new Set(["Host.test.ts", "Probe.test.ts"])

  it("each Persona file whose cases need a Persona skips them all, first in its block", () => {
    const files = readdirSync(join(import.meta.dirname, "persona")).filter((file) =>
      file.endsWith(".test.ts") && !file.endsWith(".unit.test.ts") && !withoutPersonas.has(file)
    )
    assert.lengthOf(files, 18)
    for (const file of files) {
      assert.match(
        source("persona", file),
        /^layer\(NodeServices\.layer, \{ excludeTestServices: true \}\)\("[^"]+", \(it\) => \{\n  skipAllWithoutPersonas\(\)\n/m,
        file
      )
    }
    for (const file of withoutPersonas) assert.notInclude(source("persona", file), "skipAllWithoutPersonas", file)
  })

  it("each parity case that expects another refusal of a Persona reads the build's answer first", () => {
    const cases = {
      "SessionAdmission.test.ts": 1,
      "SessionCursor.test.ts": 1,
      "SessionGraphics.test.ts": 1,
      "SessionOperatingSystem.test.ts": 3
    }
    for (const [file, count] of Object.entries(cases)) {
      const reads = source("parity", file).match(
        /const noPersona = yield\* buildPersonaSkip\n\s+test\.skip\(noPersona !== undefined, noPersona\)\n/g
      )
      assert.lengthOf(reads ?? [], count, file)
    }
  })
})
