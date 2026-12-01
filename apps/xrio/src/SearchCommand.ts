// SPDX-License-Identifier: AGPL-3.0-only
import {
  decodeSearchRequest,
  maxSearchLimit,
  maxSearchQueryLength,
  SearchBackendName,
  searchLimitByDefault,
  SearchRequest
} from "@xrio/contract"
import { ReadSearchResponse } from "@xrio/sdk/effect"
import { Effect, Redacted, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { jsonText, printableLine, writeOutput } from "./Output.ts"
import { fieldWhenGiven, timeoutFlag } from "./RequestFlags.ts"
import { engineFlags, type Refuse, withClient } from "./ThroughEngine.ts"

/**
 * `country` with its ASCII letters alone in upper case, so that a letter
 * whose upper case is two, as `ß`'s `SS`, cannot make a code the caller did
 * not type; and only when it is two code units long, as a code is, so that
 * a longer value, which the decoder refuses whatever its case, is not read
 * through before it is refused.
 */
export const countryCased = (country: string) =>
  country.length === 2 ? country.replace(/[a-z]/gu, (letter) => letter.toUpperCase()) : country

const searchFlags = {
  // Redacted, so that the wizard's previews of the command line show `<redacted>` for each word it prompts for,
  // as the query's words are written nowhere else.
  query: Argument.Redacted("query").pipe(
    Argument.atLeast(1),
    Argument.withDescription(
      `What to search for, up to ${maxSearchQueryLength} characters; several words are one query, joined by a space`
    )
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSearchLimit }))),
    Flag.withDefault(searchLimitByDefault),
    Flag.withDescription(
      `How many results to write, from 1 to ${maxSearchLimit}, ${searchLimitByDefault} by default; fewer when the search has fewer`
    )
  ),
  country: Flag.String("country").pipe(
    Flag.map(countryCased),
    Flag.optional,
    Flag.withDescription(
      "The country to search from, such as US: where the Exit IP is, and whose results to ask for; needs a Proxy Source that can choose"
    )
  ),
  language: Flag.String("language").pipe(
    Flag.optional,
    Flag.withDescription(
      "The language to ask for results in, two lowercase letters with a region in upper case after a hyphen when needed, such as en or pt-BR; without it, the Search Backend's own choice"
    )
  ),
  backend: Flag.Literals("backend", SearchBackendName.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      "The Search Backend to search with, and no other; without it, the one --search-backend names, or else the Engine's own"
    )
  ),
  timeout: timeoutFlag("the Search may take, every results page and attempt included"),
  ...engineFlags
}

type SearchInput = Command.Command.Config.Infer<typeof searchFlags>

/** The most of a query's text `queryOf` reads: one code unit past what the contract refuses by its length alone. */
const mostQueryRead = 2 * maxSearchQueryLength + 1

/**
 * The query `words` give, joined by a space, read no further than
 * `mostQueryRead` code units: the contract refuses a query of more than
 * twice `maxSearchQueryLength` code units by its length alone, before it
 * counts its characters, so a longer text is cut there, still refused, and
 * the rest of it, which may be as long as the system lets an argument be,
 * is not read.
 */
export const queryOf = (words: ReadonlyArray<string>) => {
  let query = ""
  for (const [index, word] of words.entries()) {
    const separator = index === 0 ? "" : " "
    // What is left of the bound once the separator is counted; at none, the separator alone still makes the query
    // long enough to be refused.
    const room = mostQueryRead - query.length - separator.length
    if (room < 0) break
    query += `${separator}${word.slice(0, room)}`
  }
  return query
}

/**
 * The request the command line asks for, as the Engine reads it, refused
 * (`Refuse`) before any Engine is reached where the contract's decoder
 * refuses it, as every interface decodes a Search: its refusal names the
 * field and quotes no part of the query, and its lines are kept. The query
 * is read only as far as `queryOf` reads it.
 */
