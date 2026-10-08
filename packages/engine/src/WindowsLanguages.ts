// SPDX-License-Identifier: AGPL-3.0-only
import type { PersonaFonts, PersonaSpeech } from "@xrio/contract"

type Pack = PersonaFonts["packs"][number]
type Voice = PersonaSpeech["voices"][number]

/** What Windows installs with a display language: its font pack, if it has one, and its voices. */
export interface WindowsLanguage {
  /** The language tag of the voices, such as `de-DE`, or `en-US` for a language without voices of its own. */
  readonly tag: string
  readonly pack: Pack | undefined
  /** In the order Chrome lists them; the first is the default. */
  readonly voices: ReadonlyArray<Voice>
}

/**
 * Windows' voices for each language with them, from Microsoft's table
 * (https://support.microsoft.com/en-us/windows/appendix-a-supported-languages-and-voices-4486e345-7730-53da-fcfe-55cc64300f01),
 * by the names Chrome lists: "Microsoft", the voice, and the language as the
 * voice names it, which is not always Windows' name for it ("Korean
 * (Korean)", "Arabic (Saudi)", plain "Swedish"). Two differ from the table:
 * Hortense is spelled with an s, and Japanese also has Sayaka
 * (https://bel-itigo.com/javascript-text-to-speech/). Norwegian's is as
 * Chrome lists it on Windows. No source gives the language part of the names
 * for Austrian German, Belgian Dutch, Finnish and Tamil, so theirs are
 * assumed to be the name Microsoft's online voices give the locale, as in
 * Edge's "Microsoft Ingrid Online (Natural) - German (Austria)". The voices
 * here have that name in 36 of the 45 other languages.
 */
const voiceNames: ReadonlyArray<readonly [tag: string, language: string, voices: ReadonlyArray<string>]> = [
  ["ar-EG", "Arabic (Egypt)", ["Hoda"]],
  ["ar-SA", "Arabic (Saudi)", ["Naayf"]],
  ["bg-BG", "Bulgarian (Bulgaria)", ["Ivan"]],
  ["ca-ES", "Catalan (Catalan)", ["Herena"]],
  ["cs-CZ", "Czech (Czech Republic)", ["Jakub"]],
  ["da-DK", "Danish (Denmark)", ["Helle"]],
  ["de-AT", "German (Austria)", ["Michael"]],
  ["de-CH", "German (Switzerland)", ["Karsten"]],
  ["de-DE", "German (Germany)", ["Hedda", "Katja", "Stefan"]],
  ["el-GR", "Greek (Greece)", ["Stefanos"]],
  ["en-AU", "English (Australia)", ["Catherine", "James"]],
  ["en-CA", "English (Canada)", ["Linda", "Richard"]],
  ["en-GB", "English (United Kingdom)", ["George", "Hazel", "Susan"]],
  ["en-IE", "English (Ireland)", ["Sean"]],
  ["en-IN", "English (India)", ["Heera", "Ravi"]],
  ["en-US", "English (United States)", ["David", "Mark", "Zira"]],
  ["es-ES", "Spanish (Spain)", ["Helena", "Laura", "Pablo"]],
  ["es-MX", "Spanish (Mexico)", ["Raul", "Sabina"]],
  ["fi-FI", "Finnish (Finland)", ["Heidi"]],
  ["fr-CA", "French (Canada)", ["Caroline", "Claude"]],
  ["fr-CH", "French (Switzerland)", ["Guillaume"]],
  ["fr-FR", "French (France)", ["Hortense", "Julie", "Paul"]],
  ["he-IL", "Hebrew (Israel)", ["Asaf"]],
  ["hi-IN", "Hindi (India)", ["Hemant", "Kalpana"]],
  ["hr-HR", "Croatian (Croatia)", ["Matej"]],
  ["hu-HU", "Hungarian (Hungary)", ["Szabolcs"]],
  ["id-ID", "Indonesian (Indonesia)", ["Andika"]],
  ["it-IT", "Italian (Italy)", ["Cosimo", "Elsa"]],
  ["ja-JP", "Japanese (Japan)", ["Ayumi", "Haruka", "Ichiro", "Sayaka"]],
  ["ko-KR", "Korean (Korean)", ["Heami"]],
  ["ms-MY", "Malay (Malaysia)", ["Rizwan"]],
  ["nb-NO", "Norwegian (Bokmål)", ["Jon"]],
  ["nl-BE", "Dutch (Belgium)", ["Bart"]],
  ["nl-NL", "Dutch (Netherlands)", ["Frank"]],
  ["pl-PL", "Polish (Poland)", ["Adam", "Paulina"]],
  ["pt-BR", "Portuguese (Brazil)", ["Daniel", "Maria"]],
  ["pt-PT", "Portuguese (Portugal)", ["Helia"]],
  ["ro-RO", "Romanian (Romania)", ["Andrei"]],
  ["ru-RU", "Russian (Russia)", ["Irina", "Pavel"]],
  ["sk-SK", "Slovak (Slovakia)", ["Filip"]],
  ["sl-SI", "Slovenian (Slovenia)", ["Lado"]],
  ["sv-SE", "Swedish", ["Bengt"]],
  ["ta-IN", "Tamil (India)", ["Valluvar"]],
  ["th-TH", "Thai (Thailand)", ["Pattara"]],
  ["tr-TR", "Turkish (Turkey)", ["Tolga"]],
  ["vi-VN", "Vietnamese (Vietnam)", ["An"]],
  ["zh-CN", "Chinese (Simplified, PRC)", ["Huihui", "Kangkang", "Yaoyao"]],
  ["zh-HK", "Chinese (Traditional, Hong Kong S.A.R.)", ["Danny", "Tracy"]],
  ["zh-TW", "Chinese (Traditional, Taiwan)", ["Hanhan", "Yating", "Zhiwei"]]
]

