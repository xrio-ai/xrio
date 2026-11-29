// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { BatchResponse, Health, makeEngineKey } from "@xrio/contract"
import { Playbook, Site } from "@xrio/engine"
import { eventually, listen, unusedPort } from "@xrio/engine/test/Servers"
import {
  createClient,
  EngineUnreachable,
  InvalidOptions,
  KeyUnavailable,
  UnexpectedResponse,
  XrioApiError
} from "@xrio/sdk"
import { XrioClient } from "@xrio/sdk/effect"
import * as SdkKeyFile from "@xrio/sdk/KeyFile"
import {
  Array as Arr,
  Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  Stream
} from "effect"
import { FetchHttpClient } from "effect/http"
import { createServer, type Server } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { inspect } from "node:util"
import * as Folders from "../src/Folders.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as EngineServer from "../src/Server.ts"
import * as Settings from "../src/Settings.ts"
import { idleEngine } from "./IdleEngine.ts"
import { withoutShellProxies, withProxyEnv } from "./Proxies.ts"
import { key, listenerPort, listening, otherKey } from "./RestClient.ts"

/** The URL of the listener this test runs (`listening`). */
const listenerUrl = Effect.map(listenerPort, (port) => `http://127.0.0.1:${port}`)

/** The Effect client of the Engine at `url`, through the runtime's `fetch`. */
const effectClient = (options: XrioClient.Options) =>
  XrioClient.make(options).pipe(Effect.provide(FetchHttpClient.layer))

/** What a Promise rejected with, or a failure of the test when it resolved. */
const rejection = (promise: () => Promise<unknown>) =>
  Effect.promise(async () => {
    try {
      await promise()
    } catch (error) {
      return error
    }
    throw new Error("Expected a rejection")
  })

/** Every item of `items`, read until they end. */
const collected = async <A>(items: AsyncIterable<A>): Promise<ReadonlyArray<A>> => {
  const all: Array<A> = []
  for await (const item of items) all.push(item)
  return all
}

/** A state directory of the test's own whose key file holds `text`, made private as the Engine makes its own. */
const stateDirectoryWith = (text: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    yield* fileSystem.writeFileString(join(directory, "engine.key"), text, { mode: 0o600 })
    return directory
  })

/** A key of the Engine's form that the Engine this test runs does not take. */
const wrongKey = otherKey(key)

/** A Batch's page that failed, as a stand-in of an Engine's events gives it. */
const failedPage = {
  url: "https://example.com/",
  status: "failed",
  error: { type: "internal", message: "m", retryable: false }
}

/** The event of a Batch's page that ended, numbered `sequence`, as the REST API carries it. */
const pageEnded = (sequence: number) => ({ type: "pageEnded", sequence, position: 0, page: failedPage })

/** The event of a Batch's end, numbered `sequence`, as the REST API carries it. */
const batchEnded = (sequence: number) => ({ type: "batchEnded", sequence, status: "completed" })

withoutShellProxies()

/** A request the stand-in Engine refuses before anything is loaded: its address is not one a Fetch may reach. */
const forbidden = { url: "http://10.0.0.1/" }

/** The pattern xrio serve holds a state directory's path to, as its settings' JSON Schema gives it. */
const statePathPattern = new RegExp(
  Schema.decodeUnknownSync(
    Schema.Struct({ properties: Schema.Struct({ stateDirectory: Schema.Struct({ pattern: Schema.String }) }) })
  )(Settings.fileJsonSchema()).properties.stateDirectory.pattern,
  "u"
)

/** Whether xrio serve takes `path` as its state directory: one that is not empty and fits its pattern. */
const takenAsPath = (path: string) => path.length > 0 && statePathPattern.test(path)

describe("A key the Engine makes", () => {
  // Each key served by an Engine of its own, on loopback, as `xrio serve` serves its key file's.
  it.effect("is one both of the SDK's clients send, given or read from a key file, and the Engine takes", () =>
    Effect.gen(function*() {
      for (const made of Array.from({ length: 8 }, () => Redacted.value(makeEngineKey()))) {
        yield* Effect.gen(function*() {
          const url = yield* listenerUrl
          const stateDirectory = yield* stateDirectoryWith(`${made}\n`)
          for (const options of [{ url, key: made }, { url, stateDirectory }]) {
            const health = yield* (yield* effectClient(options)).health
            assert.strictEqual(health.data.status, "ok", made)
            const promised = yield* Effect.promise(async () => (await createClient(options)).health())
            assert.strictEqual(promised.data.status, "ok", made)
          }
        }).pipe(
          Effect.provide(
            EngineServer.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(made) }).pipe(
              Layer.provide(idleEngine),
              Layer.provideMerge(NodeServices.layer)
            )
          ),
          Effect.scoped
        )
      }
    }))
})