const requestOf = (input: SearchInput) =>
  Effect.fn("xrio.search.request")(function*(refuse: Refuse) {
    const request = yield* decodeSearchRequest({
      query: queryOf(input.query.map(Redacted.value)),
      limit: input.limit,
      timeoutMs: input.timeout * 1000,
      ...fieldWhenGiven("country", input.country),
      ...fieldWhenGiven("language", input.language),
      ...fieldWhenGiven("backend", input.backend)
    }).pipe(Effect.catch((error) => refuse(error, true)))
    // Sent as JSON, its defaults filled in: the contract's own, which the Engine would apply.
    return yield* Effect.orDie(Schema.encodeEffect(SearchRequest)(request))
  })

/**
 * A result's or a sitelink's URL as a line's text: as the URL parser writes
 * it, which is what a browser follows, whose characters are all printable
 * ASCII, a control or any other character percent-encoded or, in a host,
 * encoded as the host's ASCII form, so that the text can be followed as it
 * is written. A backslash a URL's query holds stays one, where escaping it
 * as other text is escaped would make another URL. A text the parser cannot
 * read is written as other text is (`printableLine`): the client reads each
 * URL as an `HttpUrl`, which the parser reads, so no answer it gives holds
 * one; the branch keeps this from throwing should that reading change.
 */
const urlText = (url: string) => URL.canParse(url) ? new URL(url).href : printableLine(url)

/** `count` of `what`, a noun that takes an `s` for any number but one. */
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`

/**
 * The lines a Search's answer is written as without `--json`: which Search
 * Backend answered and how many results it gave; the answer the results
 * page showed above them, when it showed one; each result, its place and
 * title, its URL, its date and snippet when the page showed them, and its
 * sitelinks; then the questions people also ask and the related searches.
 * Every text is written on one line, its controls escaped
 * (`printableLine`), and each URL as the URL parser writes it (`urlText`),
 * since a results page's text is a site's: none starts a line of its own,
 * as another result's would, or acts on the terminal. A backend a newer Engine names is written as it gave it.
 */
function* answerLines(response: ReadSearchResponse): Iterable<string> {
  const { data, meta } = response
  const backend = printableLine(meta.backend)
  yield data.results.length === 0
    ? `No results from ${backend}`
    : `${counted(data.results.length, "result")} from ${backend}`
  if (data.answerBox !== undefined) yield* ["", `Answer: ${printableLine(data.answerBox)}`]
  for (const result of data.results) {
    yield* ["", `${result.position}. ${printableLine(result.title)}`, `   ${urlText(result.url)}`]
    const about = [result.date, result.snippet].filter((text) => text !== undefined).map(printableLine)
    if (about.length > 0) yield `   ${about.join(" · ")}`
    for (const sitelink of result.sitelinks ?? []) {
      yield `   - ${printableLine(sitelink.title)}: ${urlText(sitelink.url)}`
    }
  }
  for (
    const [heading, texts] of [["People also ask", data.peopleAlsoAsk], [
      "Related searches",
      data.relatedSearches
    ]] as const
  ) {
    if (texts.length > 0) yield* ["", `${heading}:`, ...texts.map((text) => `- ${printableLine(text)}`)]
  }
}

/**
 * Writes a Search's answer to standard output: with `--json` the envelope,
 * read as a client reads the Engine's answer, so that a value a newer Engine
 * gives, as a backend this `xrio` does not know, is written as the Engine
 * gave it; otherwise its lines (`answerLines`).
 */
const writeAnswer = Effect.fn("xrio.search.write")(function*(response: ReadSearchResponse, json: boolean) {
  if (json) {
    const encoded = yield* Schema.encodeEffect(ReadSearchResponse)(response).pipe(Effect.orDie)
    return yield* writeOutput(jsonText(JSON.stringify(encoded)))
  }
  return yield* writeOutput([...answerLines(response)].join("\n"))
})

/**
 * `xrio search <query>...`: searches the web through the running Engine,
 * found or started with this command's settings, and writes the results to
 * standard output (`writeAnswer`); an error ends `xrio` with its type's code,
 * as for every command that reaches the Engine (`withClient`).
 */
export const searchCommand = Command.make("search", searchFlags, (input) =>
  withClient(
    "xrio.search",
    input,
    requestOf(input),
    (client, request) => Effect.flatMap(client.search(request), (response) => writeAnswer(response, input.json))
  )).pipe(
    Command.withDescription(
      "Search the web and write the results a search engine's results pages list, with what the pages show beside them"
    )
  )
