// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll } from "vitest"
import { agentMaxAgeMs, agentMaxAgeMsOf } from "../src/Remembered.ts"
import { settingsRead } from "./ReadSettings.ts"

/** A home folder of the file's own, removed after its cases, as the settings' default folders are made from it. */
const home = mkdtempSync(join(tmpdir(), "xrio-home-"))
afterAll(() => rmSync(home, { recursive: true, force: true }))

/** Where the settings are read: a working directory that does not exist, and the file's home folder. */
const place = { workingDirectory: resolve("/nonexistent-work"), platform: process.platform, home }

/** The maximum age an agent's Fetch takes by default with the command line `args` and the variables `env`. */
const agentDefaultFor = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  settingsRead(place, args, env).pipe(
    Effect.map(Option.getOrElse(() => assert.fail(`xrio refused the settings ${JSON.stringify(args)}`))),
    Effect.map(agentMaxAgeMsOf),
    Effect.provide(NodeServices.layer)
  )

describe("agentMaxAgeMsOf", () => {
  it.effect("is 10 minutes where maxAge is left unset, and none where it is set, 0 included, by its flag or its variable", () =>
    Effect.gen(function*() {
      assert.strictEqual(agentMaxAgeMs, 600_000)
      assert.strictEqual(yield* agentDefaultFor([]), 600_000)
      for (
        const [args, env] of [[["--max-age", "0"], {}], [["--max-age", "3600"], {}], [[], {
          XRIO_MAX_AGE: "0"
        }]] as const
      ) {
        assert.isUndefined(yield* agentDefaultFor(args, env), JSON.stringify([args, env]))
      }
    }))
})
