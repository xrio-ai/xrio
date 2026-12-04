// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { makeReceiver, signedWell } from "@xrio-dev/engine/test/WebhookReceiver"
import { Duration, Effect, Logger, Redacted, References, Schema } from "effect"
import { CrawlDelivery, JobId, webhookDeliveryId, WebhookSecret } from "xrio-contract"
import { webhookSecretUnset } from "../src/Settings.ts"
import { idleEngineWith } from "./IdleEngine.ts"
import { openSession, textsOf, type ToolResult } from "./McpClient.ts"
import { key, withHandler } from "./RestClient.ts"

// The MCP server's crawl tool with a webhook, on an idle Engine whose own list
// of webhook destinations opens 127.0.0.1, where a stand-in receiver listens.

const secretText = `whsec_${Buffer.alloc(32, 7).toString("base64")}`
const secret = Schema.decodeUnknownSync(WebhookSecret)(secretText)

/** What of a secret no text may hold: its bytes in base64, without the prefix every secret shares. */
const secretPart = (text: string) => text.slice("whsec_".length)

const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(CrawlDelivery))

/** The idle Engine, sending webhooks to a receiver on 127.0.0.1, which its webhooks' list opens. */
const engine = idleEngineWith({ webhooks: { allow: ["127.0.0.1"] } })

/**
 * Calls the tools `calls` names, in order, in a session of the MCP server
 * whose crawl tool signs with `webhookSecret`, if any, and gives their
 * results with every line logged as the server ran them, at every level, as
 * JSON.
 */
const called = (
  webhookSecret: WebhookSecret | undefined,
  calls: ReadonlyArray<{ readonly tool: string; readonly args: (earlier: ReadonlyArray<ToolResult>) => unknown }>
) =>
  Effect.gen(function*() {
    const lines: Array<string> = []
    const logging = Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))])
    const results = yield* withHandler(
      async (handler) => {
        const session = await openSession(handler)
        const answered: Array<ToolResult> = []
        for (const { args, tool } of calls) answered.push(await session.callTool(tool, args(answered)))
        return answered
      },
      logging,
      { key: Redacted.make(key), ...(webhookSecret === undefined ? {} : { webhookSecret }) }
    ).pipe(Effect.provideService(References.MinimumLogLevel, "All"))
    return { results, lines }
  })

/** The error type a tool's result that is one gives in its header. */
const errorTypeOf = (result: ToolResult | undefined) =>
  /^- Error: (\S+)$/mu.exec(textsOf(result ?? { content: [] })[0] ?? "")?.[1]

/** The job's id the crawl tool's answer names, as the job tool takes it. */
const crawlIdOf = (result: ToolResult | undefined) =>
  /\{"id": "([^"]+)"\}/u.exec(textsOf(result ?? { content: [] }).join("\n"))?.[1] ?? ""

/** Waits, on the live clock, until `ready` holds, for 10 seconds at most. */
const until = (ready: () => boolean) =>
  Effect.gen(function*() {
    while (!ready()) yield* Effect.sleep(Duration.millis(50))
  }).pipe(Effect.timeout("10 seconds"))

describe("The MCP server's crawl tool with a webhook", () => {
  it.live("posts the Crawl's events to the webhook's URL, signed with the server's own secret", () =>
    Effect.gen(function*() {
      const { port, received } = yield* makeReceiver(() => 204)
      const url = `http://127.0.0.1:${port}/hook?token=t`
      // The idle Engine runs no page: the Crawl's end comes with its cancel, the one event the webhook asks for.
      const { lines, results } = yield* called(secret, [
        { tool: "crawl", args: () => ({ url: "https://example.com/start", webhook: { url, events: ["jobEnded"] } }) },
        { tool: "job", args: ([crawl]) => ({ id: crawlIdOf(crawl), cancel: true }) }
      ])
      for (const result of results) assert.isFalse(result.isError === true, textsOf(result).join("\n"))
      const id = Schema.decodeUnknownSync(JobId)(crawlIdOf(results[0]))
      yield* until(() => received.length > 0)
      assert.lengthOf(received, 1)
      const [delivery] = received
      assert.deepStrictEqual(
        [delivery?.target, delivery?.headers["webhook-id"]],
        ["/hook?token=t", webhookDeliveryId(id, 1)]
      )
      assert.isTrue(delivery !== undefined && signedWell(delivery, secretText))
      assert.deepStrictEqual(decodeDelivery(delivery?.body.toString("utf8")).event, {
        type: "jobEnded",
        kind: "crawl",
        sequence: 1,
        status: "cancelled"
      })
      // No answer and no log line holds the secret, nor the webhook URL's query.
      for (const text of [...results.flatMap(textsOf), ...lines]) {
        assert.notInclude(text, secretPart(secretText))
        assert.notInclude(text, "token=t")
      }
    }).pipe(Effect.scoped, Effect.provide(engine)))

  it.live("takes no list of destinations in its arguments, so no agent opens one for its webhook", () =>
    Effect.gen(function*() {
      const start = "https://example.com/start"
      const hook = "http://127.0.0.1:9/hook"
      const { results } = yield* called(secret, [
        { tool: "crawl", args: () => ({ url: start, webhook: { url: hook, allow: ["127.0.0.1"] } }) },
        { tool: "crawl", args: () => ({ url: start, webhookAllow: ["127.0.0.1"], webhook: { url: hook } }) },
        { tool: "crawl", args: () => ({ url: start, allow: ["127.0.0.1"], webhook: { url: hook } }) },
        { tool: "crawl", args: () => ({ url: start, webhook: { url: hook } }) }
      ])
      assert.deepStrictEqual(results.map(errorTypeOf), [
        "invalid_request",
        "invalid_request",
        "invalid_request",
        "forbidden_target"
      ])
    }).pipe(Effect.scoped, Effect.provide(idleEngineWith())))

  it.live("refuses a webhook that carries a secret, and one where the server has none, quoting no secret", () =>
    Effect.gen(function*() {
      const given = `whsec_${Buffer.alloc(32, 9).toString("base64")}`
      const start = "https://example.com/start"
      const withSecret = {
        tool: "crawl",
        args: () => ({ url: start, webhook: { url: "https://hooks.example/", secret: given } })
      }
      const withoutSecret = { tool: "crawl", args: () => ({ url: start, webhook: { url: "https://hooks.example/" } }) }
      // A secret in the arguments is refused whether or not the server has one of its own.
      const served = yield* called(secret, [withSecret])
      const unserved = yield* called(undefined, [withSecret, withoutSecret])
      const [carried, carriedUnserved, unset] = [...served.results, ...unserved.results]
      for (const result of [carried, carriedUnserved, unset]) assert.strictEqual(errorTypeOf(result), "invalid_request")
      for (const result of [carried, carriedUnserved]) {
        assert.include(textsOf(result ?? { content: [] })[0], "The crawl tool's webhook takes no secret")
      }
      assert.include(textsOf(unset ?? { content: [] })[0], webhookSecretUnset)
      for (
        const text of [
          ...served.lines,
          ...unserved.lines,
          ...[carried, carriedUnserved, unset].flatMap((each) => textsOf(each ?? { content: [] }))
        ]
      ) {
        assert.notInclude(text, secretPart(given))
        assert.notInclude(text, secretPart(secretText))
      }
    }).pipe(Effect.scoped, Effect.provide(engine)))
})
