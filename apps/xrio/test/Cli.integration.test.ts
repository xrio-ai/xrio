// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { FetchResponse } from "@xrio/contract"
import { Effect, Schema } from "effect"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { exitCodes } from "../src/ExitCode.ts"
import { site as localSite } from "./Site.ts"
import { xrio } from "./Xrio.ts"

// The browser to test, usually a build of Xrio Browser,
// and DB-IP Lite City, as packages/engine/tools/fetch-location-database.sh saves it.
const executablePath = process.env["XRIO_BROWSER_PATH"]
const locationDatabase = process.env["XRIO_LOCATION_DATABASE"]

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

const pages: Readonly<Record<string, readonly [status: number, type: string, body: string]>> = {
  "/trace": [200, "text/plain", "ip=93.184.216.34\nloc=de\n"],
  "/article": [200, "text/html", `<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>${paragraph}</p>`],
  "/refused": [403, "text/html", "<!DOCTYPE html><h1>Access denied</h1>"]
}

/** A local site serving `pages`, until the scope closes. */
const site = localSite((request, response) => {
  const [status, type, body] = pages[request.url ?? ""] ?? [404, "text/plain", "not found"]
  response.writeHead(status, { "content-type": type })
  response.end(body)
})

/** The flags that point `xrio` at the browser, the location database and the local site. */
const settings = Effect.fn("Cli.test.settings")(function*(origin: string) {
  const directory = yield* Effect.promise(() =>
    mkdtemp(`${process.env["XRIO_OWNER_FIXTURE_ROOT"] ?? tmpdir()}/cli-existing-`)
  )
  const owner = process.env["XRIO_BROWSER_OWNER_PATH"]
  return [
    "--browser",
    executablePath ?? "",
    "--state-directory",
    directory,
    ...(owner === undefined ? [] : ["--browser-owner", owner]),
    "--location-database",
    locationDatabase ?? "",
    "--allow",
    "127.0.0.1",
    "--echo-endpoint",
    `${origin}/trace`
  ]
})

describe.skipIf(process.platform !== "linux" || executablePath === undefined || locationDatabase === undefined)(
  "xrio fetch with a browser",
  () => {
    it.effect("writes a page's Markdown to standard output, and exits 0", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const ran = yield* xrio(["fetch", `${origin}/article`, ...(yield* settings(origin))])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.match(ran.stdout, /^# Rivers of Europe\n\nThe river runs/)
      }))

    it.effect("writes nothing at all for a page without links", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const ran = yield* xrio(["fetch", `${origin}/article`, "-f", "links", ...(yield* settings(origin))])
        assert.deepStrictEqual([ran.code, ran.stdout], [0, ""])
      }))

    it.effect("writes the whole response as JSON with --json", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const ran = yield* xrio([
          "fetch",
          `${origin}/article`,
          "--json",
          "-f",
          "text",
          "-f",
          "metadata",
          ...(yield* settings(origin))
        ])
        const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
        assert.deepStrictEqual(
          [response.data.url, response.data.metadata?.title, response.meta.status, response.meta.verdict],
          [`${origin}/article`, "Rivers", 200, "ok"]
        )
        assert.include(response.data.text ?? "", "old stone bridges")
      }))

    it.effect("exits with the code of a block when the site refuses the page, and says so", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const ran = yield* xrio(["fetch", `${origin}/refused`, ...(yield* settings(origin))])
        assert.strictEqual(ran.code, exitCodes.blocked)
        assert.strictEqual(ran.stdout, "")
        assert.match(ran.stderr, /^xrio: blocked: The site refused .* \(trying again may work\)\n$/m)
      }))
  }
)
