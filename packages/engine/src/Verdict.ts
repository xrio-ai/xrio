// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import type { Page } from "@xrio-ai/driver"
import { Option } from "effect"
import type { Verdict } from "xrio-contract"

/** How one attempt at a page ended, as far as its Verdict depends on it. */
export type Attempt =
  /** The browser could not load the page: a network, TLS or proxy failure, or a crash. */
  | { readonly _tag: "Failed" }
  /** No response arrived in the time the request allowed. */
  | { readonly _tag: "TimedOut" }
  /** The page loaded, with the HTTP status of its document and what it shows. */
  | {
    readonly _tag: "Loaded"
    /** The address of the document judged, where the page went to. */
    readonly url: string
    /**
     * The address the Fetch asked for, from which the site led the page to
     * this document: by a redirect, or by a page that replaced itself, as a
     * refused page does once its check has run. Absent once the caller's own
     * input has begun, as its first action that sends input, a click, typing,
     * a scroll or a script, begins it, a `wait` sending none: a document the
     * caller led the page to says nothing of why the site sent it there.
     * Absent too for a document that is no HTML page, as a PDF, an image, a
     * drawing, XML or text: a site sends a visitor it checks to a page, and
     * the address of any other document says nothing of a check.
     */
    readonly askedFor: string | undefined
    /**
     * Whether the document is an HTML page, by the media type its response
     * names: not a PDF, an image, a drawing, XML, JSON or text, which a site
     * serves as its own answer, as an API answers a request it cannot take,
     * where it serves a page in place of the one asked for.
     */
    readonly htmlPage: boolean
    readonly status: number
    readonly signals: Content.PageSignals
    /** The delay of the response's `Refresh` header, when it has one (see `Content.refreshDelayOf`). */
    readonly refreshHeaderAfter: number | undefined
    /** Whether the response asks for HTTP authentication, with a `WWW-Authenticate` header. */
    readonly asksForAuthentication: boolean
    /**
     * How much of the viewport each element `Content.drawnCaptchaSelector`
     * matches is drawn over, in CSS pixels; those drawn smaller than
     * `Content.drawnCaptchaAtLeast` may be left out, since the Verdict does
     * not read them. None, or absent, when no browser laid the page out, as
     * in `http` Mode.
     */
    readonly captchasDrawn?: ReadonlyArray<Page.DrawnSize>
    /**
     * Whether the request's own actions are still to run on this document,
     * as they run once on the first document read that is no block: a
     * request that acts may sign in itself, by filling in the sign-in form
     * the site led it to. Absent is false.
     */
    readonly actionsToRun?: boolean
  }

// The statuses with which a site refuses a page: unauthorized, which a site's
// check in the browser answers with too; forbidden; method not allowed, which
// a site has no reason to answer a page's GET with; and too many requests. And
// accepted, with which sites hold a page back while their check in the browser
// runs: it means a request still being processed, which an ordinary page is
// rarely answered with.
const refusals = new Set([202, 401, 403, 405, 429])

/** Whether a site answering with `status` refuses the page asked for, as a block's verdict reads it. */
export const refusesBy = (status: number): boolean => refusals.has(status)

// The client errors with which a site refuses its visitor rather than the
// request: unauthorized, payment required, forbidden, too many requests, and
// unavailable for legal reasons.
const visitorRefusals: ReadonlySet<number> = new Set([401, 402, 403, 429, 451])

// The client errors named for what was wrong with the request, the page asked
// for or the visitor's own session: those IANA's registry of HTTP statuses
// lists, 418 aside, which it lists as unused, but for the refusals above; and
// those widely used servers name so, page expired (419), as a stale form's
// token, login time-out (440), retry with (449), and a request's headers too
// large or its certificate missing, wrong or sent to the wrong port (494 to
// 497).
const namedClientErrors: ReadonlySet<number> = new Set([
  ...Array.from({ length: 18 }, (_, index) => 400 + index),
  419,
  421,
  422,
  423,
  424,
  425,
  426,
  428,
  429,
  431,
  440,
  449,
  451,
  494,
  495,
  496,
  497
])

/**
 * Whether a site answering with `status` turns its visitor away, as a page
 * that leads nowhere served with it reads (`judge`): a client error with
 * which a site refuses its visitor (401, 402, 403, 429 or 451), any other
 * client error no standard or widely used server names, as 418, 439 or 498,
 * which a site's own page about a bad request has no reason to be answered
 * with, and network authentication required (511), with which a network asks
 * its visitor to sign in before it reaches any site. Not a client error named
 * for what was wrong with the request, the page asked for or the visitor's
 * own session, as bad request (400), method not allowed (405), which a page
 * that takes only a form's post answers, a form's unprocessable content
 * (422), page expired (419), not found (404) or gone (410), whose page is the
 * site's own answer; nor the server's errors, 500 to 504 among them, with
 * which a site says it failed.
 */
