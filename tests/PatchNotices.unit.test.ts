// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

describe("the patches of npm packages", () => {
  it("are each named in NOTICE, which keeps the patched package's license for the lines it holds of it", () => {
    const notice = readFileSync(join(root, "NOTICE"), "utf8")
    const unnamed = readdirSync(join(root, "patches")).filter((file) => !notice.includes(`- patches/${file}:`))
    assert.deepStrictEqual(unnamed, [])
  })
})
