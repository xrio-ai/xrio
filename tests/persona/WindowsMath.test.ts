// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { type Browser, BrowserContext, Page } from "@xrio-ai/driver"
import { Effect, Schema } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { linuxSessionsFor, readEachSession, windowsSession } from "./Sessions.ts"
import type { Site } from "./Site.ts"
import { describeRow, type MathArea, type RecordedRow, runsWith } from "./WindowsMath.ts"
import { windowsMathRows } from "./WindowsMathRows.ts"

/** The math page failed instead of reporting what each row read. */
class MathPageError extends Schema.TaggedError<MathPageError>()("MathPageError", {
  message: Schema.String
}) {}

/** Reads, in a Session's new BrowserContext, each row's value on the math page. */
const readRows = (rows: ReadonlyArray<RecordedRow>) =>
  Effect.fn("WindowsMath.readRows")(function*(
    browser: Browser.Browser,
    site: Site,
    session: BrowserContext.SessionSettings
  ) {
    const page = yield* Page.open(yield* BrowserContext.make(browser.connection, { session }))
    yield* Page.navigate(page, new URL(`/math?persona=${session.persona.id}`, site.url).href, {
      maxWait: "30 seconds"
    })
    const pageRows = rows.map(({ read, arguments: args, linux }) => ({ read, arguments: args, near: linux }))
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression: `readMath(${JSON.stringify(pageRows)})`,
      awaitPromise: true,
      returnByValue: true
    }, { timeout: "60 seconds" })
    if (evaluation.exceptionDetails !== undefined) {
      return yield* new MathPageError({
        message: `The math page failed: ${evaluation.exceptionDetails.exception?.description ?? "no description"}`
      })
    }
    return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(evaluation.result.value)
  }, Effect.scoped)

/**
 * A Windows Session on x86, as the Windows values were recorded, and the
 * Linux Sessions, which keep the host's own library.
 */
const mathSessionsFor = (version: string) => [windowsSession(version), ...linuxSessionsFor(version)]

const areaNames: { readonly [A in MathArea]: string } = {
  css: "CSS math functions",
  transforms: "transforms",
  svgPaths: "SVG path lengths and points",
  scriptPow: "Math.pow and **",
  webAudio: "Web Audio renders",
  resampling: "audio decoded at another sample rate"
}

layer(NodeServices.layer, { excludeTestServices: true })("WindowsMath", (it) => {
  skipAllWithoutPersonas()

  const running = windowsMathRows.filter(runsWith(implemented))

  for (const [area, name] of Object.entries(areaNames)) {
    const rows = running.filter((row) => row.area === area)
    it.effect.skipIf(rows.length === 0)(
      `in a Windows Session, ${name} read as on Windows to the last bit, and in a Linux Session as on Linux`,
      () =>
        Effect.gen(function*() {
          const { results } = yield* readEachSession(mathSessionsFor, readRows(rows))
          const differences: Array<string> = []
          for (const { session, report } of results) {
            const system = session.persona.operatingSystem.name
            if (system !== "windows" && system !== "linux") continue
            rows.forEach((row, index) => {
              const read = report[index]
              if (read !== row[system]) {
                differences.push(
                  `${session.persona.id} ${describeRow(row)}: read ${read ?? "nothing"}, ${system} gives ${row[system]}`
                )
              }
            })
          }
          assert.deepStrictEqual(differences, [])
        }).pipe(Effect.scoped)
    )
  }
})
