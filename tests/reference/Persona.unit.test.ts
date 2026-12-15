// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Reading } from "./Browsers.ts"
import { compare, flatten, passes } from "./Compare.ts"
import { expectedBrands, personaCovers, presentsWindows } from "./Persona.ts"

/** A reading whose page reads `main`, with `requests` and without connections. */
const reading = (main: object, requests: Reading["requests"] = []): Reading => ({
  version: "156.0.8078.80",
  report: { results: { main } },
  requests,
  network: { hellos: [], http2: [], abandoned: [] },
  proxied: [],
  elsewhere: [],
  detectors: {}
})

const brands = (major: string, full: string) => ({
  platform: "Windows",
  brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: major }, {
    brand: "Google Chrome",
    version: major
  }],
  high: {
    brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: major }, {
      brand: "Google Chrome",
      version: major
    }],
    fullVersionList: [{ brand: "Not:A-Brand", version: "8.0.0.0" }, { brand: "Chromium", version: full }, {
      brand: "Google Chrome",
      version: full
    }],
    uaFullVersion: full
  }
})

/** A reading with one request, which sends these identity hints. */
const sent = (full: string, list: string) =>
  reading({}, [{
    method: "GET",
    target: "site/fetch",
    from: "harness",
    headers: [
      ["sec-ch-ua", "\"Not:A-Brand\";v=\"8\", \"Chromium\";v=\"156\", \"Google Chrome\";v=\"156\""],
      ["sec-ch-ua-full-version", `"${full}"`],
      ["sec-ch-ua-full-version-list", list]
    ]
  }])

describe("the Persona pass", () => {
  it("covers what a Persona must not change, and leaves what it sets", () => {
    for (
      const path of [
        "page.main.surface.global",
        "page.sharedWorker.native.fetch",
        "page.main.stack",
        "page.profile.push",
        "network.tls.hellos",
        "requests.site/fetch#1.names",
        "requests.site/fetch#1.method",
        "page.main.identity.userAgentData.brands",
        "page.dedicatedWorker.identity.userAgentData.high.uaFullVersion",
        "requests.site/fetch#1.header.sec-ch-ua",
        "requests.site/fetch#1.header.sec-ch-ua-full-version",
        "requests.site/fetch#1.header.sec-ch-ua-full-version-list"
      ]
    ) assert.isTrue(personaCovers(path), path)
    for (
      const path of [
        "page.main.identity.platform",
        "page.main.identity.languages",
        "page.main.geometry.window.innerHeight",
        "page.main.values.graphics.webgl.unmaskedRenderer",
        "page.main.locale.dateTimeFormat.timeZone",
        "requests.site/fetch#1.header.accept-language",
        "requests.site/fetch#1.header.sec-ch-ua-platform",
        "page.main.identity.userAgentData.high.platformVersion"
      ]
    ) assert.isFalse(personaCovers(path), path)
  })

  it("expects Google Chrome's brands where Chrome for Testing has its own, and fails other brands", () => {
    const xrio = reading({ identity: { userAgentData: brands("156", "156.0.8078.80") } })
    const reference = reading({
      identity: {
        userAgentData: {
          platform: "Linux",
          brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: "156" }],
          high: { uaFullVersion: "156.0.8078.80" }
        }
      }
    })
    const expected = expectedBrands(xrio, "156.0.8078.80")
    assert.strictEqual(expected.size, 3)
    assert.isTrue(presentsWindows(flatten(xrio)))
    assert.isFalse(presentsWindows(flatten(reference)))
    const readings = { xrio, headful: reference, withoutInfobar: reference }
    assert.isTrue(passes(compare(readings, [], personaCovers, expected)))
    const unbranded = { ...readings, xrio: reading({ identity: { userAgentData: brands("153", "156.0.8078.80") } }) }
    assert.deepStrictEqual(
      compare(unbranded, [], personaCovers, expected).differences.map((difference) => difference.path),
      ["page.main.identity.userAgentData.brands", "page.main.identity.userAgentData.high.brands"]
    )
  })

  it("expects the brands Chromium seeds with the major version, as at 159", () => {
    const expected = expectedBrands(
      reading({ identity: { userAgentData: brands("159", "159.0.8154.59") } }),
      "159.0.8154.59"
    )
    assert.deepStrictEqual(expected.get("page.main.identity.userAgentData.brands"), [
      { brand: "Google Chrome", version: "159" },
      { brand: "Not/A)Brand", version: "8" },
      { brand: "Chromium", version: "159" }
    ])
    assert.deepStrictEqual(expected.get("page.main.identity.userAgentData.high.fullVersionList"), [
      { brand: "Google Chrome", version: "159.0.8154.59" },
      { brand: "Not/A)Brand", version: "8.0.0.0" },
      { brand: "Chromium", version: "159.0.8154.59" }
    ])
  })

  it("expects Google Chrome's brands in the headers too, and the reference's full version", () => {
    const chrome =
      "\"Not:A-Brand\";v=\"8.0.0.0\", \"Chromium\";v=\"156.0.8078.80\", \"Google Chrome\";v=\"156.0.8078.80\""
    const reference = sent("156.0.8078.80", "\"Not:A-Brand\";v=\"8.0.0.0\", \"Chromium\";v=\"156.0.8078.80\"")
    const xrio = sent("156.0.8078.80", chrome)
    const readings = { xrio, headful: reference, withoutInfobar: reference }
    assert.isTrue(passes(compare(readings, [], personaCovers, expectedBrands(xrio, "156.0.8078.80"))))
    const older = sent("153.0.0.1", chrome)
    assert.deepStrictEqual(
      compare({ ...readings, xrio: older }, [], personaCovers, expectedBrands(older, "156.0.8078.80")).differences.map((
        difference
      ) => difference.path),
      ["requests.site/fetch#1.header.sec-ch-ua-full-version"]
    )
  })
})
