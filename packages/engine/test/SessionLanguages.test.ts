// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { CountryCode } from "xrio-contract"
import { acceptLanguageOf, exitLanguages, sessionLanguages, windowsLocale } from "../src/SessionLanguages.ts"

const country = Schema.decodeSync(CountryCode)

describe("sessionLanguages", () => {
  it.each<readonly [string, ReadonlyArray<string>]>([
    ["DE", ["de-DE", "de", "en-US", "en"]],
    ["AT", ["de-DE", "de", "en-US", "en"]],
    ["CH", ["de-DE", "de", "en-US", "en"]],
    ["US", ["en-US", "en"]],
    ["CA", ["en-GB", "en-US", "en"]],
    ["LR", ["en-US", "en"]],
    ["NZ", ["en-GB", "en-US", "en"]],
    ["GB", ["en-GB", "en-US", "en"]],
    ["AU", ["en-GB", "en-US", "en"]],
    ["IN", ["en-GB", "en-US", "en"]],
    ["PH", ["en-US", "en"]],
    ["KE", ["en-GB", "en-US", "en"]],
    ["ES", ["es-ES", "es"]],
    ["MX", ["es-419", "es"]],
    ["AR", ["es-419", "es"]],
    ["BR", ["pt-BR", "pt", "en-US", "en"]],
    ["PT", ["pt-PT", "pt", "en-US", "en"]],
    ["AO", ["pt-PT", "pt", "en-US", "en"]],
    ["CN", ["zh-CN", "zh"]],
    ["TW", ["zh-TW", "zh", "en-US", "en"]],
    ["HK", ["zh-TW", "zh", "en-US", "en"]],
    ["MO", ["zh-TW", "zh", "en-US", "en"]],
    ["SG", ["en-GB", "en-US", "en"]],
    ["ME", ["en-US", "en"]],
    ["IS", ["en-US", "en"]],
    ["JP", ["ja", "en-US", "en"]],
    ["RU", ["ru-RU", "ru", "en-US", "en"]],
    ["NO", ["nb-NO", "nb", "no", "nn", "en-US", "en"]],
    ["BE", ["nl-NL", "nl", "en-US", "en"]],
    ["JO", ["ar", "en-US", "en"]],
    ["RS", ["sr-RS", "sr", "en-US", "en"]],
    ["MY", ["en-US", "en"]]
  ])("gives a Session in %s the languages Chrome starts with there: %j", (code, languages) => {
    assert.deepStrictEqual(sessionLanguages(country(code)), languages)
  })
})

describe("windowsLocale", () => {
  it.each<readonly [string, string]>([
    ["DE", "de-Latn-DE"],
    ["AT", "de-Latn-AT"],
    ["HK", "zh-Hant-HK"],
    ["JP", "ja-Jpan-JP"],
    ["IN", "en-Latn-IN"],
    ["JO", "ar-Arab-JO"]
  ])("installs Windows in %s in %s", (code, locale) => {
    assert.strictEqual(windowsLocale(country(code)), locale)
  })
})

describe("A Direct exit's languages as a request sends them", () => {
  it("are a country's Session's languages, or US English for an exit in no known country", () => {
    const france = Schema.decodeSync(CountryCode)("FR")
    assert.deepStrictEqual(exitLanguages(france), sessionLanguages(france))
    assert.deepStrictEqual(exitLanguages(undefined), ["en-US", "en"])
  })

  it("are written as Chrome writes Accept-Language, each a tenth lower, down to 0.1", () => {
    // As a Session on an exit in France sent them, read from the request it made.
    assert.strictEqual(
      acceptLanguageOf(exitLanguages(Schema.decodeSync(CountryCode)("FR"))),
      "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7"
    )
    assert.strictEqual(acceptLanguageOf(["en-US"]), "en-US")
    const many = Array.from({ length: 12 }, (_, index) => `x${index}`)
    assert.strictEqual(acceptLanguageOf(many).split(",").at(-1), "x11;q=0.1")
  })
})
