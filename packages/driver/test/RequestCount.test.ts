// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import * as RequestCount from "../src/RequestCount.ts"

const { briefMs, quietMs, silentMs } = RequestCount

/** The document every request of these tests is sent for. */
const documentUrl = "https://www.example.com/article"

/** A request of `type`, sent with `method` to `url`, for `documentUrl`. */
const sent = (
  type: string | undefined,
  method = "GET",
  url = "https://www.example.com/data"
): RequestCount.Sent => ({ type, method, url, documentUrl })

/** A POST of a script's to another Site, as a page reports to an analytics service. */
const toOtherSite = sent("Fetch", "POST", "https://collect.example.net/events")

/** The `Kind` of a script's POST to `url` from a document at `document`. */
const post = (url: string, document: string) =>
  RequestCount.kindOf({ type: "Fetch", method: "POST", url, documentUrl: document })

/**
 * A host under `site`, with `labels` before it: an IP address has no host
 * under it, and a name under `localhost` is a Site of its own.
 */
const host = (labels: ReadonlyArray<string>, site: string) =>
  site === "127.0.0.1" || site === "localhost" ? site : [...labels, site].join(".")

describe("RequestCount", () => {
  it("is idle with no request, and half a second after the last one ended", () => {
    const count = RequestCount.make()
    assert.isTrue(count.idle(0))
    count.sent("R1", sent("Fetch"), 0)
    assert.isFalse(count.idle(100))
    count.heard("R1", 100)
    count.ended("R1", 200)
    assert.isFalse(count.idle(200 + quietMs - 1))
    assert.isTrue(count.idle(200 + quietMs))
  })

  it("counts a request with no response however long it waits, so that a slow first call of a chain holds the wait", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    assert.isFalse(count.idle(3_200))
    assert.isFalse(count.dataIdle(3_200))
    // Its answer comes, and the next of the chain is sent at once.
    count.heard("R1", 3_200)
    count.ended("R1", 3_250)
    count.sent("R2", sent("Fetch"), 3_300)
    assert.isFalse(count.idle(3_300 + quietMs))
    assert.isFalse(count.dataIdle(3_300 + quietMs))
    count.ended("R2", 3_900)
    assert.isTrue(count.idle(3_900 + quietMs))
    assert.isTrue(count.dataIdle(3_900 + quietMs))
  })

  it("stops counting a body that went silent a second after its last data, though it never ends", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    count.heard("R1", 50)
    // Data keeps coming in chunks, each well within a second of the one before.
    for (const at of [400, 800, 1_200]) count.heard("R1", at)
    assert.isFalse(count.idle(1_200 + silentMs - 1))
    // Silent since: it stopped counting at 2_200, and the network is idle half a second later.
    assert.isFalse(count.idle(1_200 + silentMs + quietMs - 1))
    assert.isTrue(count.idle(1_200 + silentMs + quietMs))
    assert.isTrue(count.dataIdle(1_200 + silentMs + quietMs))
    // Its end, long after, changes nothing.
    count.ended("R1", 20_000)
    assert.isTrue(count.idle(20_000))
  })

  it("counts a silent body again once data comes for it again", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    count.heard("R1", 0)
    assert.isTrue(count.idle(silentMs + quietMs))
    count.heard("R1", 3_000)
    assert.isFalse(count.idle(3_000))
    assert.isTrue(count.idle(3_000 + silentMs + quietMs))
  })

  it("stops counting a beacon or a CORS preflight two seconds after it was sent, answered or not", () => {
    for (const type of ["Ping", "Preflight"]) {
      const count = RequestCount.make()
      count.sent("R1", sent(type), 0)
      assert.isFalse(count.idle(briefMs - 1), type)
      // It brings the page no data.
      assert.isTrue(count.dataIdle(0), type)
      assert.isFalse(count.idle(briefMs + quietMs - 1), type)
      assert.isTrue(count.idle(briefMs + quietMs), type)
    }
    // Answered and still sending data, it stops all the same.
    const count = RequestCount.make()
    count.sent("R1", sent("Ping"), 0)
    for (let at = 100; at <= 3_000; at += 100) count.heard("R1", at)
    assert.isTrue(count.idle(3_000))
    // Silent a second, it stopped at 1 s; data that comes as its two seconds end changes nothing.
    const late = RequestCount.make()
    late.sent("R1", sent("Ping"), 0)
    late.heard("R1", 0)
    late.heard("R1", briefMs)
    assert.isTrue(late.idle(briefMs))
  })

  it("counts a request of a script's, a POST to its document's own Site among them, until it is answered, as a site's API can answer late", () => {
    for (const type of ["Fetch", "XHR", undefined]) {
      const count = RequestCount.make()
      count.sent("R1", sent(type, "POST", "https://api.example.com/graphql"), 0)
      assert.isFalse(count.idle(10_000), String(type))
      assert.isFalse(count.dataIdle(10_000), String(type))
      count.heard("R1", 10_000)
      count.ended("R1", 10_100)
      assert.isTrue(count.idle(10_100 + quietMs), String(type))
    }
  })

  it("stops counting a POST to another Site that has had no response two seconds after it was sent, counting it as one that can bring data until then", () => {
    const count = RequestCount.make()
    count.sent("R1", toOtherSite, 0)
    assert.isFalse(count.idle(briefMs - 1))
    assert.isFalse(count.dataIdle(briefMs - 1))
    assert.isFalse(count.idle(briefMs + quietMs - 1))
    assert.isTrue(count.idle(briefMs + quietMs))
    assert.isTrue(count.dataIdle(briefMs + quietMs))
    // Its end, with no response, changes nothing.
    count.ended("R1", 20_000)
    assert.isTrue(count.idle(20_000))
  })

  it("counts a POST to another Site again once its response comes after its two seconds, so that the data it brings is waited for", () => {
    const count = RequestCount.make()
    count.sent("R1", toOtherSite, 0)
    // Its headers come at 2.2 s, before the network has been idle half a second, and its body until 3.5 s.
    count.heard("R1", 2_200)
    assert.isFalse(count.idle(briefMs + quietMs))
    assert.isFalse(count.dataIdle(briefMs + quietMs))
    for (const at of [2_800, 3_400]) count.heard("R1", at)
    count.ended("R1", 3_500)
    assert.isFalse(count.idle(3_500 + quietMs - 1))
    assert.isTrue(count.idle(3_500 + quietMs))
    // One answered long after the network went idle counts again from then, as a body gone silent does.
    const late = RequestCount.make()
    late.sent("R1", toOtherSite, 0)
    assert.isTrue(late.idle(10_000))
    late.heard("R1", 10_000)
    assert.isFalse(late.idle(10_000))
    assert.isTrue(late.idle(10_000 + silentMs + quietMs))
  })

  it("counts a POST to another Site answered within two seconds as any other request, so that the data it brings is waited for", () => {
    const count = RequestCount.make()
    count.sent("R1", toOtherSite, 0)
    count.heard("R1", briefMs - 1)
    // Its body keeps coming, past its two seconds.
    for (let at = briefMs - 1; at <= 5_000; at += 500) count.heard("R1", at)
    assert.isFalse(count.idle(5_000))
    assert.isFalse(count.dataIdle(5_000))
    count.ended("R1", 5_100)
    assert.isFalse(count.idle(5_100 + quietMs - 1))
    assert.isTrue(count.idle(5_100 + quietMs))
  })

  it("counts a POST to the document's own Site, on another host of it, until it is answered", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("XHR", "POST", "https://api.example.com/search"), 0)
    assert.isFalse(count.idle(30_000))
    assert.isFalse(count.dataIdle(30_000))
  })

  it("starts a redirected request over, as the type it goes on with", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Ping"), 0)
    count.heard("R1", 1_500)
    count.sent("R1", sent("Fetch"), 1_500)
    assert.isFalse(count.idle(briefMs + quietMs + 1_000))
    count.ended("R1", 4_000)
    assert.isTrue(count.idle(4_000 + quietMs))
  })

  it("ignores the events of requests it was never told were sent", () => {
    const count = RequestCount.make()
    count.heard("R9", 0)
    count.ended("R9", 0)
    assert.isTrue(count.idle(0))
  })

  it("tells a document quiet once none of its requests counted for half a second after its load, and still so once its scripts ask for more", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    count.ended("R1", 1_000)
    // Idle from 1_500, before the load: not quiet, since the document has not loaded.
    assert.isFalse(count.quietSinceLoad(1_600))
    count.loaded(1_700)
    // Idle already, though only for a whole half second after the load.
    assert.isFalse(count.quietSinceLoad(1_700 + quietMs - 1))
    assert.isTrue(count.quietSinceLoad(1_700 + quietMs))
    count.sent("R2", sent("Fetch"), 2_300)
    assert.isFalse(count.idle(2_300))
    assert.isTrue(count.quietSinceLoad(2_300))
  })

  it("keeps a document from quiet whose load handler asks for its data, as a frame that holds the load past its own requests can leave it idle then", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    count.ended("R1", 1_000)
    count.loaded(5_000)
    // The load handler's request, a moment after the load, answered nine seconds later.
    count.sent("R2", sent("Fetch"), 5_010)
    assert.isFalse(count.quietSinceLoad(14_000))
    count.heard("R2", 14_000)
    count.ended("R2", 14_010)
    assert.isFalse(count.quietSinceLoad(14_010 + quietMs - 1))
    assert.isTrue(count.quietSinceLoad(14_010 + quietMs))
  })

  it("tells a document not quiet whose request was sent before its load, until that request has ended half a second", () => {
    const count = RequestCount.make()
    count.sent("R1", sent("Fetch"), 0)
    count.loaded(0)
    assert.isFalse(count.quietSinceLoad(10_000))
    count.ended("R1", 10_000)
    assert.isFalse(count.quietSinceLoad(10_000 + quietMs - 1))
    // Idle at 10_500, though a request sent then ends that stretch at once.
    count.sent("R2", sent("Fetch"), 10_000 + quietMs)
    assert.isTrue(count.quietSinceLoad(10_600))
    // Its load, told again, moves nothing.
    count.loaded(20_000)
    assert.isTrue(count.quietSinceLoad(20_000))
  })

  it.prop(
    "tells a document quiet exactly when no request counted for a half second all after its load",
    [
      Requests,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12_000 })),
      Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: 12_000 })
      )
    ],
    ([made, a, b]) => {
      const [load, now] = a <= b ? [a, b] : [b, a]
      const requests = endedAfterData(made)
      const count = RequestCount.make()
      // The load comes after the events of its own millisecond, which the half second after it holds all the same.
      const events = [...eventsUntil(count, requests, now), { at: load, order: 3, apply: () => count.loaded(load) }]
        .toSorted((x, y) => x.at - y.at || x.order - y.order)
      for (const { apply } of events) apply()
      // One pass over the moments, the latest one some request counted at kept as it goes: quiet once a moment
      // half a second or more after the load comes with no request counted in the half second before it.
      let model = false
      let lastCounted = -Infinity
      for (let moment = 0; moment <= now && !model; moment++) {
        if (moment - load >= quietMs && moment - lastCounted > quietMs) model = true
        if (requests.some((request) => counts(request, moment))) lastCounted = moment
      }
      assert.strictEqual(count.quietSinceLoad(now), model, JSON.stringify({ requests, load, now }))
    }
  )

  it.prop(
    "is idle exactly when no request counted at any moment of the last half second, by the rules on each",
    [Requests, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12_000 }))],
    ([made, now]) => {
      const requests = endedAfterData(made)
      const count = RequestCount.make()
      for (const { apply } of eventsUntil(count, requests, now)) apply()
      assert.strictEqual(count.idle(now), idleAt(requests, now, false), JSON.stringify({ requests, now }))
      assert.strictEqual(count.dataIdle(now), idleAt(requests, now, true), JSON.stringify({ requests, now }))
    }
  )
})

