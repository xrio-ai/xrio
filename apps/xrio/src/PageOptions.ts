// SPDX-License-Identifier: AGPL-3.0-only
import { CallerText } from "@xrio-ai/driver"
import { Effect, Option, Schema } from "effect"
import { type Command, Flag } from "effect/cli"
import { Format, InvalidRequest, Mode, PersonaOs, type WaitCondition, type XrioError } from "xrio-contract"
import { countryFlag, timeoutFlag, withSentence } from "./RequestFlags.ts"

/**
 * The flags of what every page takes, the options of a Fetch's request,
 * whether it is of one URL or several, and of a Batch's and a Crawl's: the Formats, the
 * Mode, the Session, the waits and the actions.
 */
export const pageFlags = {
  format: Flag.Literals("format", Format.literals).pipe(
    Flag.withAlias("f"),
    Flag.atLeast(0),
    Flag.withDescription("What to write: markdown by default; with --json, may be repeated")
  ),
  fullPage: Flag.Boolean("full-page").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Markdown and text of the whole page, not only its main content")
  ),
  country: countryFlag("Where the Exit IP should be, such as US; needs a Proxy Source that can choose"),
  os: Flag.Literals("os", PersonaOs.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      "The operating system the Session presents. Without one, a Session presents the machine's own system, except "
        + "in Xrio Browser on Linux, where it presents Windows if the machine fits a Windows device of the browser's "
        + "Persona library, and Linux if it fits only a Linux one. A system the request names is never swapped for "
        + "another: where the Session cannot present it, the request fails."
    )
  ),
  referer: Flag.String("referer").pipe(
    Flag.optional,
    Flag.withDescription(
      "The page the fetch arrives from, such as a search's results, as a link on it opened in a new tab; needs Xrio Browser. By default, in Xrio Browser, Google's results"
    )
  ),
  noReferer: Flag.Boolean("no-referer").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Arrive from no page, with no referer, in any browser")
  ),
  timeout: timeoutFlag("the fetch may take once the browser runs"),
  mode: Flag.Literals("mode", Mode.literals).pipe(
    Flag.withDefault("auto"),
    Flag.withDescription(
      "How to fetch: http for the page as the server sent it, without running it; headless to load it; headed to load it in a browser with windows, which on Linux open out of sight on Xvfb; auto, the default, to load it in headless and move on to headed, on Linux with Xvfb, when headless falls short"
    )
  ),
  httpInAuto: Flag.Boolean("http-in-auto").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "With auto, also read the page in http where the Site's Playbook expects it to succeed, and probe http on a share of the Site's requests: faster and lighter where it works, but an http page can be judged ok and not be the page a browser shows, so auto leaves it out by default"
    )
  ),
  // Optional, so that a command can tell the flag given from the default: the page is asked for either way.
  blockedPage: Flag.Boolean("blocked-page").pipe(
    Flag.optional,
    Flag.withDescription(
      "What to do with a page the site refused: by default it is written to standard error before the line that says it was blocked, between lines that say it is what the site answered in place of the page, or, in the html or rawHtml Format, only a line saying where it can be read, and standard output stays empty; given, it is written to standard output as a fetched page's content is, and its Screenshot to --screenshot's file; --no-blocked-page leaves it out. With --json, the error carries it unless --no-blocked-page is given"
    )
  ),
  waitForSelector: Flag.String("wait-for-selector").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once an element this CSS selector matches is in it")
  ),
  waitForVisible: Flag.String("wait-for-visible").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once the first element this CSS selector matches is visible")
  ),
  waitForText: Flag.String("wait-for-text").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once its text holds this, as written")
  ),
  waitForNetworkQuiet: Flag.Boolean("wait-for-network-quiet").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Read the page once none of its own requests has been in flight for half a second")
  ),
  waitMs: Flag.Int("wait-ms").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 }))),
    Flag.optional,
    Flag.withDescription("Read the page this many milliseconds after its default wait, from 1 to 300000")
  ),
  action: Flag.String("action").pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      "An action to run on the page before it is read, as JSON, such as {\"type\":\"click\",\"selector\":\"#more\"}: click, type, scroll, wait, or script, whose code runs in the page apart from the page's own scripts, as in {\"type\":\"script\",\"code\":\"return document.title\"}, and whose value --json writes in data.scripts, or, for a refused page, unless --no-blocked-page is given, in the error's details.page.scripts, which is absent when that page could not be read, or not in its time; may be repeated, and the actions run in order"
    )
  ),
  noHumanize: Flag.Boolean("no-humanize").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Send the actions' input, and answer the page's dialogs, at once rather than at a person's pace, which takes about 1.7 s a click and 0.2 s a character typed"
    )
  )
}

