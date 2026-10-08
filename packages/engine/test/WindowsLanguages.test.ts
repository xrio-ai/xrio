// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { PersonaSpeech } from "@xrio/contract"
import { Schema } from "effect"
import { windowsLanguage } from "../src/WindowsLanguages.ts"

/** What Windows installs for a locale whose voices are known. */
const known = (tag: string) => {
  const language = windowsLanguage(tag)
  assert.isDefined(language, tag)
  return language
}

const voiceNames = (tag: string) => known(tag).voices.map((voice) => voice.name)

// Every language with voices of its own.
const tagsWithVoices = [
  "ar-EG",
  "ar-SA",
  "bg-BG",
  "ca-ES",
  "cs-CZ",
  "da-DK",
  "de-AT",
  "de-CH",
  "de-DE",
  "el-GR",
  "en-AU",
  "en-CA",
  "en-GB",
  "en-IE",
  "en-IN",
  "en-US",
  "es-ES",
  "es-MX",
  "fi-FI",
  "fr-CA",
  "fr-CH",
  "fr-FR",
  "he-IL",
  "hi-IN",
  "hr-HR",
  "hu-HU",
  "id-ID",
  "it-IT",
  "ja-JP",
  "ko-KR",
  "ms-MY",
  "nb-NO",
  "nl-BE",
  "nl-NL",
  "pl-PL",
  "pt-BR",
  "pt-PT",
  "ro-RO",
  "ru-RU",
  "sk-SK",
  "sl-SI",
  "sv-SE",
  "ta-IN",
  "th-TH",
  "tr-TR",
  "vi-VN",
  "zh-CN",
  "zh-HK",
  "zh-TW"
]