export const turnsAwayBy = (status: number): boolean =>
  status === 511 || visitorRefusals.has(status) ||
  (status >= 400 && status < 500 && !namedClientErrors.has(status))

// A page with fewer words than this is too thin to be a site's own page about
// the refusal.
const thinPage = 100

// A block that sends itself elsewhere within this many seconds is a check that
// may pass, not a final refusal.
const challengeRefresh = 30

type Loaded = Extract<Attempt, { readonly _tag: "Loaded" }>

/** Whether the page has too few words to be a site's own page about a refusal. */
const isThin = (signals: Content.PageSignals): boolean => signals.words < thinPage

/** Whether the page leads nowhere in its site: a page served in place of a site's offers a link or two. */
const leadsNowhereIn = (signals: Content.PageSignals): boolean => signals.links < Content.fewLinks

/** Whether the page draws a CAPTCHA a person must solve before using it. */
export const drawsACaptcha = (captchasDrawn: ReadonlyArray<Page.DrawnSize>): boolean =>
  captchasDrawn.some(({ height, width }) =>
    width >= Content.drawnCaptchaAtLeast.width && height >= Content.drawnCaptchaAtLeast.height
  )

// A 401 asks for credentials, and two kinds of 401 page do only that: one
// that asks for HTTP authentication, and a sign-in page. Neither is a block,
// however thin.
const asksOnlyForCredentials = (attempt: Loaded): boolean =>
  attempt.status === 401 && (attempt.asksForAuthentication || attempt.signals.passwordField)

// The words with which a site names a check for bots: "bot" as in
// "from=bot-detection", "botDetection" or "is_bot", and so "robot", and any
// word that ends in "captcha". "challenge" is not among them, since ordinary
// sign-in flows name their own steps so, as a password step or a code
// challenge.
const botCheckWords: ReadonlySet<string> = new Set(["bot", "bots", "robot", "robots", "antibot"])

/** Whether `word`, in lower case, names a check for bots. */
const namesABotCheck = (word: string): boolean => botCheckWords.has(word) || word.endsWith("captcha")

/** An address's query parameters, decoded, each its name and value; none for an address that does not parse. */
const parametersOf = (address: string): ReadonlyArray<readonly [string, string]> => [
  ...(URL.parse(address)?.searchParams ?? [])
]

/** An address's path, decoded, so that `%62ots` reads as `bots`; as written when it does not decode. */
const decodedPathOf = (address: URL): string =>
  Option.getOrElse(decodePercent(address.pathname), () => address.pathname)

const decodePercent = Option.liftThrowable(decodeURIComponent)

/**
 * Whether `value`, a parameter of the page at `address`, names a place: it
 * holds a slash, as `next=/account` and `continue=https://...` do, or, read as
 * an address relative to that page, as a return to a page beside it is, it
 * names the page asked for, on the same origin and at the same path, the two
 * paths compared decoded, as `next=bots` from `/forums/bots`, or
 * `/forums/%62ots`, to `/forums/login` does. A value that so names the page
 * asked for is read as a return even when it is also the site's reason, as
 * `from=bot-detection` from `/articles/bot-detection` to `/articles/auth`
 * on the same origin may be: no reading of the value tells the two apart, and
 * reading it as a return reads no return to the page asked for as a reason
 * for a check. A sign-in page on another origin, as a check's own host, is never
 * returned from so.
 */
const namesAPlace = (value: string, address: string, askedFor: string): boolean => {
  if (value.includes("/")) return true
  const [place, asked] = [URL.parse(value, address), URL.parse(askedFor)]
  return value !== "" && place !== null && asked !== null && place.origin === asked.origin &&
    decodedPathOf(place) === decodedPathOf(asked)
}

/**
 * The parameters of `address`'s query that `askedFor` did not already have
 * with that same name and value. One the address asked for had is carried
 * over, as a search's own terms are, and says nothing of why the site sent
 * its visitor on.
 */
const newParametersOf = (address: string, askedFor: string): ReadonlyArray<readonly [string, string]> => {
  const asked = parametersOf(askedFor)
  return parametersOf(address).filter(([name, value]) =>
    !asked.some(([askedName, askedValue]) => askedName === name && askedValue === value)
  )
}

/**
 * The words of `parts`, in lower case, split at every character that is not
 * an ASCII letter or digit, and where a lowercase letter meets a capital.
 */
const wordsOf = (parts: ReadonlyArray<string>): ReadonlyArray<string> =>
  parts.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== "")

