// SPDX-License-Identifier: AGPL-3.0-only
// Posts BotD's verdict and each of its detections to the harness's fixture.
import BotD from "./botd.esm.js"
const post = (body) =>
  fetch(`/detectors${location.search}&detector=botd`, { method: "POST", body: JSON.stringify(body) })
try {
  const detector = await BotD.load({ monitoring: false })
  await post({ result: detector.detect(), detections: detector.getDetections() })
} catch (error) {
  await post({ error: String(error) })
}
