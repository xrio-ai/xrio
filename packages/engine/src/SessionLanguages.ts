// SPDX-License-Identifier: AGPL-3.0-only
import type { CountryCode } from "xrio-contract"
import { chromeLocales } from "./generated/chromeLocales.ts"

const startingLanguages: ReadonlyMap<string, ReadonlyArray<string>> = new Map(chromeLocales)

/**
 * Countries whose Windows is mostly in English although their likeliest
 * language is another: Unicode's data names Hindi for India, Urdu for
 * Pakistan, Filipino for the Philippines and Swahili for Kenya. Judgment.
 */
const englishWindows: ReadonlySet<string> = new Set(["IN", "KE", "PH", "PK"])

/**
 * The regions whose English Chrome matches to US English. Chrome's matcher
 * (base/i18n/language_tag_matcher.cc) follows ICU's locale fallback, where
 * these regions fall back straight to "en" and every other region through
 * "en-001" to British English (parentLocales in the ICU data Chromium ships,
 * third_party/icu/source/data/misc/supplementalData.txt). The matcher then
 * moves Canada to British English and Liberia to US English.
 */
const usEnglish: ReadonlySet<string> = new Set([
  "AE",
  "AS",
  "BI",
  "GU",
  "JP",
  "LR",
  "MH",
  "MP",
  "PH",
  "PR",
  "UM",
  "US",
  "VI"
])

// The Americas (UN M49 region 019), where Spanish matches Latin America's and
// Portuguese Brazil's in Unicode's language matching ($americas).
const americas: ReadonlySet<string> = new Set([
  "AG",
  "AI",
  "AR",
  "AW",
  "BB",
  "BL",
  "BM",
  "BO",
  "BQ",
  "BR",
  "BS",
  "BZ",
  "CA",
  "CL",
  "CO",
  "CR",
  "CU",
  "CW",
  "DM",
  "DO",
  "EC",
  "FK",
  "GD",
  "GF",
  "GL",
  "GP",
  "GS",
  "GT",
  "GY",
  "HN",
  "HT",
  "JM",
  "KN",
  "KY",
  "LC",
  "MF",
  "MQ",
  "MS",
  "MX",
  "NI",
  "PA",
  "PE",
  "PM",
  "PR",
  "PY",
  "SR",
  "SV",
  "SX",
  "TC",
  "TT",
  "US",
  "UY",
  "VC",
  "VE",
  "VG",
  "VI"
])

/**
 * The interface language Chrome picks for a Windows in `locale`, among those
 * it ships on Windows: the one it names exactly, else the one ICU's fallback
 * reaches. Latin America's Spanish falls back to "es-419", Portuguese outside
 * Brazil to "pt-PT", and Traditional Chinese to "zh-TW", the only Traditional
 * Chinese interface on Windows. A script other than the language's usual
 * one, such as Serbian in Latin script, falls back to no interface, and Chrome
 * then uses US English.
 */
const chromeLocale = ({ language, region, script }: Intl.Locale): string => {
  const exact = `${language}-${region}`
  if (startingLanguages.has(exact)) return exact
  switch (language) {
    case "en":
      return region !== undefined && usEnglish.has(region) ? "en-US" : "en-GB"
    case "es":
      return region !== undefined && americas.has(region) ? "es-419" : "es"
    case "pt":
      return region !== undefined && americas.has(region) ? "pt-BR" : "pt-PT"
    case "zh":
      return script === "Hant" ? "zh-TW" : "zh-CN"
  }
  const usual = new Intl.Locale(language).maximize().script
  return script === usual && startingLanguages.has(language) ? language : "en-US"
}

/** The locale Windows is in, in `country`: the country's likeliest language by Unicode's likely subtags. */
const windowsIn = (country: CountryCode): Intl.Locale =>
  new Intl.Locale(`${englishWindows.has(country) ? "en" : "und"}-${country}`).maximize()

/**
 * The language a Session's Windows is installed in when its Exit IP is in
 * `country`, such as `de-Latn-AT` for Austria or `zh-Hant-HK` for Hong Kong:
 * what a library device is completed with, for its font pack and voices.
 */
export const windowsLocale = (country: CountryCode): string => windowsIn(country).baseName

/**
 * The languages of a Session whose Exit IP is in `country`: those
 * a new Chrome profile starts with on a Windows in `windowsLocale(country)`,
 * such as `de-DE, de, en-US, en` for Austria.
 */
export const sessionLanguages = (country: CountryCode): ReadonlyArray<string> =>
  startingLanguages.get(chromeLocale(windowsIn(country))) ?? ["en-US", "en"]

/**
 * The languages a Session presents when its Exit IP is in `country`, as
 * `sessionLanguages` gives them, or US English when the country is not
 * known: what the Session Pool gives a Session that presents a device.
 */
export const exitLanguages = (country: CountryCode | undefined): ReadonlyArray<string> =>
  country === undefined ? ["en-US", "en"] : sessionLanguages(country)

/**
 * `languages` as Chrome writes them in `Accept-Language`: the first alone,
 * each after it with a quality a tenth lower, down to 0.1, such as
 * `de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7`.
 */
export const acceptLanguageOf = (languages: ReadonlyArray<string>): string =>
  languages.map((language, index) => index === 0 ? language : `${language};q=${Math.max(10 - index, 1) / 10}`)
    .join(",")