describe("RequestCount.kindOf", () => {
  it("tells a beacon or a preflight, a POST to another Site, and any other request apart", () => {
    const cases: ReadonlyArray<readonly [RequestCount.Sent, RequestCount.Kind]> = [
      [sent("Ping", "POST", "https://collect.example.net/"), "brief"],
      [sent("Preflight", "OPTIONS", "https://api.example.net/"), "brief"],
      [toOtherSite, "postToOtherSite"],
      [sent("XHR", "POST", "https://example.net/"), "postToOtherSite"],
      [sent(undefined, "POST", "https://collect.example.net/"), "postToOtherSite"],
      // A GET to another Site, as for a script or a picture, is waited for.
      [sent("Fetch", "GET", "https://cdn.example.net/data.json"), "awaited"],
      // The document's own Site, by any of its hosts, its scheme or its port.
      [sent("Fetch", "POST", "https://example.com/api"), "awaited"],
      [sent("Fetch", "POST", "http://api.example.com:8080/api"), "awaited"],
      [sent("Fetch", "POST", "https://WWW.Example.COM./api"), "awaited"]
    ]
    for (const [request, kind] of cases) assert.strictEqual(RequestCount.kindOf(request), kind, JSON.stringify(request))
  })

  it("reads Sites by the Public Suffix List, its private suffixes included, and a host with no registrable domain as a Site of its own", () => {
    assert.strictEqual(post("https://news.bbc.co.uk/", "https://www.bbc.co.uk/"), "awaited")
    assert.strictEqual(post("https://shop.co.uk/", "https://www.bbc.co.uk/"), "postToOtherSite")
    assert.strictEqual(post("https://bob.github.io/", "https://alice.github.io/"), "postToOtherSite")
    assert.strictEqual(post("http://localhost:3000/", "http://127.0.0.1:3000/"), "postToOtherSite")
    assert.strictEqual(post("http://127.0.0.1:4000/", "http://127.0.0.1:3000/"), "awaited")
    assert.strictEqual(post("http://[::1]:3000/", "http://[::1]:4000/"), "awaited")
  })

  it("counts a POST as awaited when its document's Site or its own is not known", () => {
    for (
      const [url, document] of [
        ["https://collect.example.net/", "about:blank"],
        ["https://collect.example.net/", ""],
        ["https://collect.example.net/", "data:text/html,<p>"],
        ["not a URL", documentUrl]
      ] as const
    ) {
      assert.strictEqual(
        RequestCount.kindOf({ type: "Fetch", method: "POST", url, documentUrl: document }),
        "awaited",
        `${url} from ${document}`
      )
    }
  })

  it.prop(
    "counts a POST to any host under the document's Site as awaited, and one to any host under another Site as a POST to another Site",
    [
      Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/))).check(
        Schema.isMaxLength(3)
      ),
      Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/))).check(
        Schema.isMaxLength(3)
      ),
      Schema.Literals(["example.com", "bbc.co.uk", "alice.github.io", "shop.test", "127.0.0.1", "localhost"]),
      Schema.Literals(["example.com", "bbc.co.uk", "alice.github.io", "shop.test", "127.0.0.1", "localhost"])
    ],
    ([documentLabels, requestLabels, documentSite, requestSite]) => {
      const request = {
        type: "Fetch",
        method: "POST",
        url: `https://${host(requestLabels, requestSite)}/collect`,
        documentUrl: `https://${host(documentLabels, documentSite)}/`
      }
      assert.strictEqual(
        RequestCount.kindOf(request),
        requestSite === documentSite ? "awaited" : "postToOtherSite",
        JSON.stringify(request)
      )
    }
  )

  it.prop(
    "counts no request but a POST as one to another Site, whatever its URLs",
    [Schema.String, Schema.String, Schema.String, Schema.UndefinedOr(Schema.String)],
    ([method, url, document, type]) => {
      const kind = RequestCount.kindOf({ type, method, url, documentUrl: document })
      if (method !== "POST") assert.notStrictEqual(kind, "postToOtherSite")
    }
  )
})

