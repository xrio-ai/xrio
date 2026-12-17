// SPDX-License-Identifier: AGPL-3.0-only

// Which answer box a query asks for, read from the query alone, so that a
// backend whose page read without a browser lacks that answer box asks for
// the page a browser gets instead, at no cost of a request.

/**
 * A query's word, as `pattern` gives it, not inside a longer word: letters
 * on neither side, so that a number may touch it, as in `100usd`.
 */
const word = (pattern: string) => new RegExp(String.raw`(?<!\p{L})(?:${pattern})(?!\p{L})`, "iu")

/** A currency as people type it: its code, its name or its sign. */
const currency = new RegExp(
  String
    .raw`(?<!\p{L})(?:usd|eur|gbp|jpy|cny|rmb|inr|cad|aud|nzd|chf|sek|nok|dkk|pln|czk|huf|rub|brl|mxn|zar|krw|hkd|sgd|aed|sar|ils|egp|thb|idr|myr|php|vnd|btc|eth|dollars?|euros?|pounds?|yen|yuan|rupees?|pesos?|francs?|rubles?|roubles?|reais|lira|dirhams?|riyals?|shekels?|bitcoins?)(?!\p{L})|[$€£¥₹₽₩]`,
  "giu"
)

/** A unit a conversion names. */
const unit = word(
  String
    .raw`km|kms|kilometers?|kilometres?|mi|miles?|m|meters?|metres?|cm|mm|ft|feet|foot|in|inch(?:es)?|yards?|yd|kg|kilograms?|g|grams?|lbs?|pounds?|oz|ounces?|stones?|l|liters?|litres?|ml|gallons?|gal|cups?|mph|kph|km/h|celsius|fahrenheit|kelvin|°[cf]|acres?|hectares?|ha`
)

/** "to" or "in", which a conversion asks with. */
const into = word("to|in")

const exchangeRate = word("exchange rate")
const weatherWords = word("weather|forecast|temperature")
/**
 * Words that make the weather a query's subject rather than a reading it
 * asks for: a comparison or an explanation of it, or a span longer than a
 * forecast's days.
 */
const weatherAsSubject = word(
  String
    .raw`differences?|vs|versus|compared?|comparison|meaning|definition|define|why|explain(?:ed)?|seasons?|seasonal|annual|yearly|years?|decades?|outlook|long[- ]range`
)
const factWords = word(
  String
    .raw`how (?:tall|old|far|big|long|high|deep)|height|population|capital|distance|elevation|age of|time in|what time is it|time zone|timezone`
)
const convert = word("convert")

/**
 * An answer box a results page shows above its results, by the part of the
 * page it is in: Bing's reader reads all three, and DuckDuckGo's a
 * currency's conversion alone.
 */
export type AnswerKind = "currency" | "weather" | "facts"

/**
 * The kinds of answer box, each with the queries that ask for it: a currency's conversion, for an amount or a second
 * currency, and "to" or "in"; a weather reading, but not where the weather is
 * the query's subject (`weatherAsSubject`); and a fact card, for a measure,
 * an age, a capital or a population, a conversion of units, by an amount or
 * by "convert" with a unit, or the time in a place.
 */
const answerKinds: ReadonlyArray<readonly [AnswerKind, (query: string) => boolean]> = [
  [
    "currency",
    (query) =>
      exchangeRate.test(query) ||
      (into.test(query) && (query.match(currency)?.length ?? 0) >= (/\d/.test(query) ? 1 : 2))
  ],
  ["weather", (query) => weatherWords.test(query) && !weatherAsSubject.test(query)],
  [
    "facts",
    (query) =>
      factWords.test(query) ||
      ((/\d/.test(query) || convert.test(query)) && into.test(query) && unit.test(query.replace(into, " ")))
  ]
]

/**
 * The kind of answer box `query` asks for, or none. As measured, the page
 * Bing sends a client that asks for any type (`*\/*`) holds no answer box,
 * while the page it sends a browser holds one for such queries, and
 * DuckDuckGo's page without scripts shows none, so a backend asks for these
 * as a browser gets them. A pure reading of the query alone, so that it
 * costs no request: one it misses gets the page without the answer box, and
 * one it takes wrongly only the browser's page.
 */
export const answerKindOf = (query: string): AnswerKind | undefined =>
  answerKinds.find(([, asksFor]) => asksFor(query))?.[0]
