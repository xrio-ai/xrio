// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The parity harness's Persona pass: a Session with a Windows Persona, made
 * through `Xrio.createSessionContext` as production Sessions are, compared
 * with the reference only on what a Persona must not change.
 */
import type { Reading } from "./Browsers.ts"
import { type Flat, flatten } from "./Compare.ts"

/**
 * What the Persona pass compares: the API surface, native function sources
 * and error stacks of every scope; the profile's incognito probes; TLS and
 * HTTP/2; each request's method and header names in order, though not most
 * of their values, which the Persona sets; and the browser's identity, in
 * script and in headers alike: the full version, and the brands, against
 * the values expected of them. The rest a Persona sets, and its acceptance
 * tests check it.
 */
const structural = [
  /^page\.[^.]+\.(surface|native)\./,
  /^page\.[^.]+\.stack$/,
  /^page\.profile\./,
  /^network\./,
  /^requests\..+#\d+\.(method|names)$/,
  /^page\.[^.]+\.identity\.userAgentData\.(brands|high\.(brands|fullVersionList|uaFullVersion))$/,
  /^requests\..+#\d+\.header\.sec-ch-ua(-full-version|-full-version-list)?$/
]
/** Whether the Persona pass compares the path `path`: one of the structural paths above. */
export const personaCovers = (path: string) => structural.some((pattern) => pattern.test(path))

/**
 * Google Chrome's brands for the browser version `version`, a major version
 * or a full one, as Chromium's GenerateBrandVersionList gives them, which a
 * Persona Session reports: the major version seeds the made-up brand's
 * characters and version, and the order of the three
 * (components/embedder_support/user_agent_utils.cc). Chrome for Testing is
 * the unbranded Chromium build, with two brands, so it is not the branding
 * reference.
 */
const chromeBrands = (version: string) => {
  const seed = Number(version.split(".")[0])
  const characters = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"]
  const greaseVersion = ["8", "99", "24"][seed % 3] ?? "8"
  const grease = {
    brand: `Not${characters[seed % characters.length]}A${characters[(seed + 1) % characters.length]}Brand`,
    version: version.includes(".") ? `${greaseVersion}.0.0.0` : greaseVersion
  }
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  const order = orders[seed % orders.length] ?? [0, 1, 2]
  const listed = [grease, { brand: "Chromium", version }, { brand: "Google Chrome", version }]
  const shuffled: Array<{ readonly brand: string; readonly version: string }> = []
  listed.forEach((entry, index) => {
    shuffled[order[index] ?? index] = entry
  })
  return shuffled
}

/** Brands as the `Sec-CH-UA` headers send them. */
const brandHeader = (brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>) =>
  brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(", ")

/**
 * The brands Xrio Browser must report, for the browser version `version`, in
 * every scope that reports any and every request that sends them: the major
 * version in `brands` and `Sec-CH-UA`, and the full version in the full
 * version list and `Sec-CH-UA-Full-Version-List`.
 */
export const expectedBrands = (reading: Reading, version: string): ReadonlyMap<string, unknown> => {
  const major = version.split(".")[0] ?? version
  const expected = new Map<string, unknown>()
  for (const [path, value] of flatten(reading)) {
    const scope = /^page\.([^.]+)\.identity\.userAgentData\.brands$/.exec(path)?.[1]
    if (scope !== undefined) {
      const userAgentData = `page.${scope}.identity.userAgentData`
      expected.set(`${userAgentData}.brands`, chromeBrands(major))
      expected.set(`${userAgentData}.high.brands`, chromeBrands(major))
      expected.set(`${userAgentData}.high.fullVersionList`, chromeBrands(version))
    }
    // Every occurrence of the header, as the request sent it.
    const header = /^requests\..+#\d+\.header\.(sec-ch-ua|sec-ch-ua-full-version-list)$/.exec(path)?.[1]
    if (header !== undefined && Array.isArray(value)) {
      const brands = brandHeader(chromeBrands(header === "sec-ch-ua" ? major : version))
      expected.set(path, value.map(() => brands))
    }
  }
  return expected
}

/** Whether a reading presents Windows, as the Persona pass's Session must, or it compares nothing of a Persona. */
export const presentsWindows = (flat: Flat) => flat.get("page.main.identity.userAgentData.platform") === "Windows"

/**
 * What the languages pass compares: the languages each scope reports and
 * every request's Accept-Language, which a profile's preferred languages
 * set, and an off-the-record profile may rewrite.
 */
const languagePaths = [/^page\.[^.]+\.identity\.languages?$/, /^requests\..+#\d+\.header\.accept-language$/]

/** Whether the languages pass compares the path `path`. */
export const languagesCovers = (path: string) => languagePaths.some((pattern) => pattern.test(path))