/** A request as the property test makes it: when it is sent, when data for it comes, and when it ends, if it does. */
interface Made {
  readonly kind: RequestCount.Kind
  readonly sentAt: number
  readonly heard: ReadonlyArray<number>
  readonly endsAfter: number | undefined
}

const Requests = Schema.Array(
  Schema.Struct({
    kind: Schema.Literals(["brief", "postToOtherSite", "awaited"]),
    sentAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_000 })),
    // Offsets from its sending, in any order: each is a time data came, the earliest its response.
    heard: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000 }))).check(
      Schema.isMaxLength(4)
    ),
    endsAfter: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6_000 })))
  })
).check(Schema.isMaxLength(5))

/** `made` with only the data that comes before each request ends, as the page's network reports it. */
const endedAfterData = (made: ReadonlyArray<Made>): ReadonlyArray<Made> =>
  made.map((request) => ({
    ...request,
    heard: request.heard.filter((after) => request.endsAfter === undefined || after < request.endsAfter)
  }))

/** Every event of `requests` up to `until`, told to `count` in order of time, as the page's network reports them. */
const eventsUntil = (count: RequestCount.RequestCount, requests: ReadonlyArray<Made>, until: number) =>
  requests.flatMap((request, index) => {
    const id = `R${index}`
    const { endsAfter, sentAt } = request
    return [
      { at: sentAt, order: 0, apply: () => count.sent(id, sentAs[request.kind], sentAt) },
      ...request.heard.map((after) => ({
        at: sentAt + after,
        order: 1,
        apply: () => count.heard(id, sentAt + after)
      })),
      ...(endsAfter === undefined ? [] : [{
        at: sentAt + endsAfter,
        order: 2,
        apply: () => count.ended(id, sentAt + endsAfter)
      }])
    ]
  }).filter(({ at }) => at <= until).toSorted((a, b) => a.at - b.at || a.order - b.order)