describe("The SDK's clients", () => {
  // Through the Engine's own listener on loopback, as a program reaches it, on an Engine that loads no page.
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("answer its health with the key given, or with the key its key file holds", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const stateDirectory = yield* stateDirectoryWith(`${key}\n`)
        for (const options of [{ url, key }, { url, key: Redacted.make(key) }, { url, stateDirectory }]) {
          const client = yield* effectClient(options)
          const health = yield* client.health
          assert.deepStrictEqual(health.data, Health.make({ status: "ok" }))
          assert.isNotEmpty(health.meta.requestId)
          const promised = yield* Effect.promise(async () => (await createClient(options)).health())
          assert.deepStrictEqual(promised.data, { status: "ok" })
        }
      }))

    it.effect("read a Site's Playbook and reset it, and fail as the Engine does for a host inside a Site", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const playbooks = yield* Playbook.Playbooks
        yield* playbooks.record({ site: Site.Site.make("rivers.example"), mode: "headless", verdict: "ok" })

        const shown = yield* client.playbooks.show("rivers.example")
        assert.deepStrictEqual(shown.data, {
          site: "rivers.example",
          modes: { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
        })
        const promisedShown = yield* Effect.promise(() => promised.playbooks.show("rivers.example"))
        assert.deepStrictEqual(promisedShown.data, shown.data)
        const reset = yield* client.playbooks.reset("rivers.example")
        assert.deepStrictEqual(reset.data, { site: "rivers.example", forgotten: 1 })
        const promisedReset = yield* Effect.promise(() => promised.playbooks.reset("rivers.example"))
        assert.deepStrictEqual(promisedReset.data, { site: "rivers.example", forgotten: 0 })

        // A Site as long as a host name may be, past the router's own limit on a path's parameter.
        const long = `${"a".repeat(63)}.s3-website.ap-southeast-2.amazonaws.com`
        assert.deepStrictEqual((yield* client.playbooks.show(long)).data, { site: long, modes: {} })
        const promisedLong = yield* Effect.promise(() => promised.playbooks.reset(long))
        assert.deepStrictEqual(promisedLong.data, { site: long, forgotten: 0 })

        const inside = yield* Effect.flip(client.playbooks.show("shop.rivers.example"))
        assert.strictEqual(inside._tag, "InvalidRequest")
        assert.include(inside.message, "its Site is rivers.example")
        const rejected = yield* rejection(() => promised.playbooks.reset("shop.rivers.example"))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status] : [],
          ["invalid_request", 400]
        )
      }))

    it.effect("refuse a Site no path can name, or longer than a host name, before sending anything", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const client = yield* effectClient({ url: `http://127.0.0.1:${unusedPort}`, key })
        for (const site of ["", ".", "..", "half \uD800", "a".repeat(254)]) {
          const refused = yield* Effect.flip(client.playbooks.show(site))
          assert.strictEqual(refused._tag, "InvalidRequest", site)
        }
        // Its length is checked before it is encoded, which a long enough text would fail: a text both too long and
        // holding half of a character is refused for its length.
        const both = yield* Effect.flip(client.playbooks.show(`\uD800${"a".repeat(253)}`))
        assert.include(both.message, "of at most 253 bytes")
      }))

    it.effect("fail with the contract's error the Engine answered with, and reject with its type, status and details", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const refused = yield* Effect.flip(client.fetch(forbidden))
        assert.strictEqual(refused._tag, "ForbiddenTarget")
        assert.strictEqual(refused._tag === "ForbiddenTarget" ? refused.url : "", "http://10.0.0.1/")

        const rejected = yield* rejection(async () => (await createClient({ url, key })).fetch(forbidden))
        assert.instanceOf(rejected, XrioApiError)
        if (!(rejected instanceof XrioApiError)) return
        assert.deepStrictEqual(
          [rejected.type, rejected.status, rejected.retryable, rejected.details],
          ["forbidden_target", 403, false, { url: "http://10.0.0.1/" }]
        )
        assert.strictEqual(rejected.message, refused.message)
        assert.isNotEmpty(rejected.requestId)

        // Without the Engine's key, every request is refused for that first.
        const unauthorized = yield* Effect.flip((yield* effectClient({ url, key: wrongKey })).health)
        assert.strictEqual(unauthorized._tag, "Unauthorized")
        const rejectedKey = yield* rejection(async () => (await createClient({ url, key: wrongKey })).fetch(forbidden))
        assert.deepStrictEqual(
          rejectedKey instanceof XrioApiError ? [rejectedKey.type, rejectedKey.status] : [],
          ["unauthorized", 401]
        )
      }))

    it.effect("refuse a request with a field its operation does not take, as the Engine refuses it, before sending it", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const url = `http://127.0.0.1:${unusedPort}`
        const client = yield* effectClient({ url, key })
        // As a program without types would send it.
        const misspelled = { url: "https://example.com/", visibel: true }
        const retryRulesMisspelled = {
          urls: ["https://example.com/"] as const,
          retryRules: { maxAttempts: 2, tries: 2 }
        }
        const refused = yield* Effect.flip(client.fetch(misspelled))
        assert.strictEqual(refused._tag, "InvalidRequest")
        assert.include(refused.message, "visibel")
        const batch = yield* Effect.flip(
          client.batch.submit(retryRulesMisspelled)
        )
        assert.strictEqual(batch._tag, "InvalidRequest")

        const rejected = yield* rejection(async () => (await createClient({ url, key })).fetch(misspelled))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.requestId] : [],
          ["invalid_request", 400, undefined]
        )

        // What no request can carry: an id a URL reads as a step up its path or that no URL can encode, as one
        // that holds half of a character, or an event no sequence numbers.
        for (const id of [".", "..", "\uD800"]) {
          for (
            const refusedId of [client.batch.get(id), Effect.asVoid(client.batch.pages(id)), client.batch.cancel(id)]
          ) {
            assert.strictEqual((yield* Effect.flip(refusedId))._tag, "InvalidRequest", id)
          }
          const events = yield* Effect.flip(Stream.runCollect(client.batch.events(id)))
          assert.strictEqual(events._tag, "InvalidRequest", id)
        }
        for (const after of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          const events = yield* Effect.flip(Stream.runCollect(client.batch.events("j1", { after })))
          assert.strictEqual(events._tag, "InvalidRequest", String(after))
          assert.include(events.message, "no event's sequence")
        }
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        // The same ids through the Promise client's read of a Batch's pages, each refused before sending.
        for (const id of [".", "..", "\uD800"]) {
          const rejectedId = yield* rejection(() => promised.batch.pages(id))
          assert.deepStrictEqual(
            rejectedId instanceof XrioApiError ? [rejectedId.type, rejectedId.requestId] : [],
            ["invalid_request", undefined],
            id
          )
        }
        const rejectedAfter = yield* rejection(() => collected(promised.batch.events("j1", { after: -1 })))
        assert.deepStrictEqual(
          rejectedAfter instanceof XrioApiError ? [rejectedAfter.type, rejectedAfter.status] : [],
          ["invalid_request", 400]
        )
      }))

    it.effect("fail with the id the Engine gave each request, in both clients, one of its own for each", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const first = yield* Effect.flip(client.batch.get("none"))
        const second = yield* Effect.flip(client.batch.get("none"))
        const rejected = yield* rejection(() => promised.batch.get("none"))
        assert.deepStrictEqual([first._tag, second._tag], ["NotFound", "NotFound"])
        assert.instanceOf(rejected, XrioApiError)
        const ids = [
          first._tag === "NotFound" ? first.requestId : undefined,
          second._tag === "NotFound" ? second.requestId : undefined,
          rejected instanceof XrioApiError ? rejected.requestId : undefined
        ]
        for (const id of ids) {
          assert.isString(id)
          assert.isNotEmpty(id)
        }
        assert.strictEqual(new Set(ids).size, 3, JSON.stringify(ids))
      }))

    it.effect("read a Batch's pages a part at a time, through its cursors, and every page in order", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        // Twelve URLs, more than a part holds: the stand-in Engine runs no page, so each stays queued until cancelled.
        const urls = Arr.makeBy(12, (position) => `https://example.com/${position}`)
        const submitted = yield* client.batch.submit({ urls })
        const { id } = submitted.data
        const part = yield* client.batch.pages(id)
        assert.deepStrictEqual(
          part.data.pages.map((page) => [page.url, page.status]),
          urls.slice(0, 10).map((sent) => [sent, "queued"])
        )
        assert.isString(part.data.next)
        const after = yield* client.batch.pages(id, { cursor: part.data.next ?? "" })
        assert.deepStrictEqual(after.data.pages.map((page) => page.url), urls.slice(10))
        assert.isUndefined(after.data.next)
        yield* client.batch.cancel(id)
        const every = yield* Stream.runCollect(client.batch.everyPage(id))
        assert.deepStrictEqual(every.map((page) => [page.url, page.status]), urls.map((sent) => [sent, "cancelled"]))

        const promised = yield* Effect.promise(() => createClient({ url, key }))
        // A cursor is the Engine's to judge: one that is not one a part gives is sent, and the Engine refuses it,
        // with the id of the request it refused, through both clients.
        const cursor = yield* Effect.flip(client.batch.pages(id, { cursor: "not a cursor" }))
        assert.strictEqual(cursor._tag, "InvalidRequest")
        assert.isString(cursor._tag === "InvalidRequest" ? cursor.requestId : undefined)
        const rejectedCursor = yield* rejection(() => promised.batch.pages(id, { cursor: "not a cursor" }))
        assert.deepStrictEqual(
          rejectedCursor instanceof XrioApiError ? [rejectedCursor.type, rejectedCursor.status] : [],
          ["invalid_request", 400]
        )
        assert.isString(rejectedCursor instanceof XrioApiError ? rejectedCursor.requestId : undefined)
        const promisedPart = yield* Effect.promise(() => promised.batch.pages(id))
        assert.deepStrictEqual(promisedPart.data.pages.map((page) => page.url), urls.slice(0, 10))
        assert.strictEqual(promisedPart.data.next, part.data.next)
        const promisedEvery = yield* Effect.promise(() => collected(promised.batch.everyPage(id)))
        assert.deepStrictEqual(
          promisedEvery.map((page) => [page.url, page.status]),
          urls.map((sent) => [sent, "cancelled"])
        )
      }))

    it.effect("submit a Batch, read it, follow its events and cancel it, and find none that is not there", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        // The stand-in Engine runs no page, so a Batch stays queued until it is cancelled.
        const submitted = yield* client.batch.submit({ urls: ["https://example.com/a", "https://example.com/b"] })
        assert.deepStrictEqual([submitted.data.status, submitted.data.pages.queued], ["running", 2])
        const read = yield* client.batch.get(submitted.data.id)
        assert.deepStrictEqual(read.data, submitted.data)
        const cancelled = yield* client.batch.cancel(submitted.data.id)
        assert.deepStrictEqual([cancelled.data.status, cancelled.data.pages.cancelled], ["cancelled", 2])
        const events = yield* Stream.runCollect(client.batch.events(submitted.data.id))
        assert.deepStrictEqual(events.map((event) => event.data), [{
          type: "batchEnded",
          sequence: 1,
          status: "cancelled"
        }])

        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const other = yield* Effect.promise(() => promised.batch.submit({ urls: ["https://example.com/c"] }))
        // Dates as JSON carries them, as the contract's types encode them.
        assert.strictEqual(typeof other.data.submittedAt, "string")
        assert.deepStrictEqual(Schema.decodeUnknownSync(BatchResponse)(other).data.id, other.data.id)
        const promisedRead = yield* Effect.promise(() => promised.batch.get(other.data.id))
        assert.deepStrictEqual(promisedRead.data, other.data)
        const otherCancelled = yield* Effect.promise(() => promised.batch.cancel(other.data.id))
        assert.strictEqual(otherCancelled.data.status, "cancelled")
        const followed = yield* Effect.promise(() => collected(promised.batch.events(other.data.id)))
        assert.deepStrictEqual(followed.map((event) => event.data.type), ["batchEnded"])
        assert.isNotEmpty(followed[0]?.meta.requestId)

        // A follow at the Batch's last event, and one past it, is given its end again, under its own id, and ends
        // there, through both clients.
        const end = { type: "batchEnded", sequence: 1, status: "cancelled" } as const
        for (const after of [1, 2]) {
          const again = yield* Stream.runCollect(client.batch.events(submitted.data.id, { after }))
          assert.deepStrictEqual(again.map((event) => event.data), [end], `Effect, after ${after}`)
          const promisedAgain = yield* Effect.promise(() => collected(promised.batch.events(other.data.id, { after })))
          assert.deepStrictEqual(promisedAgain.map((event) => event.data), [end], `Promise, after ${after}`)
        }

        for (
          const missing of [
            Effect.asVoid(client.batch.get("none")),
            Effect.asVoid(client.batch.pages("none")),
            Effect.asVoid(client.batch.cancel("none"))
          ]
        ) {
          assert.strictEqual((yield* Effect.flip(missing))._tag, "NotFound")
        }
        const missingPages = yield* Effect.flip(Stream.runCollect(client.batch.everyPage("none")))
        assert.strictEqual(missingPages._tag, "NotFound")
        for (
          const call of [() => promised.batch.pages("none"), () => collected(promised.batch.everyPage("none"))]
        ) {
          const rejectedMissing = yield* rejection(call)
          assert.deepStrictEqual(
            rejectedMissing instanceof XrioApiError ? [rejectedMissing.type, rejectedMissing.status] : [],
            ["not_found", 404]
          )
        }
        const missingEvents = yield* Effect.flip(Stream.runCollect(client.batch.events("none")))
        assert.strictEqual(missingEvents._tag, "NotFound")
        const rejected = yield* rejection(() => collected(promised.batch.events("none")))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status] : [],
          ["not_found", 404]
        )
      }))

    it.effect("stop following a Batch's events, and a call, when the signal aborts", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* Effect.promise(() => createClient({ url, key }))
        // Queued and never run, so its events never end by themselves.
        const batch = yield* Effect.promise(() => client.batch.submit({ urls: ["https://example.com/"] }))
        const controller = new AbortController()
        const reason = new Error("No longer needed")
        const following = collected(client.batch.events(batch.data.id, { signal: controller.signal }))
        controller.abort(reason)
        assert.strictEqual(yield* rejection(() => following), reason)

        const health = yield* Effect.promise(() => client.health({ signal: AbortSignal.abort(reason) }).catch(String))
        assert.strictEqual(health, String(reason))
        yield* Effect.promise(() => client.batch.cancel(batch.data.id))
      }))
  })

  it.effect("refuse options they cannot use: a URL that is not an Engine's, and a key not in the form of an Engine's key", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const secret = "a-key-that-the-test-gave"
      const outsideTheForm = "the key is not in the form of an Engine's key, which is"
      for (
        const [options, reason] of [
          [{ url: "not a URL", key }, "the URL is not one"],
          [{ url: `ftp://127.0.0.1:${unusedPort}`, key }, "scheme is ftp:"],
          [{ url: `http://user-of-the-test:pw-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `http://user-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `http://:pw-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `${url}/?token=1`, key }, "a query"],
          [{ url: `${url}/?`, key }, "a query"],
          [{ url: `${url}/#`, key }, "a fragment"],
          [{ url, key: `${secret}\nX-Injected: 1` }, outsideTheForm],
          [{ url, key: `${secret} other` }, outsideTheForm],
          [{ url, key: "" }, outsideTheForm],
          // 43 characters, whose last no 32 bytes' encoding ends in, which a header carries and the Engine refuses.
          [{ url, key: "a".repeat(43) }, outsideTheForm]
        ] as const
      ) {
        const refused = yield* Effect.flip(effectClient(options))
        assert.instanceOf(refused, InvalidOptions, reason)
        assert.include(refused.message, reason)
        const rejected = yield* rejection(() => createClient(options))
        assert.instanceOf(rejected, InvalidOptions, reason)
        for (
          const shown of [
            refused.message,
            inspect(refused),
            String(refused),
            rejected.message,
            inspect(rejected),
            String(rejected)
          ]
        ) {
          assert.notInclude(shown, secret)
          assert.notInclude(shown, "user-of-the-test")
          assert.notInclude(shown, "pw-of-the-test")
        }
      }
    }))

  it.effect("send a key file's key to this machine's loopback alone, past no proxy, and a key given anywhere", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* stateDirectoryWith(key)
      for (const url of ["http://192.0.2.1:8080", "https://engine.example.com", "http://[2001:db8::1]:8080"]) {
        const refused = yield* Effect.flip(effectClient({ url, stateDirectory }))
        assert.instanceOf(refused, KeyUnavailable, url)
        assert.include(refused.message, "sent only to this machine's loopback")
        assert.instanceOf(yield* rejection(() => createClient({ url, stateDirectory })), KeyUnavailable, url)
        // A key given is the program's to send where it chooses, as a server's API key.
        yield* effectClient({ url, key })
      }
      for (const url of ["http://localhost:1", "http://127.0.0.2:1", "http://[::1]:1"]) {
        yield* effectClient({ url, stateDirectory })
      }

      // Nor where a proxy a runtime may use could carry it, unless every NO_PROXY that is set keeps the host from it.
      const url = "http://127.0.0.1:1"
      const proxied = (env: Record<string, string>, clientUrl = url) =>
        Effect.scoped(
          Effect.flatMap(withProxyEnv(env), () => Effect.exit(effectClient({ url: clientUrl, stateDirectory })))
        )
      for (const proxy of ["HTTP_PROXY", "https_proxy", "ALL_PROXY"]) {
        const exit = yield* proxied({ [proxy]: "http://proxy.example:3128" })
        assert.isTrue(exit._tag === "Failure", proxy)
        const refused = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined
        assert.instanceOf(refused, KeyUnavailable, proxy)
        assert.include(refused instanceof Error ? refused.message : "", `${proxy} names a proxy`)
      }
      for (
        const env of [
          { NO_PROXY: "127.0.0.1" },
          { NO_PROXY: "*" },
          { no_proxy: "localhost,127.0.0.1" },
          { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }
        ]
      ) {
        const exit = yield* proxied({ HTTP_PROXY: "http://proxy.example:3128", ...env })
        assert.isTrue(exit._tag === "Success", JSON.stringify(env))
      }
      // One exemption list that does not name the host is enough to refuse, as a runtime may read that one.
      const either = yield* proxied({
        HTTP_PROXY: "http://proxy.example:3128",
        NO_PROXY: "127.0.0.1",
        no_proxy: "other"
      })
      assert.isTrue(either._tag === "Failure")
      assert.isTrue(
        (yield* proxied({ HTTP_PROXY: "http://proxy.example:3128", no_proxy: "::1" }, "http://[::1]:1"))._tag ===
          "Success"
      )
      // A key given is the program's to send where it chooses.
      yield* Effect.scoped(
        Effect.flatMap(withProxyEnv({ HTTP_PROXY: "http://proxy.example:3128" }), () => effectClient({ url, key }))
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fail with EngineUnreachable where nothing listens, naming the URL", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const client = yield* effectClient({ url, key })
      const unreachable = yield* Effect.flip(client.health)
      assert.instanceOf(unreachable, EngineUnreachable)
      assert.include(unreachable.message, `${url}/v1/health`)
      assert.strictEqual(unreachable.reason, "nothing listens there (ECONNREFUSED)")
      const rejected = yield* rejection(async () => (await createClient({ url, key })).batch.get("j1"))
      assert.instanceOf(rejected, EngineUnreachable)
      assert.include(rejected instanceof EngineUnreachable ? rejected.url : "", `${url}/v1/jobs/j1`)
    }))

  it.effect("fail with UnexpectedResponse for an answer the contract does not describe, and EngineUnreachable for one cut", () =>
    Effect.gen(function*() {
      // Something else at the URL: it answers every request with its own JSON.
      const server: Server = createServer((request, response) => {
        if (request.url === "/v1/jobs/gone-cut" || request.url === "/v1/jobs/gone-malformed") {
          // A refusal at a status the operation declares: cut as it is read, or whole but lacking its message.
          response.writeHead(404, { "content-type": "application/json" })
          if (request.url === "/v1/jobs/gone-cut") {
            response.write(`{"error":{"type":"not_found"`)
            setTimeout(() => response.socket?.destroy(), 200)
            return
          }
          response.end(JSON.stringify({ error: { type: "not_found", retryable: false } }))
          return
        }
        response.writeHead(request.url === "/v1/jobs/j1" ? 418 : 200, { "content-type": "application/json" })
        if (request.url === "/v1/jobs/cut") {
          // Half of a Batch, and then the connection cut, once the client has had time to read it.
          response.write(`{"data":{"id":"cut","status":"running"`)
          setTimeout(() => response.socket?.destroy(), 200)
          return
        }
        if (request.url === "/v1/jobs/broken") {
          response.end("{")
          return
        }
        if (request.url === "/v1/fetch") {
          // A page's forbidden_target without the URL that error holds.
          const page = {
            url: "http://10.0.0.1/",
            status: "failed",
            error: { type: "forbidden_target", message: "m", retryable: false }
          }
          response.end(JSON.stringify({ data: { pages: [page] }, meta: { requestId: "r1" } }))
          return
        }
        response.end(JSON.stringify(request.url === "/v1/health" ? { healthy: true } : { error: "teapot" }))
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set<Socket>())}`
      const client = yield* effectClient({ url, key })
      const health = yield* Effect.flip(client.health)
      assert.instanceOf(health, UnexpectedResponse)
      assert.strictEqual(health instanceof UnexpectedResponse ? health.status : 0, 200)
      const other = yield* Effect.flip(client.batch.get("j1"))
      assert.deepStrictEqual(other instanceof UnexpectedResponse ? [other.status, other.url] : [], [
        418,
        `${url}/v1/jobs/j1`
      ])
      const rejected = yield* rejection(async () => (await createClient({ url, key })).health())
      assert.instanceOf(rejected, UnexpectedResponse)

      // A body cut as it is read is no answer; a whole one that is not JSON is one the contract does not describe.
      const cut = yield* Effect.flip(client.batch.get("cut"))
      assert.instanceOf(cut, EngineUnreachable)
      assert.instanceOf(
        yield* rejection(async () => (await createClient({ url, key })).batch.get("cut")),
        EngineUnreachable
      )
      const goneCut = yield* Effect.flip(client.batch.get("gone-cut"))
      assert.instanceOf(goneCut, EngineUnreachable)
      const goneMalformed = yield* Effect.flip(client.batch.get("gone-malformed"))
      assert.deepStrictEqual(goneMalformed instanceof UnexpectedResponse ? goneMalformed.status : 0, 404)
      assert.include(goneMalformed.message, "message")
      const broken = yield* Effect.flip(client.batch.get("broken"))
      assert.deepStrictEqual(broken instanceof UnexpectedResponse ? broken.status : 0, 200)
      const page = yield* Effect.flip(client.fetchUrls({ urls: ["http://10.0.0.1/"] }))
      assert.instanceOf(page, UnexpectedResponse)
      assert.include(page.message, "pages[0]: its forbidden_target error does not decode")
    }).pipe(Effect.scoped))

  it.live("end a Batch's events with its end, and fail those the Engine ends sooner, or cuts, as unreachable", () =>
    Effect.gen(function*() {
      // A stand-in of an Engine, in the REST API's wire format. Each Batch has its events. A follow is sent those
      // after its Last-Event-ID, or, at or past the Batch's `batchEnded`, that end again under its own id, as the
      // Engine does. Then its stream is ended, cut once the client has had time to read them, or held open. A read
      // of the Batch says `status`, and the stand-in records when a client closes a stream.
      const batches: Record<
        string,
        {
          status: string
          events: ReadonlyArray<{ readonly type: string; readonly sequence: number; readonly [field: string]: unknown }>
          ending: "end" | "cut" | "hold"
        }
      > = {
        early: { status: "running", events: [pageEnded(1)], ending: "end" },
        none: { status: "running", events: [], ending: "end" },
        lost: { status: "completed", events: [], ending: "end" },
        ended: { status: "completed", events: [pageEnded(1), batchEnded(2)], ending: "end" },
        cut: { status: "running", events: [pageEnded(1)], ending: "cut" },
        held: { status: "completed", events: [pageEnded(1), batchEnded(2)], ending: "hold" },
        open: { status: "running", events: [pageEnded(1)], ending: "hold" },
        json: { status: "running", events: [], ending: "end" },
        "json-held": { status: "running", events: [], ending: "hold" },
        misnamed: { status: "running", events: [{ ...batchEnded(1), name: "batchWaiting" }], ending: "end" },
        renumbered: { status: "running", events: [{ ...pageEnded(2), id: "1" }], ending: "end" },
        lacking: {
          status: "running",
          events: [{
            ...pageEnded(1),
            page: { ...failedPage, error: { type: "timeout", message: "m", retryable: true } }
          }],
          ending: "end"
        }
      }
      const closed: Array<string> = []
      // Each follow's Last-Event-ID, as the stand-in received it, or `undefined` when a follow sent none.
      const cursors: Array<string | undefined> = []
      const server: Server = createServer((request, response) => {
        const [, , , id = "", events] = (request.url ?? "").split("/")
        const batch = batches[id]
        if (batch === undefined) {
          response.writeHead(500).end()
          return
        }
        if (id === "json-held" && events !== undefined) {
          request.socket.once("close", () => closed.push(id))
          response.writeHead(200, { "content-type": "application/json" })
          response.write(`{"data":`)
          return
        }
        if (events === undefined || id === "json") {
          const pages = { total: 1, queued: 0, running: 1, succeeded: 0, failed: 0, cancelled: 0 }
          const data = { id, status: batch.status, submittedAt: "2026-11-27T00:00:00.000Z", pages }
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data, meta: { requestId: "r1" } }))
          return
        }
        request.socket.once("close", () => closed.push(id))
        const cursor = request.headers["last-event-id"]
        cursors.push(Array.isArray(cursor) ? cursor.join(",") : cursor)
        const after = Number(cursor ?? "0")
        response.writeHead(200, { "content-type": "text/event-stream" })
        const end = batch.events.find(({ type }) => type === "batchEnded")
        const sent = end !== undefined && after >= end.sequence
          ? [end]
          : batch.events.filter(({ sequence }) => sequence > after)
        for (const { id: written, name, ...event } of sent) {
          const data = JSON.stringify({ data: event, meta: { requestId: "r2" } })
          const eventId = typeof written === "string" ? written : String(event.sequence)
          response.write(`id: ${eventId}\nevent: ${typeof name === "string" ? name : event.type}\ndata: ${data}\n\n`)
        }
        if (batch.ending === "end") response.end()
        if (batch.ending === "cut") setTimeout(() => response.socket?.destroy(), 200)
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set<Socket>())}`
      const client = yield* effectClient({ url, key })
      const promised = yield* Effect.promise(() => createClient({ url, key }))
      /** The events a follow gave, and how it ended: `undefined` for an end, or its failure. */
      const followed = (id: string, after?: number) =>
        Effect.gen(function*() {
          const given: Array<number> = []
          const exit = yield* Effect.exit(
            Stream.runForEach(
              client.batch.events(id, after === undefined ? {} : { after }),
              (event) => Effect.sync(() => given.push(event.data.sequence))
            )
          )
          return { given, failure: exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined }
        })
      /** The sequences of the events a follow through the Promise client gave. */
      const promisedFollowed = (id: string, after?: number) =>
        Effect.promise(() => collected(promised.batch.events(id, after === undefined ? {} : { after }))).pipe(
          Effect.map((events) => events.map((event) => event.data.sequence))
        )

      // Ended with the Batch's end, whether or not the Engine closes the stream, and a follow at or past the Batch's
      // last event with that end again. Both clients are checked, and each sends its `after` as Last-Event-ID, or no
      // Last-Event-ID when it has no `after`.
      for (
        const [id, after, given] of [
          ["ended", undefined, [1, 2]],
          ["held", undefined, [1, 2]],
          ["ended", 1, [2]],
          ["ended", 2, [2]],
          ["ended", 5, [2]],
          ["held", 1, [2]],
          ["held", 2, [2]],
          ["held", 5, [2]]
        ] as const
      ) {
        cursors.length = 0
        const result = yield* followed(id, after)
        assert.deepStrictEqual(result, { given: [...given], failure: undefined }, `Effect, ${id} after ${after}`)
        assert.deepStrictEqual(yield* promisedFollowed(id, after), [...given], `Promise, ${id} after ${after}`)
        const expectedCursor = after === undefined ? undefined : String(after)
        assert.deepStrictEqual(cursors, [expectedCursor, expectedCursor], `the cursors sent, ${id} after ${after}`)
      }
      // Every other end fails, naming where to follow again from: a stream the Engine ended or cut after an event,
      // one with no event though the caller asked from the first, and one with none after an event before the end.
      // It says what did not come, not that the Batch has not ended: `lost`'s Batch has, and its end was not given.
      const notCome = "its events ended before a batchEnded or a failed event came"
      for (
        const [id, after, given, reason] of [
          ["early", undefined, [1], `${notCome}, after the event numbered 1: follow it again after it`],
          ["cut", undefined, [1], "the connection"],
          ["none", undefined, [], `${notCome}, and before any event: follow it again`],
          ["lost", undefined, [], `${notCome}, and before any event: follow it again`],
          ["none", 4, [], `${notCome}, after the event numbered 4: follow it again after it`]
        ] as const
      ) {
        const result = yield* followed(id, after)
        assert.deepStrictEqual(result.given, [...given], `${id} after ${after}`)
        assert.instanceOf(result.failure, EngineUnreachable, `${id} after ${after}`)
        assert.include(result.failure instanceof Error ? result.failure.message : "", reason, `${id} after ${after}`)
      }
      // An event whose name or id is not its payload's, or whose failed page lacks what its error holds.
      for (
        const [id, reason] of [
          ["json", "it is application/json, not server-sent events"],
          ["misnamed", "named batchWaiting holds the batchEnded numbered 1"],
          ["renumbered", "its event 1 named pageEnded holds the pageEnded numbered 2"],
          ["lacking", "the event numbered 1: its timeout error does not decode"]
        ] as const
      ) {
        const result = yield* followed(id)
        assert.deepStrictEqual(result.given, [], id)
        assert.instanceOf(result.failure, UnexpectedResponse, id)
        assert.include(result.failure instanceof Error ? result.failure.message : "", reason, id)
      }
      assert.instanceOf(yield* rejection(() => collected(promised.batch.events("early"))), EngineUnreachable)
      const lost = yield* rejection(() => collected(promised.batch.events("lost")))
      assert.instanceOf(lost, EngineUnreachable)
      assert.include(lost instanceof Error ? lost.message : "", `${notCome}, and before any event: follow it again`)

      // A loop that stops reading closes the stream's connection, as taking the first event alone does.
      yield* Effect.promise(async () => {
        for await (const event of promised.batch.events("open")) {
          if (event.data.sequence === 1) break
        }
      })
      yield* Stream.runHead(client.batch.events("open"))
      yield* eventually(() => closed.filter((id) => id === "open").length === 2)

      // An answer that is not events, held open, is refused, and its connection closed.
      const held = yield* followed("json-held")
      assert.instanceOf(held.failure, UnexpectedResponse)
      yield* eventually(() => closed.includes("json-held"))
      assert.strictEqual(closed.filter((id) => id === "open").length, 2)
    }).pipe(Effect.scoped))

  it.effect("refuse a key file that holds no key, or is not a file, naming it and never what it holds", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const url = `http://127.0.0.1:${unusedPort}`
      const notAKey = "not-a-key-but-a-secret-of-the-users"
      const holdsNone = yield* stateDirectoryWith(notAKey)
      const missing = yield* fileSystem.makeTempDirectoryScoped()
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* fileSystem.makeDirectory(join(directory, "engine.key"))
      for (
        const [stateDirectory, reason] of [
          [holdsNone, "it holds no key"],
          [missing, "there is no such file"],
          [directory, "it is not a file"]
        ] as const
      ) {
        const refused = yield* Effect.flip(effectClient({ url, stateDirectory }))
        assert.instanceOf(refused, KeyUnavailable)
        assert.strictEqual(refused.path, join(stateDirectory, "engine.key"))
        assert.include(refused.message, reason)
        const rejected = yield* rejection(() => createClient({ url, stateDirectory }))
        assert.instanceOf(rejected, KeyUnavailable)
        for (const shown of [refused.message, inspect(refused), JSON.stringify(refused), String(rejected)]) {
          assert.notInclude(shown, notAKey)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("show no key in a client, a failure or a log line of it", () => {
    const logged: Array<string> = []
    // Each line as Effect formats it, with its annotations, and its message and cause, which Effect passes apart
    // from the message when a cause is logged.
    const capture = Logger.layer([
      Logger.make((options) =>
        logged.push(Logger.formatSimple.log(options), inspect([options.message, options.cause], { depth: 10 }))
      )
    ])
    return Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const stateDirectory = yield* stateDirectoryWith(key)
      for (const options of [{ url, key }, { url, stateDirectory }]) {
        const client = yield* effectClient(options)
        const failure = yield* Effect.flip(client.fetch(forbidden).pipe(Effect.tapCause(Effect.logError)))
        const promised = yield* Effect.promise(() => createClient(options))
        const rejected = yield* rejection(() => promised.fetch(forbidden))
        for (
          const shown of [
            inspect(client, { depth: 10 }),
            inspect(promised, { depth: 10 }),
            inspect(failure, { depth: 10 }),
            JSON.stringify(failure),
            inspect(rejected, { depth: 10 })
          ]
        ) {
          assert.notInclude(shown, key)
        }
      }
      assert.isNotEmpty(logged)
      for (const line of logged) assert.notInclude(line, key)
    }).pipe(Effect.provide(capture), Effect.scoped, Effect.provide(NodeServices.layer))
  })

  it.effect("look for the key file where xrio serve writes it, by its name in the state directory xrio serve finds", () =>
    Effect.gen(function*() {
      assert.strictEqual(SdkKeyFile.fileName, KeyFile.fileName)
      for (
        const [platform, home, env] of [
          ["linux", "/home/u", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/data" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "data" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "/work/link/.." }],
          ["linux", "/work/link/..", {}],
          ["linux", "/", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/data/" }],
          ["linux", "home", {}],
          ["linux", "", {}],
          ["linux", "home", { XDG_DATA_HOME: "/srv/data" }],
          ["linux", "/home/\uFFFD", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/\uFFFD" }],
          ["darwin", "/Users/u", {}],
          ["darwin", "/Users/u", { XDG_DATA_HOME: "/srv/data" }],
          ["darwin", "Users", {}],
          ["linux", "/home/\u0000", {}],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/state" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/link/../state" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\uFFFD" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\u0000" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\uD800" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\u{1F600}" }],
          ["darwin", "/Users/u", { XRIO_STATE_DIRECTORY: "/srv/state" }]
        ] as const
      ) {
        // Where xrio serve keeps its state, or that it refuses to start, and so writes no key file: the directory
        // XRIO_STATE_DIRECTORY names, or its default, each only where it takes the path.
        const named = "XRIO_STATE_DIRECTORY" in env ? env.XRIO_STATE_DIRECTORY : ""
        const folder = named === ""
          ? yield* Folders.defaultStateDirectory(platform, home).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
            Effect.map(Option.some),
            Effect.catchTag(["RelativeHome", "UnreadableFolder"], () => Effect.succeed(Option.none()))
          )
          : Option.some(named)
        const served = Option.filter(folder, takenAsPath)
        const read = SdkKeyFile.defaultStateDirectory({ platform, home, env })
        assert.deepStrictEqual(
          Result.isSuccess(read) ? Option.some(read.success) : Option.none(),
          served,
          JSON.stringify([platform, home, env])
        )
      }
    }))

  it("bound a key file and hold its key to the contract's one form, as the Engine does", () => {
    // The key file's bound and the form of a key are the contract's, for the SDK as for the Engine, so a file too long,
    // or a key outside the form, that one refuses the other refuses.
    assert.strictEqual(SdkKeyFile.maxKeyFileBytes, KeyFile.maxKeyFileBytes)
    assert.strictEqual(SdkKeyFile.Key, KeyFile.Key)
    assert.isFalse(Schema.is(SdkKeyFile.Key)("a".repeat(43)))
  })
})