/**
 * The words of `address`'s query with which a site says why it sent its
 * visitor there from `askedFor` (`wordsOf`): each name, and each value that
 * names no place, of each of its new parameters (`newParametersOf`). A value
 * that names a place, as the page to return to after signing in
 * (`namesAPlace`), may hold the words of the page asked for, and is not a
 * reason. The host and the path are not read: a page's own title lives there,
 * as an article's slug.
 */
const reasonWordsOf = (address: string, askedFor: string): ReadonlyArray<string> =>
  wordsOf(
    newParametersOf(address, askedFor).flatMap(([name, value]) =>
      namesAPlace(value, address, askedFor) ? [name] : [name, value]
    )
  )

/**
 * The names of `address`'s parameters that `askedFor` had no parameter of,
 * whatever its value: a site names its own parameters, where a value may be
 * anything, as a search's terms moved from the path into the query,
 * `/search/robot` to `/search?q=robot`, are; and a name the address asked
 * for had already, its value only written anew, as `?bot=true` to `?bot=1`,
 * is carried over.
 */
const newNamesOf = (address: string, askedFor: string): ReadonlyArray<string> => {
  const asked = new Set(parametersOf(askedFor).map(([name]) => name))
  return parametersOf(address).map(([name]) => name).filter((name) => !asked.has(name))
}

// Words that, beside a word for bots, name a check of the visitor, as in
// "bot_check", "botDetection" or "robot_verify". A word for bots alone names
// no check: "bot_id" names the bot a page is about, and "is_bot" what a site
// concluded of its visitor, which it may pass to its own pages too.
const checkWords: ReadonlySet<string> = new Set([
  "check",
  "checks",
  "detect",
  "detection",
  "verify",
  "verification",
  "challenge"
])

/**
 * Which check a parameter's name names (`wordsOf`): `captcha` when a word
 * of it ends in "captcha", as `captcha_type` or `recaptchaToken`; `check`
 * when it pairs a word for bots, "bot", "bots", "robot", "robots" or
 * "antibot", with a word for a check (`checkWords`), apart or run together,
 * as `bot_check` or `botcheck`; none otherwise.
 */
const checkNamedBy = (name: string): "captcha" | "check" | undefined => {
  const words = wordsOf([name])
  if (words.some((word) => word.endsWith("captcha"))) return "captcha"
  const pairs = words.some((word) => botCheckWords.has(word)) && words.some((word) => checkWords.has(word))
  const runTogether = words.some((word) =>
    [...botCheckWords].some((bot) => word.startsWith(bot) && checkWords.has(word.slice(bot.length)))
  )
  return pairs || runTogether ? "check" : undefined
}

/** Whether two addresses name the same document, whatever their fragments. */
const sameDocument = (one: string, other: string): boolean => {
  const [a, b] = [URL.parse(one), URL.parse(other)]
  if (a === null || b === null) return one === other
  a.hash = ""
  b.hash = ""
  return a.href === b.href
}

/**
 * The address the site led the page to from the one asked for, with no input
 * of the caller's, when it is another document; none for any other page.
 */
const ledOnFrom = ({ askedFor, url }: Loaded): string | undefined =>
  askedFor === undefined || sameDocument(url, askedFor) ? undefined : askedFor

/**
 * Whether the page is a sign-in page a site sent its visitor to as a bot: it
 * has a password field, as a sign-in form has; the site led the page asked
 * for to it (`ledOnFrom`); and its address's query says it was sent there for
 * a check for bots (`reasonWordsOf`, `namesABotCheck`).
 */
const sentToSignInAsABot = (attempt: Loaded): boolean => {
  const from = ledOnFrom(attempt)
  return attempt.signals.passwordField && from !== undefined && reasonWordsOf(attempt.url, from).some(namesABotCheck)
}

// The words of a host's label or a path's segment that name a sign-in page
// alone, as `wordsOf` splits them: "login", "signin", "logon" or "signon",
// run together, or the same apart. A segment that holds other words beside
// them, as an article's slug about signing in, is a page about it.
const signInParts: ReadonlySet<string> = new Set(
  ["log", "sign"].flatMap((verb) => ["in", "on"].flatMap((particle) => [`${verb}${particle}`, `${verb} ${particle}`]))
)

/**
 * Whether `part`, a host's label or a path's segment, names a sign-in page:
 * but for an extension of ASCII letters and digits after its last dot, it is
 * written in ASCII alone, and its words are words for signing in alone
 * (`signInParts`), as `login`, `sign-in`, `signIn` or `login.php`. A part
 * with letters beside them that `wordsOf` does not split, as another
 * script's, as `login-故障排除`, or a decoded slash, is about more.
 */
