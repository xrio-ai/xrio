// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Tracer } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { settingsReadOrProblem } from "./ReadSettings.ts"

describe("the Proxy Source's check as settings are read", () => {
  it.effect("runs in a span of its own, which holds the Session Pool's loading and its check", () =>
    Effect.gen(function*() {
      const spans: Array<Tracer.Span> = []
      const recording = Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      const folder = mkdtempSync(join(tmpdir(), "xrio-proxy-check-"))
      const read = yield* settingsReadOrProblem(
        { workingDirectory: folder, platform: process.platform, home: folder },
        [],
        { XRIO_PROXY: "http://user-session-a:secret@proxy.test:8000" }
      ).pipe(Effect.withTracer(recording), Effect.ensuring(Effect.sync(() => rmSync(folder, { recursive: true }))))
      assert.isTrue(Option.isNone(read.problem))
      const check = spans.find((span) => span.name === "Settings.checkProxy")
      const route = spans.find((span) => span.name === "SessionPool.routeFor")
      assert.isDefined(check)
      assert.strictEqual(
        Option.getOrUndefined(Option.map(route?.parent ?? Option.none(), (parent) => parent.spanId)),
        check?.spanId
      )
    }).pipe(Effect.provide(NodeServices.layer)))
})
