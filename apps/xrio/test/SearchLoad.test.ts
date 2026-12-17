// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"
import { rolldown } from "rolldown"

const source = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url))

/**
 * Every module `entries` import, and those import in turn, by static imports
 * alone, as the bundler reads them: what Node loads before the command runs,
 * a dynamic import's module apart.
 */
const staticGraph = (entries: ReadonlyArray<string>) =>
  Effect.tryPromise(async () => {
    const reached = new Set<string>(entries)
    const build = await rolldown({
      input: [...entries],
      platform: "node",
      logLevel: "silent",
      plugins: [{
        name: "static-graph",
        buildEnd() {
          const queue = [...entries]
          for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
            for (const imported of this.getModuleInfo(id)?.importedIds ?? []) {
              if (reached.has(imported)) continue
              reached.add(imported)
              queue.push(imported)
            }
          }
        }
      }]
    })
    try {
      await build.generate({ format: "esm" })
    } finally {
      await build.close()
    }
    return reached
  })

/** The Engine's runtime: its package's entry, the Engine, the Fetcher, the Session Pool, and the driver's and content package's entries. */
const runtime =
  /packages\/(?:content|driver)\/src\/index\.ts$|packages\/engine\/src\/(?:index|Engine|Fetcher|SessionPool)\.ts$/

describe("what xrio search loads", () => {
  it.effect(
    "loads none of the Engine's runtime: its settings come from modules of their own",
    () =>
      Effect.gen(function*() {
        const reached = yield* staticGraph([source("Cli.ts"), source("SearchCommand.ts")])
        const loaded = [...reached].filter((id) => runtime.test(id)).map((id) => id.replace(/.*\/packages\//, ""))
        assert.deepStrictEqual(loaded, [])
      }),
    60_000
  )
})