const namesSignIn = (part: string): boolean => {
  const name = part.replace(/\.[a-z0-9]+$/i, "")
  return /^\p{ASCII}*$/u.test(name) && !name.includes("/") && signInParts.has(wordsOf([name]).join(" "))
}

/**
 * Whether `address` names a sign-in page: a label of its host, as
 * `login.example.net`, or a segment of its path, as `/accounts/login/`, does
 * (`namesSignIn`). Each segment is decoded apart, as written when it does not
 * decode, so that an encoded slash, as in `/kb/login%2Ftroubleshooting`,
 * splits no segment. Its query and its fragment are not read: a page to
 * return to after signing in may name anything.
 */
const addressNamesSignIn = (address: string): boolean => {
  const url = URL.parse(address)
  if (url === null) return false
  const segments = url.pathname.split("/").map((segment) => Option.getOrElse(decodePercent(segment), () => segment))
  return url.hostname.split(".").some(namesSignIn) || segments.some(namesSignIn)
}

// The ports HTTP and HTTPS take by default, which an address may also name, as `http://example.com:443/` does.
const defaultPorts: ReadonlySet<string> = new Set(["", "80", "443"])

/**
 * Where `address` leads, without what does not move a page: its scheme, a
 * port either scheme takes by default, a leading `www.`, a trailing slash,
 * its query and its fragment. A site that sends a page to its own address
 * written so, as to its secure or canonical form, from
 * `http://example.com:443/` too, or with a query of its own added, shows the
 * page asked for.
 */
const placeOf = (address: string): string => {
  const url = URL.parse(address)
  if (url === null) return address
  const port = defaultPorts.has(url.port) ? "" : `:${url.port}`
  return `${url.hostname.replace(/^www\./, "")}${port}${url.pathname.replace(/\/+$/, "")}`
}

/**
 * Whether the page is a sign-in page the site sent its visitor to in place
 * of the page asked for: the site led the page asked for to it (`ledOnFrom`),
 * to another place (`placeOf`), from an address that names no sign-in page
 * itself (`addressNamesSignIn`); and it asks to sign in: it has a form or a
 * password field, and its title or its address names signing in
 * (`PageSignals.titleNamesSignIn`, `addressNamesSignIn`). Not when the
 * request's actions are still to run, which may sign in, nor when the
 * response asks for HTTP authentication, which asks for credentials in its
 * own way.
 */
const sentToSignIn = (attempt: Loaded): boolean => {
  const { signals, url } = attempt
  const from = ledOnFrom(attempt)
  if (from === undefined || attempt.actionsToRun === true || attempt.asksForAuthentication) return false
  if (placeOf(url) === placeOf(from) || addressNamesSignIn(from)) return false
  if (!signals.form && !signals.passwordField) return false
  return signals.titleNamesSignIn || addressNamesSignIn(url)
}

/**
 * Whether the page is a notice the site sent its visitor to in place of the
 * page asked for, that asks it to click a button to continue there: the site
 * led the page asked for to it (`ledOnFrom`), to another place (`placeOf`),
 * and its main content is a short notice that asks so
 * (`PageSignals.asksToContinue`).
 */
const sentToContinue = (attempt: Loaded): boolean => {
  const from = ledOnFrom(attempt)
  return from !== undefined && placeOf(attempt.url) !== placeOf(from) && attempt.signals.asksToContinue
}

/**
 * The check a site sent its visitor to as a bot, when the page is one: the
 * site led the page asked for to it (`ledOnFrom`); the name of a parameter of
 * its address that the address asked for had none of (`newNamesOf`) names a
 * check (`checkNamedBy`), as `captcha_type` or `bot_check` does; and it shows
 * next to nothing, thin and leading nowhere, with no password field, as a
 * check that draws itself in a frame or once its script runs does. Values are
 * not read, unlike a sign-in page's: without a password field to say the page
 * asks for more than a search does, a search's own terms would be read as the
 * reason. A 401 that asks for HTTP authentication only asks for credentials.
 * `captcha` when the page is named for a CAPTCHA, or such a name names one,
 * and otherwise `challenge`, since the site sent its visitor there to be
 * checked; none for any other page.
 */
const botCheckSentTo = (attempt: Loaded): Verdict | undefined => {
  const { signals } = attempt
  const from = ledOnFrom(attempt)
  if (from === undefined || !isThin(signals) || !leadsNowhereIn(signals) || signals.passwordField) return undefined
  if (asksOnlyForCredentials(attempt)) return undefined
  const checks = newNamesOf(attempt.url, from).map(checkNamedBy)
  if (!checks.some((check) => check !== undefined)) return undefined
  return signals.captcha || checks.includes("captcha") ? "captcha" : "challenge"
}

