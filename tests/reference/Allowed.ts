// SPDX-License-Identifier: AGPL-3.0-only
import type { Allowed, Flat, Intermittent } from "./Compare.ts"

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
    reason: "Chrome for Testing ships Widevine's CDM, as Google Chrome installs it, and Xrio Browser has none: " +
      "a page that asks for Widevine is refused until Xrio Browser can load a CDM its user supplies"
  })),
  ...[8, 16, 32].map((size): Allowed => ({
    path: `page.profile.cache.${size} MiB`,
    xrio: false,
    reference: true,
    category: "tell",
    reason: "A Session's BrowserContext is off the record, and its HTTP cache, held in memory, keeps no response " +
      "this large, where a regular profile's keeps it: an incognito tell until Sessions have disk-backed storage"
  })),
  {
    path: "page.profile.push",
    xrio: "AbortError",
    reference: "NotAllowedError",
    category: "tell",
    reason: "Off the record, Chrome has no push service and aborts a subscription, where a regular profile asks " +
      "for permission, which headless Chrome denies: an incognito tell until Sessions answer as a regular profile does"
  },
  {
    path: "page.profile.notification.when",
    xrio: "after a delay",
    reference: "at once",
    category: "tell",
    reason: "Off the record, Chrome denies a notification permission request after a delay, where headless " +
      "Chrome's regular profile denies it at once: an incognito tell until Sessions answer as a regular profile does"
  },
  ...([
    ["storage.cacheStorage", 5_242_974, 5_243_392],
    ["storage.indexedDb", 5_328_896, 5_252_913],
    ["opfs.writesWithin100ms", false, true],
    ["opfs.readsWithin20ms", false, true]
  ] as const).map(([path, xrio, reference]): Allowed => ({
    path: `page.profile.${path}`,
    xrio,
    reference,
    category: "tell",
    reason: "A Session's BrowserContext is off the record, and keeps its storage in memory, which accounts for " +
      "Cache Storage and IndexedDB differently and makes synchronous OPFS access many times slower than a regular " +
      "profile's on disk: an incognito tell until Sessions have disk-backed storage"
  })),
  // The reference has the field-trial state Chrome's stable configuration
  // gives every user (FieldTrials.ts), which Xrio Browser is yet to present.
  ...["main", "sameSiteFrame", "crossSiteFrame"].map((scope): Allowed => ({
    path: `page.${scope}.values.xslt`,
    xrio: "div",
    reference: "p",
    category: "tell",
    reason: "Chromium's default puts a warning banner before an XSLT result, which Chrome's stable configuration " +
      "turns off for every user, until Xrio Browser presents that state"
  })),
  // The cross-site frame is on localhost, which is not on the list.
  ...["main", "sameSiteFrame"].map((scope): Allowed => ({
    path: `page.${scope}.values.unload`,
    xrio: true,
    reference: false,
    category: "tell",
    reason: "Chrome's stable configuration denies unload handlers on a list of hosts the fixture's 127.0.0.1 is on, " +
      "for every user, and Chromium's default allows them, until Xrio Browser presents that state"
  })),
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

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const json = (value: unknown) => JSON.stringify(value)

/** The paths of the n-th tunnel the upstream proxy opened to the TLS site, the origin the TLS probe loads. */
const tunnel = (n: number) => `proxy.CONNECT tls-site#${n}.`

/** The paths under `prefix`, without it, with their values, in their order. */
const under = (flat: Flat, prefix: string): ReadonlyArray<readonly [string, unknown]> =>
  [...flat].filter(([path]) => path.startsWith(prefix)).map(([path, value]) => [path.slice(prefix.length), value])

/**
 * The pre-shared key every recorded resumption offered, as the parser reads
 * it: one ticket of the fixture's TLS server, 192 bytes, and its binder, a
 * SHA-256 HMAC of 32 bytes. Each of the 16 resumptions in CI's retained
 * reports and the 2 of the live check had it.
 */
const knownPresharedKey = { identities: [192], binders: [32] }

/** Whether `resumption` is the ClientHello `full` with the known pre-shared key added, and nothing else changed. */
const addsOnlyKnownPresharedKey = (resumption: unknown, full: unknown) => {
  if (!isRecord(full)) return false
  const { extensions, extensionTypes } = full
  return isRecord(extensions) && Array.isArray(extensionTypes) &&
    json(resumption) === json({
        ...full,
        extensionTypes: [...extensionTypes, 41].toSorted((a, b) => Number(a) - Number(b)),
        extensions: { ...extensions, "41": knownPresharedKey }
      })
}

/**
 * Differences a run shows only sometimes, each accepted whole when it does,
 * which the Proxy Source pass alone uses: no other pass goes through the
 * upstream proxy.
 */
export const intermittent: ReadonlyArray<Intermittent> = [{
  name: "the reference's preconnect to the TLS site",
  category: "tell",
  reason: "A regular profile's loading predictor preconnects two sockets to a page's origin, and an off-the-record " +
    "one, as a Session's BrowserContext is, does not. When the second socket opens before the first connection's " +
    "HTTP/2 session is ready, as in some runs through the proxy, it resumes that session through a tunnel of its " +
    "own and is never used: an incognito tell until Sessions preconnect as a regular profile does",
  // The reference's one additional connection, a resumption of its one full
  // handshake's session, through one more tunnel to the TLS site than Xrio
  // Browser's, the same as its first; Xrio Browser made no resumption.
  explains: (xrio, reference) => {
    const fulls = reference.get("network.tls.hellos")
    const resumptions = reference.get("network.tls.resumptions")
    const second = under(reference, tunnel(2))
    const known = xrio.get("network.tls.connections.resumed") === 0 &&
      reference.get("network.tls.connections.resumed") === 1 &&
      Array.isArray(fulls) && fulls.length === 1 && Array.isArray(resumptions) && resumptions.length === 1 &&
      addsOnlyKnownPresharedKey(resumptions[0], fulls[0]) &&
      under(xrio, tunnel(1)).length > 0 && under(xrio, tunnel(2)).length === 0 &&
      second.length > 0 && under(reference, tunnel(3)).length === 0 &&
      json(second) === json(under(reference, tunnel(1)))
    return known
      ? ["network.tls.connections.resumed", "network.tls.resumptions", ...second.map(([rest]) => `${tunnel(2)}${rest}`)]
      : undefined
  }
}]
