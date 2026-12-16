// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import {
  constants,
  createSecureServer,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream
} from "node:http2"
import type { Socket } from "node:net"
import { createGzip, gzipSync } from "node:zlib"
import { HttpUrl } from "xrio-contract"
import * as Guard from "../src/Guard.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as PageClient from "../src/PageClient.ts"
import * as Politeness from "../src/Politeness.ts"
import * as Site from "../src/Site.ts"
import { listen, makeCertificate } from "./Servers.ts"

// The Engine's own HTTP/2 client, against a site over HTTP/2 at 127.0.0.1
// with a certificate made for the run.

/** A request the site received: its path, its headers, and the connection it came on, from 1, and when. */
interface Asked {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly connection: number
  readonly at: number
}

/** A site over HTTP/2 at 127.0.0.1 that answers each request as `answer` does. */
const makeSite = (answer: (stream: ServerHttp2Stream, asked: Asked) => void) =>
  Effect.gen(function*() {
    const { key, cert } = yield* makeCertificate("127.0.0.1")
    const asked: Array<Asked> = []
    const sessions: Array<ServerHttp2Session> = []
    const server = createSecureServer({ key, cert })
    server.on("session", (session) => sessions.push(session))
    server.on("stream", (stream, headers) => {
      const request = {
        path: String(headers[":path"]),
        headers,
        connection: sessions.findIndex((session) => session === stream.session) + 1,
        at: performance.now()
      }
      asked.push(request)
      // The client cancels a stream once it has read what it reads, which ends the stream here with an error.
      stream.on("error", () => undefined)
      answer(stream, request)
    })
    const port = yield* listen(server, new Set<Socket>())
    return { origin: `https://127.0.0.1:${port}`, certificates: cert, asked, sessions }
  })

/** The client, trusting `certificates`, with a Guard that opens `allow` and the Site limits `limits` give. */
const clientOf = (
  certificates: string,
  { allow = ["127.0.0.1"], limits = {} }: {
    readonly allow?: ReadonlyArray<string>
    readonly limits?: Politeness.SiteLimitsSettings
  } = {}
) =>
  Effect.gen(function*() {
    const politeness = yield* Politeness.make(limits)
    const client = yield* PageClient.make({ browserVersion: "159.0.8154.59", certificates }).pipe(
      Effect.provide(Layer.merge(Guard.layer({ allow }), Layer.succeed(Politeness.Politeness, politeness)))
    )
    return { client, politeness }
  })

/** A page whose results list ends with `</ol>`, then holds `rest`. */
const listed = (results: string, rest = "") => `<html><body><ol id="b_results">${results}</ol>${rest}</body></html>`

/** Where a page of `listed`'s may stop being read: just past its first `</ol>`. */
const pastList = (html: string) => {
  const at = html.indexOf("</ol>")
  return at === -1 ? undefined : at + "</ol>".length
}

const urlAt = (origin: string, path = "/search?q=night+trains") => Schema.decodeSync(HttpUrl)(`${origin}${path}`)

const askWithin = (ms: number, acceptLanguage = "en-US,en;q=0.9") =>
  Effect.map(Monotonic.now, (now) => ({ acceptLanguage, readEnd: pastList, until: Monotonic.after(now, ms) }))