/**
 * Whether the page stands in place of the site's own, in any of the five
 * ways `judge` describes.
 */
const standsInForTheSite = (attempt: Loaded): boolean => {
  const { signals, status } = attempt
  const thin = isThin(signals)
  const leadsNowhere = leadsNowhereIn(signals)
  const saysSo = signals.namesACheck || signals.namesARefusal
  if (asksOnlyForCredentials(attempt)) return false
  if (refusals.has(status) && thin) return true
  if (signals.passwordField) return false
  if (refusals.has(status) && signals.titleRefusesAccess) return true
  if (!leadsNowhere) return false
  if (attempt.htmlPage && turnsAwayBy(status)) return true
  if (signals.suspectsABot || signals.statesItIsForbidden) return true
  return refusals.has(status) ? saysSo || signals.captcha : thin && (saysSo || signals.namesAProtection)
}

/**
 * Whether a block reads as a check of its visitor: it says so in so many
 * words, or, thin and leading nowhere, says only that a service powers and
 * protects it.
 */
const readsAsACheck = ({ signals }: Loaded): boolean =>
  signals.namesACheck || (signals.namesAProtection && isThin(signals) && leadsNowhereIn(signals))

/**
 * Whether the page, served as a success, says only that it failed: thin,
 * with no link and no `<form>`, and saying an error happened.
 */
const saysOnlyThatItFailed = ({ signals, status }: Loaded): boolean =>
  status >= 200 && status < 300 && isThin(signals) && signals.links === 0 && !signals.form && signals.namesAnError

/**
 * Which block a page served in place of the site's is, by the signs on it. A
 * CAPTCHA named in the HTML of a page past thin that leads on into the site,
 * as a refusal titled so among the site's menus does, may be any of its
 * forms', as a newsletter's sign-up, and so tells the kind only on a page
 * that is thin or leads nowhere; one drawn over the page is read before this
 * (`drawsACaptcha`).
 */
const blockOf = (attempt: Loaded): Verdict => {
  const { refreshHeaderAfter, signals } = attempt
  if (signals.captcha && (isThin(signals) || leadsNowhereIn(signals))) return "captcha"
  const delays = [signals.refreshAfter, refreshHeaderAfter].filter((delay) => delay !== undefined)
  if (readsAsACheck(attempt) || delays.some((delay) => delay <= challengeRefresh)) return "challenge"
  return "blocked"
}