describe("windowsLanguage", () => {
  it("lists a language's voices in alphabetical order, as Chrome names them", () => {
    assert.deepStrictEqual(known("en-US"), {
      tag: "en-US",
      pack: undefined,
      voices: [
        { name: "Microsoft David - English (United States)", lang: "en-US" },
        { name: "Microsoft Mark - English (United States)", lang: "en-US" },
        { name: "Microsoft Zira - English (United States)", lang: "en-US" }
      ]
    })
    assert.deepStrictEqual(voiceNames("fr-FR"), [
      "Microsoft Hortense - French (France)",
      "Microsoft Julie - French (France)",
      "Microsoft Paul - French (France)"
    ])
  })

  it("adds the font pack of a language whose script needs one", () => {
    const japanese = known("ja-JP")
    assert.strictEqual(japanese.pack, "japanese")
    assert.deepStrictEqual(japanese.voices.map((voice) => voice.name), [
      "Microsoft Ayumi - Japanese (Japan)",
      "Microsoft Haruka - Japanese (Japan)",
      "Microsoft Ichiro - Japanese (Japan)",
      "Microsoft Sayaka - Japanese (Japan)"
    ])
    assert.strictEqual(known("ko-KR").pack, "korean")
    assert.strictEqual(known("th-TH").pack, "thai")
    assert.strictEqual(known("de-DE").pack, undefined)
  })

  it.each<readonly [string, string]>([
    ["de-LU", "de-DE"],
    ["de", "de-DE"],
    ["es-AR", "es-MX"],
    ["en-NZ", "en-US"],
    ["ru", "ru-RU"],
    ["ru-UA", "ru-RU"],
    ["ja", "ja-JP"],
    ["RU-ru", "ru-RU"],
    ["pt_PT", "pt-PT"],
    ["en-u-ca-gregory", "en-US"],
    ["en-CA-u-ca-gregory", "en-CA"],
    ["de-x-ch", "de-DE"],
    ["de-AT", "de-AT"],
    ["nl-BE", "nl-BE"],
    ["nl-SR", "nl-NL"],
    ["nl", "nl-NL"],
    ["fi", "fi-FI"],
    ["ta-LK", "ta-IN"],
    ["sr-Latn-RS", "en-US"]
  ])("gives %s the voices of %s", (tag, voiceTag) => {
    assert.strictEqual(known(tag).tag, voiceTag)
  })

  it.each<readonly [string, string, string]>([
    ["zh-CN", "zh-CN", "chineseSimplified"],
    ["zh-SG", "zh-CN", "chineseSimplified"],
    ["zh-Hans-CN", "zh-CN", "chineseSimplified"],
    ["zh-TW", "zh-TW", "chineseTraditional"],
    ["zh-Hant", "zh-TW", "chineseTraditional"],
    ["zh-HK", "zh-HK", "chineseTraditional"],
    ["zh-Hant-HK", "zh-HK", "chineseTraditional"],
    ["zh-MO", "zh-HK", "chineseTraditional"],
    ["zh-Hans-HK", "zh-CN", "chineseSimplified"],
    ["zh-Hant-SG", "zh-TW", "chineseTraditional"]
  ])("gives Chinese %s the voices of %s and the %s pack", (tag, voiceTag, pack) => {
    const chinese = known(tag)
    assert.strictEqual(chinese.tag, voiceTag)
    assert.strictEqual(chinese.pack, pack)
  })

  it("gives a language without voices US English's, and still its script's pack", () => {
    const persian = known("fa-IR")
    assert.strictEqual(persian.tag, "en-US")
    assert.strictEqual(persian.pack, "arabic")
    assert.strictEqual(known("uk-UA").tag, "en-US")
    assert.strictEqual(known("uk-UA").pack, undefined)
    assert.strictEqual(known("pa-IN").pack, "gurmukhi")
    assert.strictEqual(known("pa-Arab-PK").pack, "arabic")
  })

  it.each<readonly [string, string | undefined]>([
    ["ku-Arab-IQ", "arabic"],
    ["ku-TR", undefined],
    ["prs-AF", "arabic"],
    ["sd-Arab-PK", "arabic"],
    ["sd-Deva-IN", "devanagari"],
    ["iu-Cans-CA", "canadianAboriginal"],
    ["iu-Latn-CA", undefined],
    ["ar-SY", "syriac"],
    ["ar-SA", "arabic"],
    ["chr-Cher-US", "cherokee"],
    ["sr-Cyrl-RS", undefined]
  ])("gives %s the font pack of its script, %s, by Microsoft's table", (tag, pack) => {
    assert.strictEqual(known(tag).pack, pack)
  })

  it.each(["nb", "no", "nn-NO"])("gives Norwegian %s Bokmål's voice, Windows' only Norwegian one", (tag) => {
    assert.deepStrictEqual(known(tag), {
      tag: "nb-NO",
      pack: undefined,
      voices: [{ name: "Microsoft Jon - Norwegian (Bokmål)", lang: "nb-NO" }]
    })
  })

  it("gives Tamil its voice and the Tamil pack", () => {
    assert.deepStrictEqual(known("ta-IN"), {
      tag: "ta-IN",
      pack: "tamil",
      voices: [{ name: "Microsoft Valluvar - Tamil (India)", lang: "ta-IN" }]
    })
  })

  it.each<readonly [string, string]>([
    ["iw-IL", "he-IL"],
    ["in-ID", "id-ID"],
    ["mo-MD", "ro-RO"]
  ])("reads the deprecated code in %s as its replacement, with the voices of %s", (tag, voiceTag) => {
    assert.strictEqual(known(tag).tag, voiceTag)
  })

  it("gives Hebrew under its deprecated code the Hebrew pack", () => {
    assert.strictEqual(known("iw-IL").pack, "hebrew")
  })

  it.each<readonly [string, string]>([
    ["cmn-TW", "zh-TW"],
    ["zh-Hant-TW", "zh-TW"],
    ["pa-PK", "pa-Arab-PK"],
    ["iu-CA", "iu-Cans-CA"],
    ["yue-HK", "zh-HK"],
    ["prs-AF", "fa-AF"]
  ])("treats %s as its equivalent %s", (tag, equivalent) => {
    assert.deepStrictEqual(known(tag), known(equivalent))
  })

  it.each<readonly [string, string]>([
    ["yue", "chineseTraditional"],
    ["yue-CN", "chineseSimplified"],
    ["yue-TW", "chineseTraditional"]
  ])("gives Cantonese %s Hong Kong's Cantonese voices and the %s pack of its script", (tag, pack) => {
    const cantonese = known(tag)
    assert.strictEqual(cantonese.tag, "zh-HK")
    assert.strictEqual(cantonese.pack, pack)
  })

  it("knows nothing for a string that is not a language tag", () => {
    assert.isUndefined(windowsLanguage("x-foo"))
    assert.isUndefined(windowsLanguage(""))
  })

  it("gives every language with voices its own in a region without any, such as Antarctica", () => {
    for (const language of new Set(tagsWithVoices.map((tag) => tag.split("-")[0]))) {
      assert.isTrue(known(`${language}-AQ`).tag.startsWith(`${language}-`), language)
    }
  })

  it("gives every language with voices voices the Persona can hold", () => {
    for (const tag of tagsWithVoices) {
      const language = known(tag)
      assert.strictEqual(language.tag, tag)
      assert.isTrue(language.voices.length > 0, tag)
      assert.isTrue(Schema.is(PersonaSpeech)({ voices: language.voices }), tag)
      assert.isTrue(language.voices.every((voice) => voice.lang === tag), tag)
    }
  })
})
