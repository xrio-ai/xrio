// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { acceptLanguages, desktopLocales, render } from "../scripts/ChromeLocales.ts"

// The shape of Chromium's build/config/locales.gni, cut down.
const gni = (all: string, extended: string) =>
  `pseudolocales = [\n  "ar-XB",\n]\nall_chrome_locales =\n    [\n${all}\n    ] + pseudolocales\n` +
  `if (is_ios) {\n  all_chrome_locales -= [\n    "es-419",\n  ]\n  all_chrome_locales += [\n    "es-MX",\n  ]\n}\n` +
  `extended_locales = [\n${extended}\n]\nplatform_pak_locales -= extended_locales\n`

const Tag = Schema.String.check(Schema.isPattern(/^[a-z]{2,3}(?:-[A-Z]{2})?$/))
const Tags = Schema.NonEmptyArray(Tag).check(Schema.isMaxLength(6))
const Comment = Schema.String.check(Schema.isPattern(/^[a-zA-Z" -]{0,24}$/))

describe("desktopLocales", () => {
  it("lists Chrome's locales without the extended ones, ignoring comments and other platforms' lists", () => {
    const text = gni(
      `      "de",\n      "es-419",  # "es-MX" in iOS\n      "fr-CA",\n      "he",  # "iw" in .xml\n      "zh-HK",`,
      `  "fr-CA",\n  "zh-HK",`
    )
    assert.deepStrictEqual(desktopLocales(text), ["de", "es-419", "he"])
  })

  it("finds no locales in a file without both lists", () => {
    assert.isUndefined(desktopLocales(`all_chrome_locales = [ "de" ]`))
    assert.isUndefined(desktopLocales(`extended_locales = [ "zh-HK" ]`))
  })

  it.prop(
    "reads the same locales whatever the comments quote",
    [Tags, Comment],
    ([tags, comment]) => {
      const plain = tags.map((tag) => `      "${tag}",`).join("\n")
      const commented = tags.map((tag) => `      "${tag}",  # ${comment}`).join("\n")
      assert.deepStrictEqual(desktopLocales(gni(commented, "")), desktopLocales(gni(plain, "")))
      assert.deepStrictEqual(desktopLocales(gni(plain, "")), tags)
    }
  )
})

describe("acceptLanguages", () => {
  it("reads the English default from the .grd", () => {
    const grd = `<message name="IDS_ACCEPT_LANGUAGES" use_name_for_id="true">\n        en-US,en\n      </message>`
    assert.deepStrictEqual(acceptLanguages(grd), ["en-US", "en"])
  })

  it("finds no languages in a translation without the message", () => {
    assert.isUndefined(acceptLanguages(`<translation id="IDS_DEFAULT_ENCODING">windows-1252</translation>`))
    assert.isUndefined(acceptLanguages(`<translation id="IDS_ACCEPT_LANGUAGES"></translation>`))
  })

  it.prop("reads every language of a translation, in order", [Tags], ([tags]) => {
    const xtb = `<translation id="IDS_ACCEPT_LANGUAGES">${tags.join(",")}</translation>`
    assert.deepStrictEqual(acceptLanguages(xtb), tags)
  })
})

describe("render", () => {
  it("writes each interface language with its languages, under Chromium's license", () => {
    const text = render([["de", ["de-DE", "de", "en-US", "en"]], ["ja", ["ja", "en-US", "en"]]])
    assert.include(text, "// SPDX-License-Identifier: BSD-3-Clause")
    assert.include(text, `  ["de", ["de-DE", "de", "en-US", "en"]],\n  ["ja", ["ja", "en-US", "en"]]\n]`)
  })
})