/**
 * Whether, from the definition, none of `requests`, or with `data` none but
 * beacons and preflights, counted at any moment of the half second up to `moment`.
 */
const idleAt = (requests: ReadonlyArray<Made>, moment: number, data: boolean): boolean => {
  for (let at = Math.max(0, moment - quietMs); at <= moment; at++) {
    if (requests.some((request) => (!data || request.kind !== "brief") && counts(request, at))) return false
  }
  return true
}

/** A request of each kind the property tests make. */
const sentAs: Readonly<Record<RequestCount.Kind, RequestCount.Sent>> = {
  brief: sent("Ping", "POST"),
  postToOtherSite: toOtherSite,
  awaited: sent("Fetch")
}

/**
 * Whether `request` counts at `moment`, from the definition: sent and not yet
 * ended, its latest data, if any came, less than `silentMs` before; for a
 * beacon or a preflight, open less than `briefMs`, its data after it unheard;
 * and for a POST to another Site, open less than `briefMs` or answered by
 * `moment`.
 */
const counts = (request: Made, moment: number): boolean => {
  if (moment < request.sentAt) return false
  if (request.endsAfter !== undefined && moment >= request.sentAt + request.endsAfter) return false
  const heard = request.heard.map((after) => request.sentAt + after).filter((at) => at <= moment)
  const capped = moment >= request.sentAt + briefMs &&
    (request.kind === "brief" || (request.kind === "postToOtherSite" && heard.length === 0))
  return !capped && (heard.length === 0 || moment < Math.max(...heard) + silentMs)
}
