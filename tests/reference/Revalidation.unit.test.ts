// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Reading } from "./Browsers.ts"
import { compare, passes } from "./Compare.ts"
import type { RecordedRequest } from "./Fixture.ts"
import { personaCovers } from "./Persona.ts"
import { expectedRevalidation } from "./Revalidation.ts"

/** A reading of `requests` alone, whose page read nothing. */
const reading = (requests: ReadonlyArray<RecordedRequest>, proxied: Reading["proxied"] = []): Reading => ({
  version: "154.0.8037.97",
  report: { results: {} },
  requests,
  network: { hellos: [], http2: [], abandoned: [] },
  proxied,
  elsewhere: [],
  detectors: {}
})

const request = (
  target: string,
  headers: ReadonlyArray<readonly [string, string]>
): RecordedRequest => ({ method: "GET", target, headers, from: "browser" })

const navigation = [["Sec-Fetch-Mode", "navigate"], ["Sec-Fetch-Dest", "document"]] as const
const firstVisit = (target: string) =>
  request(target, [["Host", "site"], ["Connection", "keep-alive"], ["User-Agent", "Chrome"], ...navigation])
const reloadVisit = (target: string) =>
  request(target, [
    ["Host", "site"],
    ["Connection", "keep-alive"],
    ["Cache-Control", "max-age=0"],
    ["User-Agent", "Chrome"],
    ...navigation
  ])
const http2 = (cacheControl: boolean) =>
  request("tls-site/tls", [
    [":method", "GET"],
    [":path", "/tls"],
    ...(cacheControl ? [["cache-control", "max-age=0"] as const] : []),
    ["user-agent", "Chrome"],
    ["sec-fetch-dest", "document"]
  ])
const frame = request("site/frame", [["Host", "site"], ["Connection", "keep-alive"], ["Sec-Fetch-Dest", "iframe"]])

describe("the revalidation a Session's navigations carry", () => {
  it("expects a reload's Cache-Control on each top-level navigation, where Chrome's reload sends it", () => {
    const reference = reading([firstVisit("site/"), http2(false), frame])
    const xrio = reading([reloadVisit("site/"), http2(true), frame])
    const expected = expectedRevalidation(reference)
    assert.deepStrictEqual([...expected.keys()].toSorted(), [
      "requests.site/#1.header.cache-control",
      "requests.site/#1.names",
      "requests.tls-site/tls#1.header.cache-control",
      "requests.tls-site/tls#1.names"
    ])
    const readings = { xrio, headful: reference, withoutInfobar: reference }
    assert.isTrue(passes(compare(readings, [], () => true, expected)))
    // Without the header, or with it elsewhere, each navigation differs.
    const firstVisits = { ...readings, xrio: reference }
    assert.deepStrictEqual(compare(firstVisits, [], () => true, expected).differences.map(({ path }) => path), [
      "requests.site/#1.header.cache-control",
      "requests.site/#1.names",
      "requests.tls-site/tls#1.header.cache-control",
      "requests.tls-site/tls#1.names"
    ])
    const misplaced = request("site/", [
      ["Cache-Control", "max-age=0"],
      ["Host", "site"],
      ["Connection", "keep-alive"],
      ["User-Agent", "Chrome"],
      ...navigation
    ])
    const moved = { ...readings, xrio: reading([misplaced, http2(true), frame]) }
    assert.deepStrictEqual(compare(moved, [], () => true, expected).differences.map(({ path }) => path), [
      "requests.site/#1.names"
    ])
  })

  it("expects nothing of a request whose destination is a frame", () => {
    const reference = reading([frame])
    assert.strictEqual(expectedRevalidation(reference).size, 0)
    const withHeader = request("site/frame", [
      ["Host", "site"],
      ["Connection", "keep-alive"],
      ["Cache-Control", "max-age=0"],
      ["Sec-Fetch-Dest", "iframe"]
    ])
    const readings = { xrio: reading([withHeader]), headful: reference, withoutInfobar: reference }
    assert.isFalse(passes(compare(readings, [], () => true, expectedRevalidation(reference))))
  })

  it("places it after the proxy's own headers, and after Host where the upstream proxy moved Connection", () => {
    const toProxy = request("site/", [["Host", "site"], ["Proxy-Connection", "keep-alive"], ...navigation])
    const forwarded = request("site/", [["Host", "site"], ...navigation, ["Connection", "close"]])
    const expected = expectedRevalidation(reading([forwarded], [{ ...toProxy, credentials: true }]))
    assert.deepStrictEqual(expected.get("proxy.GET site/#1.names"), [
      "Host",
      "Proxy-Connection",
      "Cache-Control",
      "Sec-Fetch-Mode",
      "Sec-Fetch-Dest"
    ])
    assert.deepStrictEqual(expected.get("requests.site/#1.names"), [
      "Host",
      "Cache-Control",
      "Sec-Fetch-Mode",
      "Sec-Fetch-Dest",
      "Connection"
    ])
  })

  it("leaves to the Persona pass only the names it covers", () => {
    const reference = reading([firstVisit("site/")])
    const readings = { xrio: reading([reloadVisit("site/")]), headful: reference, withoutInfobar: reference }
    const expected = expectedRevalidation(reference)
    assert.isTrue(passes(compare(readings, [], personaCovers, expected)))
    assert.isFalse(passes(compare(readings, [], personaCovers)))
    // Another value in the header's place: the Persona pass, which covers
    // names and not this header's value, passes, and a pass that covers it
    // does not.
    const noCache = request("site/", [
      ["Host", "site"],
      ["Connection", "keep-alive"],
      ["Cache-Control", "no-cache"],
      ["User-Agent", "Chrome"],
      ...navigation
    ])
    const otherValue = { ...readings, xrio: reading([noCache]) }
    assert.isTrue(passes(compare(otherValue, [], personaCovers, expected)))
    assert.deepStrictEqual(compare(otherValue, [], () => true, expected).differences.map(({ path }) => path), [
      "requests.site/#1.header.cache-control"
    ])
  })
})