// A Windows installed in one language lists that language's voices only, in
// alphabetical order, the first being the default: "David, Mark, Zira" in US
// English, as measured with Chrome 154 on Windows 11.
const voicesByTag: ReadonlyMap<string, ReadonlyArray<Voice>> = new Map(
  voiceNames.map(([tag, language, voices]) => [
    tag,
    voices.toSorted().map((voice) => ({ name: `Microsoft ${voice} - ${language}`, lang: tag }))
  ])
)

/**
 * Norwegian and Nynorsk have Bokmål's voices, Windows' only Norwegian ones
 * (judgment).
 */
const voiceLanguage = (language: string) => language === "no" || language === "nn" ? "nb" : language

/**
 * The voices a language's other regions get, for languages with voices in
 * several regions: a Luxembourger's German Windows has Germany's voices, and
 * Latin America's Spanish has Mexico's. Judgment, where Windows has no voices
 * for the region. A language with voices in one region gets that region's.
 */
const mainRegion: ReadonlyMap<string, string> = new Map([
  ["ar", "ar-EG"],
  ["de", "de-DE"],
  ["en", "en-US"],
  ["es", "es-MX"],
  ["fr", "fr-FR"],
  ["nl", "nl-NL"],
  ["pt", "pt-BR"]
])
const onlyRegion: ReadonlyMap<string, string> = new Map(
  voiceNames.map(([tag]) => [tag.split("-")[0] ?? tag, tag] as const).filter(([language]) =>
    voiceNames.filter(([tag]) => tag.startsWith(`${language}-`)).length === 1
  )
)

/**
 * The font pack for each writing system, as Microsoft names the font
 * capabilities by script (`Language.Fonts.Arab` and so on), which Windows adds
 * with a language written in it:
 * https://learn.microsoft.com/en-us/windows-hardware/manufacture/desktop/features-on-demand-language-fod
 */
const packByScript: ReadonlyMap<string, Pack> = new Map([
  ["Arab", "arabic"],
  ["Beng", "bangla"],
  ["Cans", "canadianAboriginal"],
  ["Cher", "cherokee"],
  ["Deva", "devanagari"],
  ["Ethi", "ethiopic"],
  ["Gujr", "gujarati"],
  ["Guru", "gurmukhi"],
  ["Hans", "chineseSimplified"],
  ["Hant", "chineseTraditional"],
  ["Hebr", "hebrew"],
  ["Jpan", "japanese"],
  ["Khmr", "khmer"],
  ["Knda", "kannada"],
  ["Kore", "korean"],
  ["Laoo", "lao"],
  ["Mlym", "malayalam"],
  ["Orya", "odia"],
  ["Sinh", "sinhala"],
  ["Syrc", "syriac"],
  ["Taml", "tamil"],
  ["Telu", "telugu"],
  ["Thai", "thai"]
])

/** Arabic for Syria gets the Syriac fonts in Microsoft's table, not the Arabic ones. */
const packFor = ({ language, region, script }: Intl.Locale): Pack | undefined =>
  language === "ar" && region === "SY" ? "syriac" : script === undefined ? undefined : packByScript.get(script)

/**
 * Chinese voices: Cantonese has Hong Kong's Cantonese voices wherever it is
 * spoken; Simplified Chinese has the mainland's, and Traditional Chinese has
 * Hong Kong's in Hong Kong and Macao and Taiwan's elsewhere.
 */
const chineseVoices = ({ language, region, script }: Intl.Locale) => {
  if (language === "yue") return "zh-HK"
  if (script !== "Hant") return "zh-CN"
  return region === "HK" || region === "MO" ? "zh-HK" : "zh-TW"
}

/**
 * A language tag with its aliases replaced and its likely script and region
 * added, by Unicode's data in the runtime's ICU: `iw-IL` is `he-Hebr-IL`,
 * `cmn-TW` is `zh-Hant-TW` and `pa-PK` is `pa-Arab-PK`. Extensions and
 * private use, such as the calendar in `en-u-ca-gregory`, are dropped.
 * Undefined for a string that is not a language tag.
 */
const maximized = (tag: string): Intl.Locale | undefined => {
  try {
    return new Intl.Locale(tag.replaceAll("_", "-")).maximize()
  } catch {
    return undefined
  }
}

/**
 * What Windows installs when its display language is `tag`, the Session's
 * first language: the font pack of its script, and the voices of the language
 * and region, else of the language's main region, else US English's for a
 * language Windows has no voices for, as on a Windows installed in English
 * (judgment). Undefined for a string that is not a language tag.
 */
export const windowsLanguage = (tag: string): WindowsLanguage | undefined => {
  const locale = maximized(tag)
  if (locale === undefined) return undefined
  const { region } = locale
  const language = voiceLanguage(locale.language)
  const candidates = language === "zh" || language === "yue"
    ? [chineseVoices(locale)]
    : [`${language}-${region}`, mainRegion.get(language), onlyRegion.get(language)]
  const voiceTag = candidates.find((candidate) => candidate !== undefined && voicesByTag.has(candidate)) ?? "en-US"
  return { tag: voiceTag, pack: packFor(locale), voices: voicesByTag.get(voiceTag) ?? [] }
}
