// SPDX-License-Identifier: AGPL-3.0-only
import type { Allowed } from "./Compare.ts"

/** What Chrome for Testing grants a page that asks for Widevine with the probe's configuration. */
const widevineGranted = `granted ${
  JSON.stringify({
    audioCapabilities: [{ contentType: "audio/mp4; codecs=\"mp4a.40.2\"", encryptionScheme: null, robustness: "" }],
    distinctiveIdentifier: "not-allowed",
    initDataTypes: ["cenc"],
    label: "",
    persistentState: "not-allowed",
    sessionTypes: ["temporary"],
    videoCapabilities: [{ contentType: "video/mp4; codecs=\"avc1.42E01E\"", encryptionScheme: null, robustness: "" }]
  })
}`

/** What Chrome refuses a model session with on a machine short of disk, measured in Chrome. */
export const lowDiskRefusal =
  "NotSupportedError: The model was available but there was not an execution config available " +
  "for the feature."

/**
 * The differences between Xrio Browser and the reference that the harness
 * accepts, each at one path, with its category and reason. An entry no
 * difference matches fails the run, so the list never outlives its reasons.
 */
export const allowed: ReadonlyArray<Allowed> = [
  ...["main", "sameSiteFrame", "crossSiteFrame"].map((scope): Allowed => ({
    path: `page.${scope}.identity.webdriver`,
    xrio: false,
    reference: true,
    category: "reference",
    reason: "Stock Chromium reports automation when it is controlled over a pipe, as the harness controls the " +
      "reference; a person's Chrome reports false, and Xrio Browser does so on purpose"
  })),
  // A cross-site frame may not ask for any key system, in either browser.
  ...["main", "sameSiteFrame"].map((scope): Allowed => ({
    path: `page.${scope}.values.keySystems.com.widevine.alpha`,
    xrio: "NotSupportedError",
    reference: widevineGranted,
    category: "tell",
    reason: "Chrome for Testing ships Widevine's CDM, as Google Chrome installs it, and Xrio Browser loads only " +
      "one its user supplies, which the harness does not: a page that asks for Widevine is refused"
  })),
  // Every launch the harness makes names no update server of the user's own.
  ...["main", "sameSiteFrame"].flatMap((scope) =>
    ["languageModel", "summarizer"].flatMap((model) =>
      ([["availability", "unavailable"], ["create", lowDiskRefusal]] as const).map(([call, xrio]): Allowed => ({
        path: `page.${scope}.values.onDeviceModel.${model}.${call}`,
        xrio,
        reference: "pending",
        category: "intended",
        reason: "Xrio Browser downloads no component unless its user names an update server, so it can never " +
          "install the on-device model, and answers as Chrome does on a machine without the disk for it; Chrome " +
          "for Testing, which reports unlimited disk, waits for a model manifest it cannot download, as Chrome " +
          "does on a machine with the disk when Google's update server cannot be reached"
      }))
    )
  ),
  // The fingerprinting libraries read the reference's automation flag, as the webdriver entries above do.
  ...([
    ["botd.detections.detectWebDriver", false, true],
    ["creepjs.headless.webDriverIsOn", false, true],
    ["fpscanner.checks.hasWebdriver", false, true],
    ["fpscanner.checks.hasWebdriverIframe", false, true],
    ["fpscanner.checks.hasWebdriverWritable", false, true]
  ] as const).map(([path, xrio, reference]): Allowed => ({
    path: `detectors.${path}`,
    xrio,
    reference,
    category: "reference",
    reason: "Stock Chromium reports automation when it is controlled over a pipe, as the harness controls the " +
      "reference, and the libraries read that flag; a person's Chrome reports false, and so does Xrio Browser"
  }))
]
