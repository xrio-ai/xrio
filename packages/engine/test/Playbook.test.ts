// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { ResolvedMode, Verdict } from "@xrio/contract"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import * as Playbook from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"

const acme = Site.Site.make("acme.example")
const news = Site.Site.make("example-news.co.uk")

/** The Playbooks, with `pinnedModes`, on a new database in memory, until the scope closes. */
const playbooks = (pinnedModes: Playbook.PinnedModesSettings = {}) =>
  Playbook.layer(pinnedModes).pipe(
    Layer.provide(Storage.layerMemory),
    Layer.build,
    Effect.map(Context.get(Playbook.Playbooks))
  )

/** Records an attempt at `site` in `mode` with `verdict` for each of `verdicts`, in order. */
const recordAll = (
  service: Playbook.Playbooks["Service"],
  site: Site.Site,
  mode: ResolvedMode,
  verdicts: ReadonlyArray<Verdict>
) => Effect.forEach(verdicts, (verdict) => service.record({ site, mode, verdict }), { discard: true })

describe("Playbooks", () => {
  it.effect("has no Modes or checks for a Site with no attempts", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: undefined,
        modes: {},
        checks: undefined
      })
    }).pipe(Effect.scoped))

  it.effect("gives a Site's success rate in each Mode, a success being an `ok` Verdict", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "http", ["ok", "blocked", "ok", "empty"])
      yield* recordAll(service, acme, "headless", ["ok", "ok"])
      const { modes } = yield* service.show(acme)
      assert.deepStrictEqual(modes, {
        http: { attempts: 4, succeeded: 2, successRate: 0.5 },
        headless: { attempts: 2, succeeded: 2, successRate: 1 }
      })
    }).pipe(Effect.scoped))

  it.effect("learns from the latest 20 attempts in each Mode, whatever the other Modes' attempts", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "headless", ["captcha", "ok", "ok"])
      // Five refusals, then twenty successes: the refusals are forgotten.
      yield* recordAll(service, acme, "http", Array.from({ length: 5 }, () => "blocked"))
      yield* recordAll(service, acme, "http", Array.from({ length: Playbook.attemptsKept }, () => "ok"))
      const { modes } = yield* service.show(acme)
      assert.deepStrictEqual(modes.http, { attempts: 20, succeeded: 20, successRate: 1 })
      assert.deepStrictEqual(modes.headless, { attempts: 3, succeeded: 2, successRate: 2 / 3 })
    }).pipe(Effect.scoped))

  it.effect("keeps each Site's attempts apart", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "headless", ["ok"])
      yield* recordAll(service, news, "headless", ["blocked", "blocked"])
      assert.deepStrictEqual((yield* service.show(acme)).modes, {
        headless: { attempts: 1, succeeded: 1, successRate: 1 }
      })
      assert.deepStrictEqual((yield* service.show(news)).modes, {
        headless: { attempts: 2, succeeded: 0, successRate: 0 }
      })
    }).pipe(Effect.scoped))

  it.effect("gives how long a Site's checks took to clear, from the attempts it keeps", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const clearedAfterMs of [3_000, 1_000, 5_000, 2_000]) {
        yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs })
      }
      yield* recordAll(service, acme, "headless", ["ok", "challenge"])
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 4, medianMs: 2_500, longestMs: 5_000 })
      yield* service.record({ site: acme, mode: "http", verdict: "ok", clearedAfterMs: 4_000 })
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 5, medianMs: 3_000, longestMs: 5_000 })
      // A check's time is forgotten with its attempt.
      yield* recordAll(service, acme, "headless", Array.from({ length: Playbook.attemptsKept }, () => "ok"))
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 1, medianMs: 4_000, longestMs: 4_000 })
    }).pipe(Effect.scoped))

  it.effect("gives the mean of the two middle times as it is, a fraction included", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const clearedAfterMs of [1_000, 1_001]) {
        yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs })
      }
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 2, medianMs: 1_000.5, longestMs: 1_001 })
    }).pipe(Effect.scoped))

  it.effect("refuses an attempt it cannot keep, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      const error = yield* Effect.flip(
        service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: -1 })
      )
      assert.instanceOf(error, Playbook.PlaybookFailed)
      assert.deepStrictEqual((yield* service.show(acme)).modes, {})
    }).pipe(Effect.scoped))

  it.effect("forgets a Site's attempts on reset, and only that Site's", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "http", ["ok", "blocked"])
      yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: 1_000 })
      yield* recordAll(service, news, "headless", ["ok"])
      assert.strictEqual(yield* service.reset(acme), 3)
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: undefined,
        modes: {},
        checks: undefined
      })
      assert.strictEqual((yield* service.show(news)).modes.headless?.attempts, 1)
      assert.strictEqual(yield* service.reset(acme), 0)
    }).pipe(Effect.scoped))

  it.effect("gives the Mode the settings pin a Site's attempts to start in, which a reset keeps", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ "acme.example": "headless", "127.0.0.1": "http" })
      yield* recordAll(service, acme, "http", ["blocked"])
      assert.strictEqual((yield* service.show(acme)).pinnedMode, "headless")
      assert.strictEqual((yield* service.show(Site.Site.make("127.0.0.1"))).pinnedMode, "http")
      assert.strictEqual((yield* service.show(news)).pinnedMode, undefined)
      yield* service.reset(acme)
      assert.strictEqual((yield* service.show(acme)).pinnedMode, "headless")
    }).pipe(Effect.scoped))

  it.effect("refuses a pin on anything but a Site, naming the Site of a host", () =>
    Effect.gen(function*() {
      const cases = [
        ["shop.acme.example", "shop.acme.example is not a Site; its Site is acme.example"],
        ["Amazon.com", "Amazon.com is not a Site; its Site is acme.example"],
        ["acme.example:8080", "acme.example:8080 is not a Site; its Site is acme.example"],
        ["acme.example/deals", "acme.example/deals is not a host name"],
        ["", " is not a host name"],
        ["two words", "two words is not a host name"],
        ["@acme.example", "@acme.example is not a host name"]
      ] as const
      for (const [key, reason] of cases) {
        const error = yield* Effect.flip(playbooks({ [key]: "http" }))
        assert.instanceOf(error, Playbook.InvalidPinnedModes, key)
        assert.strictEqual(error.reason, reason, key)
      }
    }).pipe(Effect.scoped))

  // A model of what the Playbook keeps: each Mode's latest 20 attempts.
  it.effect.prop(
    "gives, for any attempts, the success rate of the latest 20 in each Mode",
    [Schema.Array(Schema.Struct({ mode: ResolvedMode, verdict: Verdict }))],
    ([attempts]) =>
      Effect.gen(function*() {
        const service = yield* playbooks()
        for (const { mode, verdict } of attempts) yield* service.record({ site: acme, mode, verdict })
        const { modes } = yield* service.show(acme)
        for (const mode of ResolvedMode.literals) {
          const kept = attempts.filter((attempt) => attempt.mode === mode).slice(-Playbook.attemptsKept)
          const succeeded = kept.filter((attempt) => attempt.verdict === "ok").length
          assert.deepStrictEqual(
            modes[mode],
            kept.length === 0 ? undefined : { attempts: kept.length, succeeded, successRate: succeeded / kept.length },
            mode
          )
        }
      }).pipe(Effect.scoped)
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Playbooks, on disk", (it) => {
  it.effect("keeps what they learned in the state directory from one Engine to the next", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const open = Playbook.layer().pipe(
        Layer.provide(Storage.layer(directory)),
        Layer.build,
        Effect.map(Context.get(Playbook.Playbooks))
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const service = yield* open
        yield* service.record({ site: acme, mode: "http", verdict: "ok", clearedAfterMs: 1_200 })
      }))
      const service = yield* open
      const playbook = yield* service.show(acme)
      assert.deepStrictEqual(playbook.modes, { http: { attempts: 1, succeeded: 1, successRate: 1 } })
      assert.deepStrictEqual(playbook.checks, { cleared: 1, medianMs: 1_200, longestMs: 1_200 })
    }).pipe(Effect.scoped))
})