/**
 * Xrio's judgement of a loaded page, from general signs only; nothing
 * recognizes a particular site or anti-bot vendor.
 *
 * A page that draws an element named for a CAPTCHA, outside its forms, over
 * a large part of the viewport, at least 200 by 90 CSS pixels, is `captcha`,
 * whatever its status and content: laid over the site's own page or served
 * in its place, a person must solve it before using the page. A CAPTCHA in
 * an ordinary page's form is the form's, and one that runs unseen is not
 * drawn, or drawn small; the HTML alone cannot tell those from one laid over
 * the page, since all of them are in it. An element named for one only by its
 * address counts only as a frame, or as a picture whose parent holds a text field
 * (`Content.drawnCaptchaSelector`), since a site may name a post's picture
 * after its title. A CAPTCHA whose named element has
 * no height of its own, its content drawn by an element it does not name, is
 * missed, and so is one named only inside a frame's document or a shadow
 * root.
 *
 * A page is a block when it stands in place of the site's own, which it shows
 * in one of five ways:
 *
 * - The site refused it (401, 403, 405 or 429) or answered it with 202, as
 *   sites hold a page back while a check in the browser runs, and the page is
 *   thin; or, past thin, it leads nowhere in the site and also shows a
 *   CAPTCHA or says it is a check of its visitor or a refusal of access. A
 *   site's own long page about a refusal does neither. Or, at any length and
 *   with any links, its title says access was refused, as "Access Denied"
 *   does (`PageSignals.titleRefusesAccess`): a site may draw its menus and
 *   footer around such a refusal, but names a page so only in place of the
 *   one asked for.
 * - With any other status, the page is thin, leads nowhere, and says it is a
 *   check of its visitor or a refusal of access, or only that a service
 *   powers and protects it, as such a check says of itself while it runs.
 * - With any status and at any length, the page leads nowhere and the site
 *   says, in its title or text it draws outside elements with the `hidden`
 *   attribute, as `PageSignals.suspectsABot` reads it, that it took its
 *   visitor for a bot: a site says that of its reader only in place of the
 *   page asked for, and such a page may explain at length why, as a long
 *   refusal does. The rule reads sentences, not what they mean: a site's own
 *   page that leads nowhere and says this of its reader, with no conditional
 *   before it in its sentence and no quotation open there, such as a help
 *   page in `http` Mode whose menu a script builds, is read as a block.
 * - With any status and at any length, the page leads nowhere and states
 *   that it was refused with status 403, as "Status: 403" or "403
 *   Forbidden", in a text node of its own outside a heading, and names no
 *   other number from 100 to 599: a site whose refusal is served with 200
 *   says so, sometimes beside a long notice of its own, such as one about
 *   cookies. A page about HTTP statuses names others, or 403 again, or names
 *   it in a heading, and is not read so; its limits are
 *   `PageSignals.statesItIsForbidden`'s.
 * - Answered with a status with which a site turns its visitor away
 *   (`turnsAwayBy`): 401, 402, 403, 429 or 451, a client error no standard
 *   or widely used server names, as 418, 439 or 498, or 511, network
 *   authentication required, the page is an HTML page that leads nowhere,
 *   at any length and whatever it says, in any language. A site's own page
 *   served with such a status leads on into the site, while a page that
 *   turns its visitor away offers a link or two, though a long notice about
 *   cookies may come with it. A client error named for what was wrong with
 *   the request, the page asked for or the visitor's own session, as bad
 *   request (400), method not allowed (405), a form's unprocessable content
 *   (422), page expired (419), not found (404) or gone (410), is the site's
 *   own answer, whose page may lead nowhere, as a bare page about a
 *   malformed request or a form that says what to correct does; the
 *   server's errors, 500 to 504 among them, say the site failed, not that it
 *   turned the visitor away. A document that is no HTML page, as an API's
 *   JSON answer, is the site's own answer too (`Attempt`'s `htmlPage`). Its
 *   limits: a site's own page served so that leads nowhere, as a members'
 *   page that only says it is for members, is read as a block too, and so
 *   tried again in another Session; a page that turns its visitor away
 *   among ten links or more is not read so; nor is one served with a client
 *   error named for the request, as 400.
 *
 * What a page says, and a CAPTCHA on a long one, never make a page with a
 * password field a block in these five ways: that is a sign-in page, which
 * may say access is restricted.
 *
 * But a sign-in page the site sent its visitor to as a bot is `blocked`,
 * whatever its status: a page with a password field, at an address other
 * than the one asked for, which the site led the page asked for to, by a
 * redirect or by replacing itself, as a refused page does once its check has
 * run, before any input of the caller's, and whose query says why, as
 * `?from=bot-detection` does: a parameter the address asked for did not have
 * with that name and value, by its name or by a value that names no place,
 * holds "bot", "bots", "robot", "robots", "antibot" or a word that ends in
 * "captcha", as a word of its own, split at every character that is not an
 * ASCII letter or digit and where a lowercase letter meets a capital. The
 * site then serves its page only to a visitor who signs in. This reads a
 * sign-in page that the rule on sign-in pages below does not, as one at an
 * address and under a title that name no sign-in, or one at the address
 * asked for with only a query added. A parameter the address asked for had,
 * as a search's terms, is carried over and not read; a value that names a place, the page to return to after
 * signing in, by holding a slash or by naming the page asked for as an
 * address relative to the sign-in page, on the same origin, the two paths
 * compared decoded, may
 * hold such a word of the page asked for, and is not read; nor are the
 * address's host and path, where a page's own title lives, so an article
 * whose slug names robots, with a sign-in form in its sidebar, stays the
 * site's own page. A document the caller's own input led the page to, as a
 * search its actions typed, is never read so, since its query holds the
 * caller's words: once the first action that sends input begins, a `wait`
 * before it sending none. Its limits: a parameter a site adds that names
 * such a word for another reason, on a page with a sign-in form reached by a
 * redirect, is read as a block too; a reason whose value also names the page
 * asked for relative to a sign-in page on the same origin, as
 * `from=bot-detection` from `/articles/bot-detection` to `/articles/auth`
 * does, is read as a return, and by this rule the page is no block; a site
 * that names its check in the sign-in page's path alone is not read so; and a sign-in page that asks for its password on a later
 * step, with no password field in the document read, is not either.
 *
 * A page the site sent its visitor to for a check that shows next to nothing
 * is the check, whatever its status: at an address the site led the page
 * asked for to, before any input of the caller's, the name of a parameter the
 * address asked for had none of, whatever its value, names a check, split
 * into words as a sign-in page's reason is. A name names one when a word of
 * it ends in "captcha", as `captcha_type` or `recaptchaToken`, or when it
 * pairs a word for bots, "bot", "bots", "robot", "robots" or "antibot", with
 * "check", "checks", "detect", "detection", "verify", "verification" or
 * "challenge", apart or run together, as `bot_check`, `botDetection` or
 * `botcheck`. A word for bots alone names none: `bot_id` names the bot a page
 * is about, and `is_bot` what a site concluded of its visitor, which it may
 * pass to its own pages too. A value written anew, as `?bot=true` to
 * `?bot=1`, is no reason either. And the page is an HTML page, thin, leading
 * nowhere, with no password field, as a check that draws itself in a frame
 * or once its script runs is. Only names are read, not values: with no
 * password field to set it apart, a search's terms moved into the query, as
 * `/search/robot` to `/search?q=robot`, would read as a reason. Any other
 * document, as a PDF, an image, a drawing, XML or text, is never read so,
 * however its address reads (`Attempt`'s `askedFor`), and a 401 that asks
 * for HTTP authentication is no such check. It is `captcha` when it is named
 * for a CAPTCHA or that name names one, and `challenge` otherwise. Its
 * limits: a parameter a site names so for another reason, on a thin page
 * that leads nowhere reached by a redirect, is read as a check too; and a
 * check that gives its reason only in a value, as `?from=bot-detection` does,
 * only in its path, or only by a word for bots, as `?is_bot=1`, is not read
 * so.
 *
 * In each of these ways, a 401 that asks for HTTP authentication, or whose
 * page has a password field, as a sign-in page has, only asks for
 * credentials, and is no block, whatever it says. A CAPTCHA drawn over a
 * large part of the viewport is still `captcha` on such a page, as on any
 * other, since that rule comes first.
 *
 * Signs on the page then tell which kind: a CAPTCHA, a check that says so or
 * sends itself elsewhere soon, or a plain refusal. A CAPTCHA named in the
 * HTML of a page past thin that leads on into the site, as a refusal titled
 * so among the site's menus is, tells the kind of none, since it may be one
 * of the site's own forms', as a newsletter's sign-up: such a refusal is
 * `blocked`, or `challenge` when it says it checks its visitor or sends itself
 * elsewhere within 30 seconds. Saying only that a service
 * powers and protects it makes a page a check only when it is thin and leads
 * nowhere, since a site's own page may say so in its footer. The signs alone
 * decide nothing, since ordinary pages have them too: a sign-in page with an
 * invisible CAPTCHA, a "redirecting" notice, a site's own short 503, an
 * article about blocked traffic.
 *
 * A page that is no block by any of the rules above, but a sign-in page the
 * site sent its visitor to in place of the page asked for, is `blocked`,
 * whatever its status, so that the Retry Rules try another Session, which
 * the site may serve the page: a site sends a visitor it doubts to sign in,
 * as it sends one it refuses to a refusal. Read after the others, it keeps
 * the kind they give a check or a CAPTCHA on such a page. It is an HTML page
 * the site led the page asked for to, before any input of the caller's, by a
 * redirect, by replacing itself, or by renaming its own address, as a page
 * does with `history.replaceState`, which shows its sign-in page in place of
 * the page asked for all the same; on any host; and all of these hold:
 *
 * - It is at another place than the one asked for, the two compared without
 *   their schemes, a port 80 or 443, a leading `www.`, a trailing slash,
 *   their queries and their fragments, so that a page sent on to its secure
 *   or canonical address, or with a query added, is no such page.
 * - The address asked for names no sign-in page itself, by the words below,
 *   so that a sign-in page asked for and led on to its next step, as
 *   `/login` to `/login/?next=/`, stays the site's own.
 * - It asks its visitor to sign in: it has a `<form>` or a password field,
 *   and either its title names signing in, as "Example: Log In or Sign Up"
 *   or "登录" (`PageSignals.titleNamesSignIn`), or its address does, in a
 *   label of its host, as `login.example.net`, or a segment of its path,
 *   each segment decoded apart, as `/accounts/login/`, whose words, split as
 *   a query's are above, but for an extension after its last dot, are
 *   "login", "signin", "logon" or "signon", run together or apart, and
 *   nothing else, written in ASCII alone.
 * - The request has no actions still to run on it, which may sign in
 *   themselves; and its response asks for no HTTP authentication, which
 *   asks for credentials in its own way.
 *
 * A content page with a sign-in box in its header, titled with the site's
 * name, at an address that names no sign-in, is the site's own by this
 * rule, which reads no query, wherever the site led the page asked for,
 * however short and however few its links. Its limits: a page only members may read, whose
 * site sends every visitor to sign in, is read as a block too, and so tried again in another
 * Session; a site's own page that the site leads on to, at an address or
 * under a title that names signing in, as a help page titled "Login
 * problems" reached from a short link, is read so too; a sign-in page with
 * no form and no password field in the document read, as one a script
 * builds in `http` Mode, or one whose address and title name signing in in
 * no words above, as `/account` titled with the site's name alone, or
 * `/session/new?return_to=%2Facme`, however little else it shows, is not;
 * and a sign-in page inside a frame that fills the page isn't read as a
 * redirect to sign-in when the frame loads it directly: the frame is read
 * as the Fetcher reads such a frame, led on from its own address
 * (`Attempt`'s `askedFor`), so a site that redirects the page asked for to
 * a portal whose frame loads its sign-in page at the frame's own address is
 * not read so, while a frame whose own address the site led on to its
 * sign-in page is.
 *
 * A page that is no block by the rules above, but a notice the site sent its
 * visitor to in place of the page asked for, that asks it to click a button
 * to continue, is `blocked` too, whatever its status, so that the Retry Rules
 * try another Session, which the site may serve the page: a site may stop a
 * visitor it doubts on such a notice, among its full menus and footer, as it
 * may send one to sign in. Xrio clicks nothing on it. It is an HTML page the
 * site led the page asked for to, before any input of the caller's, at
 * another place than the one asked for, compared as for a sign-in page
 * above; and its main content, as Markdown and text find it before they
 * give the whole page for a sliver of it, shows fewer than 300 characters
 * and asks its visitor to click, tap or press a button to continue, in the
 * words such notices use, in English and common translations, as "To
 * continue, please click the button below", "Continue shopping", "Klicken
 * Sie auf Weiter" or "点击继续", in a sentence that asks for nothing else, as
 * to hold the button down, to read on or to open a link or an email; and the
 * page offers a button to press, outside its header, menus and footer and
 * outside any form with a field to type in, as a search box
 * (`PageSignals.asksToContinue`). The page's menus and footer are not read
 * for the request, however many links they hold. A page the site did not
 * lead on to another place stays the site's own, as a short product page
 * that links on with "Continue reading", or such a notice the site only
 * moves to its secure or canonical address or gives a query; so does a step
 * of a checkout the site leads on to whose content runs past 300
 * characters, however it asks to continue, a page that asks its visitor to
 * follow a link rather than press a button, and one that asks to click for
 * another end, as "To download your invoice, click the button below". A
 * challenge that asks its visitor to hold a button down in words the request
 * does not set aside, as "Long-press the button to continue", is read as
 * `blocked` by this rule when no rule above reads it, which is a block of
 * its visitor either way. Its limits: a site's own
 * short page that the site leads on to and that asks so, as an empty basket
 * that offers "Continue shopping", is read as a block too; and a notice that
 * asks in other words or another language, or whose main content shows more
 * than that, is not, nor one whose main content is not found, as on a page
 * too large to search.
 *
 * A page that is no block but says only that it failed is `error`, as a page
 * that could not load is: served with a 2xx, it is thin, has no link and no
 * `<form>`, and says an error happened, in its title or text no element with
 * the `hidden` attribute holds. It claims no more than the page says, neither
 * a refusal nor a check, and it is no result to keep. A page whose body is
 * empty but whose title says it failed is `error`, not `empty`, since it
 * says why it is empty. A site's own page that names an error in other
 * words, as a status page that says none occurred, names none. One that
 * quotes or mentions a phrase, and is thin with no link and no `<form>`, is
 * read as `error`: such as a page in `http` Mode whose links a script builds
 * that tells its reader what to do if something went wrong. Its other limits
 * are `PageSignals.namesAnError`'s.
 *
 * A page whose body shows no words, and plays no video or sound
 * (`PageSignals.playsMedia`), is `empty`. Its own title is none of them,
 * wherever the parse put it, since Markdown and text leave it out. A page
 * whose body is only a frame shows none of its own, as a page of frames
 * does, whatever fallback the frame holds for a browser without frames: the
 * frame's document, which may be the site's page or a refusal, is not read.
 *
 * Every other page with content is `ok`, its status returned with it.
 */
export const judge = (attempt: Attempt): Verdict => {
  if (attempt._tag === "Failed") return "error"
  if (attempt._tag === "TimedOut") return "timeout"
  if (drawsACaptcha(attempt.captchasDrawn ?? [])) return "captcha"
  if (sentToSignInAsABot(attempt)) return "blocked"
  const check = botCheckSentTo(attempt)
  if (check !== undefined) return check
  if (standsInForTheSite(attempt)) return blockOf(attempt)
  if (sentToSignIn(attempt) || sentToContinue(attempt)) return "blocked"
  if (saysOnlyThatItFailed(attempt)) return "error"
  if (attempt.signals.words === 0 && !attempt.signals.playsMedia) return "empty"
  return "ok"
}
