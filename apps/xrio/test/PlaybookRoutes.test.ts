// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import { Playbook, Site, Telemetry } from "@xrio-dev/engine"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { Effect, Layer, Schema } from "effect"
import { ErrorBody, PlaybookResetResponse, PlaybookResponse } from "xrio-contract"
import { idleEngineWith } from "./IdleEngine.ts"
import { decoder, jsonOf, requestOf, send, withHandler } from "./RestClient.ts"

const decodePlaybook = decoder(PlaybookResponse)
const decodeReset = decoder(PlaybookResetResponse)
const decodeError = decoder(ErrorBody)

/** `site` as the Engine keeps a Site, for a test to record an attempt at it: each test has a Site of its own. */
const keptAs = (site: string) => Site.Site.make(site)

/** A URL with a password, percent-encoded as a client sends it, padded past a Site's 253 bytes. */
const padded = `https%3A%2F%2Freader%3APASSWORDSECRET5521%40example.com%2F${"a".repeat(240)}`

/** A Site of 103 bytes, as the Engine writes it: under a public suffix of the list's private part, of 40 bytes. */
const longSite = `${"a".repeat(63)}.s3-website.ap-southeast-2.amazonaws.com`

layer(idleEngineWith({ playbooks: { pinnedModes: { "pinned.example": "headed" } } }))(
  "The REST API's Playbooks",
  (it) => {
    it.effect("reads a Site's Playbook, forgets its attempts with a count of them, and reads it again with none", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbook.Playbooks
        const site = keptAs("rivers.example")
        // Three attempts: two in headless that succeeded, one after a check that cleared in 1.5 s; one in http, blocked.
        yield* playbooks.record({ site, mode: "headless", verdict: "ok" })
        yield* playbooks.record({ site, mode: "headless", verdict: "ok", clearedAfterMs: 1_500 })
        yield* playbooks.record({ site, mode: "http", verdict: "blocked" })

        const shown = yield* send({ path: "/v1/playbooks/rivers.example" })
        assert.strictEqual(shown.status, 200, shown.text)
        const { data, meta } = decodePlaybook(jsonOf(shown))
        assert.isString(meta.requestId)
        assert.deepStrictEqual(data, {
          site: "rivers.example",
          modes: {
            headless: { attempts: 2, succeeded: 2, successRate: 1 },
            http: { attempts: 1, succeeded: 0, successRate: 0 }
          },
          checks: { cleared: 1, medianMs: 1_500, longestMs: 1_500 }
        })

        const reset = yield* send({ path: "/v1/playbooks/rivers.example", method: "DELETE" })
        assert.strictEqual(reset.status, 200, reset.text)
        assert.deepStrictEqual(decodeReset(jsonOf(reset)).data, { site: "rivers.example", forgotten: 3 })

        const again = decodePlaybook(jsonOf(yield* send({ path: "/v1/playbooks/rivers.example" })))
        assert.deepStrictEqual(again.data, { site: "rivers.example", modes: {} })
        // Nothing left to forget is no error: the Site ends with no attempts either way.
        const nothing = yield* send({ path: "/v1/playbooks/rivers.example", method: "DELETE" })
        assert.strictEqual(nothing.status, 200, nothing.text)
        assert.deepStrictEqual(decodeReset(jsonOf(nothing)).data, { site: "rivers.example", forgotten: 0 })
      }))

    it.effect("reads a Site the Engine has no attempts at as a Playbook of no Modes, with the Mode its settings pin", () =>
      Effect.gen(function*() {
        const unknown = decodePlaybook(jsonOf(yield* send({ path: "/v1/playbooks/never.example" })))
        assert.deepStrictEqual(unknown.data, { site: "never.example", modes: {} })
        const pinned = decodePlaybook(jsonOf(yield* send({ path: "/v1/playbooks/pinned.example" })))
        assert.deepStrictEqual(pinned.data, { site: "pinned.example", pinnedMode: "headed", modes: {} })
        // A reset forgets the attempts, and keeps the pin, which the settings give.
        yield* (yield* Playbook.Playbooks).record({ site: keptAs("pinned.example"), mode: "headed", verdict: "ok" })
        const reset = yield* send({ path: "/v1/playbooks/pinned.example", method: "DELETE" })
        assert.strictEqual(reset.status, 200, reset.text)
        assert.deepStrictEqual(decodeReset(jsonOf(reset)).data, { site: "pinned.example", forgotten: 1 })
        const kept = decodePlaybook(jsonOf(yield* send({ path: "/v1/playbooks/pinned.example" })))
        assert.deepStrictEqual(kept.data, { site: "pinned.example", pinnedMode: "headed", modes: {} })
      }))

    it.effect("reads and resets a Site past the router's own limit of 100 characters, and refuses one past 253 bytes", () =>
      Effect.gen(function*() {
        assert.strictEqual(Site.named(longSite)._tag, "Site")
        yield* (yield* Playbook.Playbooks).record({ site: keptAs(longSite), mode: "headless", verdict: "ok" })
        const shown = yield* send({ path: `/v1/playbooks/${longSite}` })
        assert.strictEqual(shown.status, 200, shown.text)
        assert.strictEqual(decodePlaybook(jsonOf(shown)).data.modes.headless?.attempts, 1)
        const reset = yield* send({ path: `/v1/playbooks/${longSite}`, method: "DELETE" })
        assert.deepStrictEqual(decodeReset(jsonOf(reset)).data, { site: longSite, forgotten: 1 })
        // Past the 253 bytes any host that can be fetched has: refused by its length, in characters or in bytes,
        // and with nothing of it quoted, a secret padded past the bound among them.
        for (const method of ["GET", "DELETE"]) {
          for (const name of ["a".repeat(254), "\u00e9".repeat(127), padded]) {
            const refused = yield* send({ path: `/v1/playbooks/${name}`, method })
            assert.strictEqual(refused.status, 400, `${method} ${name.slice(0, 20)}: ${refused.text}`)
            assert.strictEqual(decodeError(jsonOf(refused)).error.type, "invalid_request", method)
            assert.notInclude(refused.text, "PASSWORDSECRET5521", method)
          }
        }
        // A Site with every byte percent-encoded reaches its route, the router counting it once it is decoded.
        const encoded = longSite.replaceAll(/./g, (character) => `%${character.charCodeAt(0).toString(16)}`)
        const read = yield* send({ path: `/v1/playbooks/${encoded}` })
        assert.strictEqual(read.status, 200, read.text)
        assert.strictEqual(decodePlaybook(jsonOf(read)).data.site, longSite)
      }))

    it.effect("refuses a host inside a Site, naming its Site, and what is no host, whichever operation names it", () =>
      Effect.gen(function*() {
        yield* (yield* Playbook.Playbooks).record({ site: keptAs("lakes.example"), mode: "headless", verdict: "ok" })
        for (const method of ["GET", "DELETE"]) {
          for (
            const [name, words] of [
              [
                "shop.lakes.example",
                "The Site named is not a Site as the Engine writes one; its Site is lakes.example"
              ],
              ["Lakes.example", "The Site named is not a Site as the Engine writes one; its Site is lakes.example"],
              [
                "lakes.example:8080",
                "The Site named is not a Site as the Engine writes one; its Site is lakes.example"
              ],
              ["not%20a%20host", "The Site named is no host name: a Site is written as one, such as example.com"]
            ] as const
          ) {
            const refused = yield* send({ path: `/v1/playbooks/${name}`, method })
            assert.strictEqual(refused.status, 400, `${method} ${name}: ${refused.text}`)
            const { error } = decodeError(jsonOf(refused))
            assert.deepStrictEqual([error.type, error.message], ["invalid_request", words], `${method} ${name}`)
          }
        }
        // The Site's attempts are where they were: a refused reset forgot nothing.
        const shown = decodePlaybook(jsonOf(yield* send({ path: "/v1/playbooks/lakes.example" })))
        assert.strictEqual(shown.data.modes.headless?.attempts, 1)
      }))

    it.effect("refuses a name holding a credential or a query, with none of it in the answer or what is exported", () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector()
        const telemetry = Telemetry.layer({
          collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
        }).pipe(Layer.orDie)
        // Each encoded once, as a client sends what a caller wrote, and twice, as one sends a caller's encoded text.
        const names = [
          "reader%3APASSWORDSECRET5521%40example.com",
          "example.com%3Ftoken%3DQUERYSECRET7310",
          "example.com%23FRAGMENTSECRET9046",
          "reader%253APASSWORDSECRET5521%2540example.com",
          "example.com%253Ftoken%253DQUERYSECRET7310",
          "example.com%2523FRAGMENTSECRET9046",
          // A path whose dot segments reading the name as a host drops, which leaves a host and its Site.
          "example.com%2Freader%253APASSWORDSECRET5521%2F..",
          // Past 253 bytes, refused for its length as its parameter is decoded, before the operation runs.
          padded
        ]
        // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
        const answers = yield* withHandler(async (handler) => {
          const answered: Array<{ readonly status: number; readonly text: string }> = []
          for (const name of names) {
            for (const method of ["GET", "DELETE"]) {
              const response = await handler(requestOf({ path: `/v1/playbooks/${name}`, method }))
              answered.push({ status: response.status, text: await response.text() })
            }
          }
          return answered
        }, telemetry)
        for (const answered of answers) {
          assert.deepStrictEqual([answered.status, decodeError(JSON.parse(answered.text)).error.type], [
            400,
            "invalid_request"
          ])
        }
        // The operation's spans were exported, the server's with its route's template as its URL, and nothing
        // sent holds a secret.
        const everything = collector.received.map((sent) => sent.body).join("\n")
        assert.include(everything, "RestApi.playbook.show")
        assert.include(everything, `{"key":"url.path","value":{"stringValue":"/v1/playbooks/{site}"}}`)
        for (const secret of ["PASSWORDSECRET5521", "QUERYSECRET7310", "FRAGMENTSECRET9046"]) {
          assert.notInclude(everything, secret)
          for (const answered of answers) assert.notInclude(answered.text, secret)
        }
      }).pipe(Effect.scoped, isolated))
  }
)