describe("PageClient", () => {
  it.live(
    "asks for a page with one plain set of headers and no cookie, and reads it decoded until the parts it reads have come",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeSite((stream) => {
          stream.respond({ ":status": 200, "content-encoding": "gzip", "set-cookie": "session=1; Path=/" })
          // The results list, then the rest of the page, which never comes.
          const gzip = createGzip()
          gzip.pipe(stream)
          gzip.write(listed("<li>Night trains</li>").slice(0, -"</body></html>".length))
          gzip.flush()
        })
        const { client } = yield* clientOf(site.certificates)
        const started = performance.now()
        const page = yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
        assert.isBelow(performance.now() - started, 4_000)
        assert.strictEqual(page.html, "<html><body><ol id=\"b_results\"><li>Night trains</li></ol>")
        assert.strictEqual(page.status, 200)
        assert.isAbove(page.bytes, 0)
        yield* client.read(urlAt(site.origin), yield* askWithin(5_000, "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7"))
        const [first, second] = site.asked
        assert.strictEqual(first?.path, "/search?q=night+trains")
        assert.deepStrictEqual(
          Object.keys(first?.headers ?? {}).filter((name) => !name.startsWith(":")).toSorted(),
          ["accept", "accept-encoding", "accept-language", "user-agent"]
        )
        assert.strictEqual(
          first?.headers["user-agent"],
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
        )
        assert.strictEqual(first?.headers.accept, "*/*")
        assert.strictEqual(first?.headers["accept-encoding"], "gzip")
        assert.strictEqual(first?.headers["accept-language"], "en-US,en;q=0.9")
        // The cookie the site set is not sent back.
        assert.isUndefined(second?.headers.cookie)
        assert.strictEqual(second?.headers["accept-language"], "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7")
      }))
  )

  it.live("reads a page sent without encoding to its end when the parts it reads do not end in it", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeSite((stream) => {
        stream.respond({ ":status": 200 })
        stream.end("<html><body><p>Verify you are human</p></body></html>")
      })
      const { client } = yield* clientOf(site.certificates)
      const page = yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
      assert.strictEqual(page.html, "<html><body><p>Verify you are human</p></body></html>")
    })))

  it.live(
    "keeps one connection across pages, exempt from the Site's interval on it, and makes another once it has closed",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeSite((stream) => {
          stream.respond({ ":status": 200, "content-encoding": "gzip" })
          stream.end(gzipSync(listed("<li>Night trains</li>")))
        })
        const intervalMs = 1_500
        const { client } = yield* clientOf(site.certificates, { limits: { intervalMs } })
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        // The site closes the connection; the client's next page opens another, and waits for the interval there.
        yield* Effect.callback<void>((resume) => {
          site.sessions[0]?.close(() => resume(Effect.void))
        })
        yield* Effect.sleep("100 millis")
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        const [first, second, third] = site.asked
        assert.deepStrictEqual(site.asked.map(({ connection }) => connection), [1, 1, 2])
        assert.isBelow((second?.at ?? 0) - (first?.at ?? 0), intervalMs / 2)
        assert.isAtLeast((third?.at ?? 0) - (second?.at ?? 0), intervalMs - 50)
      }))
  )

  it.live("closes, as it closes, every connection it opened, though two pages at once opened one each", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeSite((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed("<li>Night trains</li>"))
      })
      const scope = yield* Scope.make()
      const { client } = yield* clientOf(site.certificates, { limits: { intervalMs: 0 } }).pipe(Scope.provide(scope))
      const ask = yield* askWithin(5_000)
      yield* Effect.all([client.read(urlAt(site.origin), ask), client.read(urlAt(site.origin), ask)], {
        concurrency: 2
      })
      assert.strictEqual(site.sessions.length, 2)
      yield* Scope.close(scope, Exit.void)
      yield* Effect.sleep("300 millis")
      assert.deepStrictEqual(site.sessions.map((session) => session.closed || session.destroyed), [true, true])
    })))

  it.live("fails a page the site answers with another status than 200, and holds the Site by that answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeSite((stream) => {
        stream.respond({ ":status": 503, "retry-after": "30" })
        stream.end("busy")
      })
      const { client, politeness } = yield* clientOf(site.certificates, { limits: { honorRetryAfter: true } })
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.strictEqual(error._tag, "PageClientFailed")
      assert.strictEqual(error.reason, "the site answered 503")
      assert.isFalse(error.unanswered)
      const held = yield* Effect.flip(
        politeness.checkHold(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 10_000))
      )
      assert.isTrue(held.bySiteLimits)
    })))

  it.live("tells a page the site never answered on the network apart, as one whose stream it reset", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeSite((stream) => {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      })
      const { client } = yield* clientOf(site.certificates)
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.match(error.reason, /^it got no answer: /)
      assert.isTrue(error.unanswered)
    })))

  it.live("asks nothing of a host the Guard refuses", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeSite((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed(""))
      })
      const { client } = yield* clientOf(site.certificates, { allow: [] })
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.match(error.reason, /^the Guard refuses it: /)
      assert.strictEqual(site.asked.length, 0)
    })))

  it.live("fails a page that has not come by its time, naming no part of its URL", () =>
    Effect.scoped(Effect.gen(function*() {
      // Takes the request and never answers it.
      const site = yield* makeSite(() => undefined)
      const { client } = yield* clientOf(site.certificates)
      const started = performance.now()
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(300)))
      assert.isBelow(performance.now() - started, 3_000)
      assert.strictEqual(error.reason, "it ran out of time")
      assert.isFalse(error.unanswered)
      assert.strictEqual(site.asked.length, 1)
    })))
})
