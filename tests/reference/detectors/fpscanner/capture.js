// SPDX-License-Identifier: AGPL-3.0-only
// Posts fpscanner's verdict and each of its checks to the harness's fixture.
import FingerprintScanner from "./fpScanner.es.js"
const post = (body) =>
  fetch(`/detectors${location.search}&detector=fpscanner`, { method: "POST", body: JSON.stringify(body) })
try {
  const result = await new FingerprintScanner().collectFingerprint({ encrypt: false })
  await post({ fastBotDetection: result.fastBotDetection, fastBotDetectionDetails: result.fastBotDetectionDetails })
} catch (error) {
  await post({ error: String(error) })
}
