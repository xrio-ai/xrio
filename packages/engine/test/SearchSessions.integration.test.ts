// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { CdpProtocolError } from "@xrio-ai/driver"
import { Context, Effect, Exit, Layer, Schedule, Scope } from "effect"
import * as SearchSessions from "../src/SearchSessions.ts"
import { type Session, SessionPool } from "../src/SessionPool.ts"
import { engineLayer, executablePath } from "./Fetchers.ts"
import { makeTextSite } from "./Servers.ts"

// The lender's readying of a kept Session, in a browser, where a close of
// the last Search's page is not carried out: what the browser itself says it
// still has settles it. The keeper's part, and the lender's on a stand-in
// browser, are in `SearchSessions.test.ts`.

/** A Session of the pool's, in a browser of its own, and the origin a readying clears. */
const pooledSession = Effect.gen(function*() {
  const site = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" } })
  const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${site.origin}/trace` }))
  return { session: yield* Context.get(engine, SessionPool).fresh(), origin: site.origin }
})

describe.skipIf(executablePath === undefined)("SearchSessions.poolLender with a browser", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "readies a kept Session whose last Search's page has gone, though the Session's targets still hold it",
      () =>
        Effect.gen(function*() {
          const { session, origin } = yield* pooledSession
          // The last Search's page, closed as a Search closes it, until it has gone from the browser and from the
          // Session's targets.
          const scope = yield* Scope.make()
          const page = yield* session.openPage.pipe(Scope.provide(scope))
          const target = (yield* session.targets).find((each) => each.targetId === page.targetId)
          assert.isDefined(target)
          yield* Scope.close(scope, Exit.void)
          yield* Effect.repeat(session.targets, {
            while: (targets) => targets.some((each) => each.targetId === page.targetId),
            schedule: Schedule.spaced("10 millis")
          })
          // The Session's targets as they read until the driver has handled the page's detachment, which the browser
          // sent before it answers a close of the page: so the browser's answer, that it has no such page, comes
          // while they still hold it.
          const held: Session = { ...session, targets: Effect.map(session.targets, (targets) => [...targets, target]) }
          const readied = yield* SearchSessions.poolLender(() => origin).refresh(held, "bing", () => Effect.void)
          assert.strictEqual(readied.id, session.id)
          const opened = yield* readied.openPage
          assert.notStrictEqual(opened.targetId, page.targetId)
        }),
      { timeout: 60_000 }
    )

    it.effect(
      "gives up a kept Session whose last Search's page the browser still has after a close it did not carry out",
      () =>
        Effect.gen(function*() {
          const { session, origin } = yield* pooledSession
          // The last Search's page, still open in the browser.
          const page = yield* session.openPage
          // Every close refused, as Chromium refuses a target it cannot close, with the code it also gives a target
          // it no longer has; every other command goes to the browser.
          const { connection } = session.browserContext
          const send: typeof connection.send = (method, ...args) =>
            method === "Target.closeTarget"
              ? Effect.fail(
                new CdpProtocolError({ method, code: -32602, message: "Specified target doesn't support closing" })
              )
              : connection.send(method, ...args)
          const refusing: Session = {
            ...session,
            browserContext: { ...session.browserContext, connection: { ...connection, send } }
          }
          const left = yield* Effect.flip(
            SearchSessions.poolLender(() => origin).refresh(refusing, "bing", () => Effect.void)
          )
          assert.strictEqual(left._tag, "PageLeftOpen")
          // The browser has the page still.
          const { targetInfos } = yield* connection.send("Target.getTargets", {})
          assert.isTrue(targetInfos.some((each) => each.targetId === page.targetId))
        }),
      { timeout: 60_000 }
    )
  })
})
