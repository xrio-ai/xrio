// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Reading } from "./Browsers.ts"
import { compare, flatten, passes } from "./Compare.ts"
import { expectedBrands, personaCovers, presentsWindows } from "./Persona.ts"

/** A reading whose page reads `main`, with `requests` and without connections. */
const reading = (main: object, requests: Reading["requests"] = []): Reading => ({
  version: "154.0.8037.97",
  report: { results: { main } },
  requests,
  network: { hellos: [], http2: [], abandoned: [] },
  proxied: [],
  elsewhere: [],
  detectors: {}
})

const brands = (major: string, full: string) => ({
  platform: "Windows",
  brands: [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, {
    brand: "Not A(Brand",
    version: "99"
  }],
  high: {
    brands: [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, {
      brand: "Not A(Brand",
      version: "99"
    }],
    fullVersionList: [{ brand: "Chromium", version: full }, { brand: "Google Chrome", version: full }, {
      brand: "Not A(Brand",
      version: "99.0.0.0"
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
      ["sec-ch-ua", "\"Chromium\";v=\"154\", \"Google Chrome\";v=\"154\", \"Not A(Brand\";v=\"99\""],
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
    const xrio = reading({ identity: { userAgentData: brands("154", "154.0.8037.97") } })
    const reference = reading({
      identity: {
        userAgentData: {
          platform: "Linux",
          brands: [{ brand: "Not A(Brand", version: "99" }, { brand: "Chromium", version: "154" }],
          high: { uaFullVersion: "154.0.8037.97" }
        }
      }
    })
    const expected = expectedBrands(xrio, "154.0.8037.97")
    assert.strictEqual(expected.size, 3)
    assert.isTrue(presentsWindows(flatten(xrio)))
    assert.isFalse(presentsWindows(flatten(reference)))
    const readings = { xrio, headful: reference, withoutInfobar: reference }
    assert.isTrue(passes(compare(readings, [], personaCovers, expected)))
    const unbranded = { ...readings, xrio: reading({ identity: { userAgentData: brands("153", "154.0.8037.97") } }) }
    assert.deepStrictEqual(
      compare(unbranded, [], personaCovers, expected).differences.map((difference) => difference.path),
      ["page.main.identity.userAgentData.brands", "page.main.identity.userAgentData.high.brands"]
    )
  })

  it("expects Google Chrome's brands in the headers too, and the reference's full version", () => {
    const chrome =
      "\"Chromium\";v=\"154.0.8037.97\", \"Google Chrome\";v=\"154.0.8037.97\", \"Not A(Brand\";v=\"99.0.0.0\""
    const reference = sent("154.0.8037.97", "\"Not A(Brand\";v=\"99.0.0.0\", \"Chromium\";v=\"154.0.8037.97\"")
    const xrio = sent("154.0.8037.97", chrome)
    const readings = { xrio, headful: reference, withoutInfobar: reference }
    assert.isTrue(passes(compare(readings, [], personaCovers, expectedBrands(xrio, "154.0.8037.97"))))
    const older = sent("153.0.0.1", chrome)
    assert.deepStrictEqual(
      compare({ ...readings, xrio: older }, [], personaCovers, expectedBrands(older, "154.0.8037.97")).differences.map((
        difference
      ) => difference.path),
      ["requests.site/fetch#1.header.sec-ch-ua-full-version"]
    )
  })
})
