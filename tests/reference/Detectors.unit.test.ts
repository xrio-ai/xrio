// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { detectorFiles, detectorNames, detectorPaths, summarize } from "./Detectors.ts"

describe("summarize", () => {
  it("keeps CreepJS's flags in order, its count of lies and the APIs that lied", () => {
    const posted = {
      headless: {
        likeHeadless: { noTaskbar: true, hasSwiftShader: true },
        headless: { webDriverIsOn: false },
        stealth: { hasIframeProxy: false },
        headlessRating: 0
      },
      lies: { totalLies: 2, data: { "Navigator.prototype.platform": ["a"], "Screen.prototype.width": ["b"] } }
    }
    assert.deepStrictEqual(summarize("creepjs", posted), {
      likeHeadless: { hasSwiftShader: true, noTaskbar: true },
      headless: { webDriverIsOn: false },
      stealth: { hasIframeProxy: false },
      totalLies: 2,
      lies: ["Navigator.prototype.platform", "Screen.prototype.width"]
    })
  })

  it("keeps each of BotD's detections, not its verdict", () => {
    const posted = {
      result: { bot: true, botKind: "headless_chrome" },
      detections: { detectWebDriver: { bot: true, botKind: "headless_chrome" }, detectAppVersion: { bot: false } }
    }
    assert.deepStrictEqual(summarize("botd", posted), {
      detections: { detectAppVersion: false, detectWebDriver: true }
    })
  })

  it("keeps whether each of fpscanner's checks found something, not its aggregate", () => {
    const posted = {
      fastBotDetection: true,
      fastBotDetectionDetails: { hasWebdriver: { detected: false, severity: "high" }, isUTC: { detected: true } }
    }
    assert.deepStrictEqual(summarize("fpscanner", posted), { checks: { hasWebdriver: false, isUTC: true } })
  })

  it("keeps a library's own failure, and calls anything else not its output", () => {
    assert.deepStrictEqual(summarize("botd", { error: "BotD failed" }), { error: "BotD failed" })
    assert.deepStrictEqual(summarize("creepjs", { headless: {} }), { error: "not CreepJS's output" })
    assert.deepStrictEqual(summarize("fpscanner", "text"), { error: "not fpscanner's output" })
  })
})

describe("detectorFiles", () => {
  it("serves each library's page and its capture script under its path", () => {
    for (const name of detectorNames) {
      assert.isDefined(detectorFiles[detectorPaths[name]], name)
      assert.isDefined(detectorFiles[`${detectorPaths[name]}capture.js`], name)
    }
    // CreepJS's page loads the capture script after the application.
    assert.include(detectorFiles["/docs/"]?.[1], "<script src=\"capture.js\" defer></script></body>")
  })
})