/**
 * The page flags of a job, a Batch's or a Crawl's, which `xrio batch` and
 * `xrio crawl` take alike: `pageFlags`, with what a page's result holds
 * named where `xrio job pages --json` writes it, since the command that
 * submits a job writes the job alone, and `--timeout` each page's own time,
 * which its wait for its Site's turn counts against, as the contract's
 * `timeoutMs` is for a job's page. `formatSentence`, when given, follows
 * `--format`'s description: what that command does with each page beside
 * what the Formats name.
 */
export const jobPageFlags = (formatSentence?: string) => ({
  ...pageFlags,
  format: pageFlags.format.pipe(
    Flag.withDescription(
      withSentence(
        "What each page's result holds, as xrio job pages --json writes it: markdown by default; may be repeated",
        formatSentence
      )
    )
  ),
  blockedPage: pageFlags.blockedPage.pipe(
    Flag.withDescription(
      "Keep a page the site refused with the page's error, as xrio job pages --json writes it in details.page: kept by default; --no-blocked-page leaves it out"
    )
  ),
  timeout: timeoutFlag("each page may take, its wait for its Site's turn included"),
  action: pageFlags.action.pipe(
    Flag.withDescription(
      "An action to run on each page before it is read, as JSON, as xrio fetch --action takes one: click, type, scroll, wait, or script, whose value xrio job pages --json writes in the page's data.scripts, or, for a refused page, kept unless --no-blocked-page is given, in its error's details.page.scripts; may be repeated, and the actions run in order"
    )
  )
})

/** The page flags as a command's handler gets them. */
export type PageInput = Command.Command.Config.Infer<typeof pageFlags>

/**
 * The wait conditions the command line names, as the request takes them,
 * each flag at most one; the request takes one at most.
 */
const waitConditions = (
  input: Pick<PageInput, "waitForSelector" | "waitForVisible" | "waitForText" | "waitForNetworkQuiet" | "waitMs">
): ReadonlyArray<typeof WaitCondition.Encoded> => [
  ...Option.toArray(Option.map(input.waitForSelector, (selector) => ({ type: "selector" as const, selector }))),
  ...Option.toArray(
    Option.map(input.waitForVisible, (selector) => ({ type: "selector" as const, selector, visible: true }))
  ),
  ...Option.toArray(Option.map(input.waitForText, (text) => ({ type: "text" as const, text }))),
  ...(input.waitForNetworkQuiet ? [{ type: "networkQuiet" as const }] : []),
  ...Option.toArray(Option.map(input.waitMs, (ms) => ({ type: "time" as const, ms })))
]

/** An action as the command line gives it: JSON, which the request then decodes. */
const ActionJson = Schema.fromJsonString(Schema.Unknown)

/**
 * The options every page takes, as the command line gives them, for a
 * request to decode: or `refuse`'s end, with an invalid request, for flags
 * that contradict each other, more than one wait condition, or an action
 * that is no JSON.
 */
export const pageOptionsOf = Effect.fn("PageOptions.of")(
  function*<E, R>(input: PageInput, refuse: (error: XrioError) => Effect.Effect<never, E, R>) {
    if (input.noReferer && Option.isSome(input.referer)) {
      return yield* refuse(new InvalidRequest({ message: "Give --referer or --no-referer, not both" }))
    }
    const [waitFor, ...moreWaits] = waitConditions(input)
    if (moreWaits.length > 0) {
      return yield* refuse(
        new InvalidRequest({ message: "Give one wait condition at most: one --wait-for-* or --wait-ms" })
      )
    }
    const actions = yield* Effect.forEach(input.action, (action) =>
      Schema.decodeUnknownEffect(ActionJson)(action).pipe(
        // The text, as given, can name a URL, which a message must not hold with its query or user info.
        Effect.catch(() =>
          refuse(new InvalidRequest({ message: `--action ${CallerText.withoutPlainTextSecrets(action)} is not JSON` }))
        )
      ))
    return {
      ...(input.format.length === 0 ? {} : { formats: input.format }),
      mode: input.mode,
      httpInAuto: input.httpInAuto,
      fullPage: input.fullPage,
      timeoutMs: input.timeout * 1000,
      ...Option.match(input.blockedPage, { onNone: () => ({}), onSome: (blockedPage) => ({ blockedPage }) }),
      ...(waitFor === undefined ? {} : { waitFor }),
      ...(actions.length === 0 ? {} : { actions }),
      humanize: !input.noHumanize,
      ...Option.match(input.country, { onNone: () => ({}), onSome: (country) => ({ country }) }),
      ...Option.match(input.os, { onNone: () => ({}), onSome: (os) => ({ persona: { os } }) }),
      ...Option.match(input.referer, {
        onNone: () => input.noReferer ? { referer: null } : {},
        onSome: (referer) => ({ referer })
      })
    }
  }
)
