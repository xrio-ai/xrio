// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import type { Page } from "@xrio-ai/driver"
import { Effect, Schema } from "effect"
import type { Verdict } from "xrio-contract"
import { judge } from "../src/Verdict.ts"
import {
  botSuspicionPage,
  checkoutStepPage,
  continuePage,
  deviceHelpPage,
  emptyCheckPage,
  failedPage,
  floorPlanPage,
  forbiddenArticlePage,
  forbiddenReportPage,
  forbiddenResponsesReportPage,
  frameOnlyErrorPage,
  frameOnlyPage,
  headFrameShellPage,
  keyboardHelpPage,
  linkOnlyNoticePage,
  membersPage,
  noErrorsPage,
  notARobotCheckPage,
  page as fixturePage,
  pressAndHoldPage,
  protectedCheckPage,
  refusalStatusPage,
  refusalTitled,
  reportTitled,
  restrictedRefusalPage,
  robotHelpPage,
  shortProductPage,
  statusReferencePage,
  titledRefusalPage,
  titledRefusalWithNewsletterPage,
  trafficReportPage,
  undrawnBotPhrasePage,
  videoPage
} from "./BlockSite.ts"

const thin = 30
const full = 800
// As many links as a site's own page shows, and as few as a page in its place.
const many = 60
const few = 2

// The address a page is asked for, where each page `loaded` judges stays.
const asked = "https://site.test/page"

// The signals of a site's own long page that leads on into the site.
const sitesOwnPage: Content.PageSignals = {
  words: full,
  characters: full * 6,
  captcha: false,
  refreshAfter: undefined,
  passwordField: false,
  form: false,
  links: many,
  namesACheck: false,
  namesAProtection: false,
  suspectsABot: false,
  namesARefusal: false,
  titleRefusesAccess: false,
  titleNamesSignIn: false,
  playsMedia: false,
  statesItIsForbidden: false,
  namesAnError: false,
  onlyAFrame: false,
  asksToContinue: false,
  headedAsACaptcha: false
}

const loaded = (
  status: number,
  signals: Partial<Content.PageSignals> = {},
  refreshHeaderAfter?: number,
  asksForAuthentication = false,
  captchasDrawn?: ReadonlyArray<Page.DrawnSize>
) =>
  judge({
    _tag: "Loaded",
    url: asked,
    askedFor: asked,
    status,
    signals: { ...sitesOwnPage, ...signals },
    refreshHeaderAfter,
    asksForAuthentication,
    ...(captchasDrawn === undefined ? {} : { captchasDrawn })
  })

// A page with `signals` that a page asked for at `askedFor` went on to at `url`, served with `status`.
const pageAt = (
  url: string,
  askedFor: string | undefined,
  status: number,
  signals: Partial<Content.PageSignals>
) =>
  judge({
    _tag: "Loaded",
    url,
    askedFor,
    status,
    signals: { ...sitesOwnPage, ...signals },
    refreshHeaderAfter: undefined,
    asksForAuthentication: false
  })

// A site's own page with a sign-in form, with its password field, that a
// page asked for at `askedFor` went on to at `url`, served with `status`:
// past thin, and under a title that names no sign-in, so that only its
// address can say it is a sign-in page.
const signInAt = (
  url: string,
  askedFor: string | undefined,
  status = 200,
  signals: Partial<Content.PageSignals> = {}
) => pageAt(url, askedFor, status, { passwordField: true, form: true, ...signals })

// A sign-in page the page asked for at `/account` went on to at `/login`, its response asking for HTTP
// authentication or not, with the request's actions still to run on it or not.
const toSignIn = (asksForAuthentication: boolean, actionsToRun: boolean) =>
  judge({
    _tag: "Loaded",
    url: "https://example.com/login",
    askedFor: "https://example.com/account",
    status: asksForAuthentication ? 401 : 200,
    signals: { ...sitesOwnPage, passwordField: true, form: true },
    refreshHeaderAfter: undefined,
    asksForAuthentication,
    actionsToRun
  })

// A story's text: `paragraph` eight times over, past what a thin page holds.
const story = (paragraph: string) => `<p>${paragraph}</p>`.repeat(8)

// The signals of a check that shows nothing until its script draws it: no words, and no link.
const emptyCheck: Partial<Content.PageSignals> = { words: 0, characters: 0, links: 0 }

// Any signals of a page, counts within a page's range.
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000 }))
const AnySignals = Schema.Struct({
  words: Count,
  characters: Count,
  captcha: Schema.Boolean,
  refreshAfter: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 }))),
  passwordField: Schema.Boolean,
  form: Schema.Boolean,
  links: Count,
  namesACheck: Schema.Boolean,
  namesAProtection: Schema.Boolean,
  suspectsABot: Schema.Boolean,
  namesARefusal: Schema.Boolean,
  titleRefusesAccess: Schema.Boolean,
  titleNamesSignIn: Schema.Boolean,
  playsMedia: Schema.Boolean,
  statesItIsForbidden: Schema.Boolean,
  namesAnError: Schema.Boolean,
  onlyAFrame: Schema.Boolean,
  asksToContinue: Schema.Boolean,
  headedAsACaptcha: Schema.Boolean
})

// An address's fragment, if it has one.
const AnyFragment = Schema.UndefinedOr(Schema.Literals(["password", "top", "bot"]))

// The parts of an address, among them the words for a check for bots, a page to return to and an encoded word.
const AnyAddress = Schema.Struct({
  host: Schema.Literals(["site.test", "bots.site.test", "accounts.site.test"]),
  path: Schema.Array(Schema.Literals(["bots", "robots", "captcha", "login", "sign-in", "%62ots", "a"])).check(
    Schema.isMaxLength(4)
  ),
  query: Schema.Array(
    Schema.Tuple([
      Schema.Literals(["from", "reason", "q", "next", "continue", "via", "is_bot", "botDetection"]),
      Schema.Literals([
        "bot-detection",
        "BOT",
        "suspectedBot",
        "robots",
        "recaptcha",
        "antibot",
        "/bots/list",
        "https://site.test/bots",
        "home",
        ""
      ])
    ])
  ).check(Schema.isMaxLength(5)),
  fragment: AnyFragment
})

// How a site may write the address of the same page anew: its scheme, a port either scheme takes by default, `www.`,
// a trailing slash, a query and a fragment.
const AnyWriting = Schema.Struct({
  scheme: Schema.Literals(["http", "https"]),
  port: Schema.Literals(["", ":80", ":443"]),
  www: Schema.Boolean,
  slash: Schema.Boolean,
  query: Schema.Literals(["", "?ref=x", "?next=%2Fa", "?utm_source=mail&lang=en"]),
  fragment: Schema.Literals(["", "#top", "#login"])
})

const addressOf = ({ host, path, query }: typeof AnyAddress.Type, fragment: string | undefined) => {
  const search = new URLSearchParams(query.map(([name, value]): [string, string] => [name, value])).toString()
  return `https://${host}/${path.join("/")}${search === "" ? "" : `?${search}`}${
    fragment === undefined ? "" : `#${fragment}`
  }`
}

// A page's signals as Content reads the HTML a server sends, in `http` Mode.
const signalsOf = (html: string) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const { signals } = yield* Effect.scoped(content.inspect({ html, url: "https://shop.example/" }, { mode: "http" }))
    return signals
  })

describe("judge", () => {
  it("reads a thin page, or one that leads nowhere and says it refuses, as a block only with the statuses that refuse it", () => {
    for (const status of [202, 401, 403, 405, 429]) {
      assert.notStrictEqual(loaded(status, { words: thin }), "ok", String(status))
      assert.notStrictEqual(loaded(status, { links: few, namesARefusal: true }), "ok", String(status))
    }
    for (const status of [200, 201, 204, 404, 503]) {
      assert.strictEqual(loaded(status, { words: thin }), "ok", String(status))
      assert.strictEqual(loaded(status, { words: thin, links: few }), "ok", String(status))
    }
  })

  it("calls a page that draws a CAPTCHA over a large part of the viewport captcha, whatever else it shows", () => {
    // Laid over a site's own page, which leads everywhere and has a sign-in
    // form, and over a page that asks for HTTP authentication.
    const sitesOwn = { links: many, passwordField: true, captcha: true }
    for (const drawn of [{ width: 200, height: 90 }, { width: 352, height: 102 }, { width: 1920, height: 912 }]) {
      assert.strictEqual(loaded(200, sitesOwn, undefined, false, [drawn]), "captcha", JSON.stringify(drawn))
      assert.strictEqual(loaded(401, sitesOwn, undefined, true, [drawn]), "captcha", JSON.stringify(drawn))
    }
    // Smaller in one of the two: just under either bound, a checkbox, its
    // compact form, an unseen CAPTCHA's badge, and the badge as it sits
    // mostly off the edge.
    const small = [
      { width: 199, height: 90 },
      { width: 200, height: 89 },
      { width: 300, height: 80 },
      { width: 160, height: 140 },
      { width: 250, height: 60 },
      { width: 70, height: 60 }
    ]
    assert.strictEqual(loaded(200, sitesOwn, undefined, false, small), "ok")
    // Drawn nowhere, as where no browser laid the page out: the HTML alone.
    assert.strictEqual(loaded(200, sitesOwn), "ok")
  })

  it("judges a page given no drawn sizes from its HTML alone, as a caller that reads no layout gives it", () => {
    assert.strictEqual(loaded(200, { captcha: true }), "ok")
    assert.strictEqual(loaded(200, { captcha: true }, undefined, false, []), "ok")
    assert.strictEqual(loaded(403, { captcha: true, words: thin }), "captcha")
  })

  it("calls a page that could not load an error, and one that never answered a timeout", () => {
    assert.strictEqual(judge({ _tag: "Failed" }), "error")
    assert.strictEqual(judge({ _tag: "TimedOut" }), "timeout")
  })

  it("calls a thin page the site refused blocked", () => {
    for (const status of [401, 403, 429]) {
      assert.strictEqual(loaded(status, { words: thin }), "blocked", String(status))
    }
  })

  it("calls a thin page the site held back with 202 a block, as a check in the browser runs, and one with content the site's own", () => {
    // A check that shows nothing and reloads the page by its script, and one
    // that sends itself to the check's page at once.
    assert.strictEqual(loaded(202, { words: 0 }), "blocked")
    assert.strictEqual(loaded(202, { words: 0, refreshAfter: 0 }), "challenge")
    assert.strictEqual(loaded(202, { words: thin, captcha: true }), "captcha")
    // A site's own page about a request it is still processing.
    assert.strictEqual(loaded(202, { words: full }), "ok")
    // Only a 401 asks for credentials.
    assert.strictEqual(loaded(202, { words: thin, passwordField: true }, undefined, true), "blocked")
  })

  it("returns a 401 that only asks for credentials as the site's own page, however thin", () => {
    // A sign-in page, and a page that asks for HTTP authentication.
    assert.strictEqual(loaded(401, { words: thin, passwordField: true }), "ok")
    assert.strictEqual(loaded(401, { words: thin }, undefined, true), "ok")
    assert.strictEqual(loaded(401, { words: 0 }, undefined, true), "empty")
    // Neither sign keeps any other refusal from being a block.
    assert.strictEqual(loaded(403, { words: thin, passwordField: true }), "blocked")
    assert.strictEqual(loaded(429, { words: thin }, undefined, true), "blocked")
  })

  // The sign-in pages of the next two tests are at `/auth`, whose address names no sign-in page, so that only the
  // rule on a check for bots can read them.
  it("calls a sign-in page that the page asked for led to, whose address's query says it was sent there for a check for bots, blocked", () => {
    const home = "https://site.test/"
    // Where a refused page replaced itself once its check ran, or a redirect led, on the site's accounts host.
    const botDetection = "https://accounts.site.test/auth?continue=https%3A%2F%2Fsite.test%2F&from=bot-detection"
    assert.strictEqual(signInAt(botDetection, home), "blocked")
    // Whatever the sign-in page is served with, as a 401 that asks for credentials.
    assert.strictEqual(signInAt(botDetection, home, 401), "blocked")
    // In another case, run on in a name by a capital, as a parameter's name, and the other words for such a check,
    // any word that ends in "captcha" among them.
    for (
      const address of [
        "https://site.test/auth?reason=BOT",
        "https://site.test/auth?reason=suspectedBot",
        "https://site.test/auth?is_robot=1",
        "https://site.test/auth?via=antibot",
        "https://site.test/auth?via=captcha",
        "https://site.test/auth?via=recaptcha",
        "https://site.test/auth?via=somecaptcha"
      ]
    ) {
      assert.strictEqual(signInAt(address, home), "blocked", address)
    }
    // A parameter the page asked for had with another value, or a search for bots that a check sends away, says why.
    assert.strictEqual(
      signInAt("https://site.test/auth?from=bot-detection", "https://site.test/?from=home"),
      "blocked"
    )
    assert.strictEqual(
      signInAt("https://site.test/accounts/auth?from=bot-detection", "https://site.test/jobs?q=bot"),
      "blocked"
    )
    // A reason that, read beside a sign-in page on another origin, would name the path of the page asked for: no
    // return to it, since the page asked for is on its own origin.
    assert.strictEqual(
      signInAt(
        "https://accounts.site.test/articles/auth?from=bot-detection",
        "https://www.site.test/articles/%62ot-detection"
      ),
      "blocked"
    )
    // A new reason a parameter of the same letters, split at another `=`, holds.
    assert.strictEqual(
      signInAt("https://site.test/auth?reason=bot%3Ddetected", "https://site.test/jobs?reason%3Dbot=detected"),
      "blocked"
    )
  })

  it("reads no check for bots in a page to return to, a sign-in page asked for, or a page whose address names bots for itself", () => {
    // A page for members only, which sends its visitor to sign in and back.
    assert.strictEqual(signInAt("https://shop.test/auth?next=%2Faccount", "https://shop.test/account"), "ok")
    // The page to return to names bots, however the address asked for spells it.
    for (const askedAt of ["https://forum.test/bots/list", "https://forum.test/%62ots/list"]) {
      assert.strictEqual(signInAt("https://forum.test/auth?next=%2Fbots%2Flist", askedAt), "ok", askedAt)
      assert.strictEqual(
        signInAt("https://forum.test/auth?continue=https%3A%2F%2Fforum.test%2Fbots%2Flist", askedAt),
        "ok",
        askedAt
      )
    }
    // An article whose slug names robots, with a sign-in form in its sidebar, reached from its short link, and a
    // page on a host or a path that names bots or a CAPTCHA.
    for (
      const [address, from] of [
        ["https://blog.example/2026/12/07/teaching-robots-to-walk/", "https://blog.example/?p=42"],
        ["https://bots.site.test/auth", "https://bots.site.test/"],
        ["https://site.test/captcha/auth", "https://site.test/"],
        ["https://site.test/antibot/auth", "https://site.test/"]
      ] as const
    ) {
      assert.strictEqual(signInAt(address, from), "ok", address)
    }
    // A search for bots that the site sends on with its terms, to a page with a sign-in form in its header.
    assert.strictEqual(signInAt("https://site.test/search?q=bot&page=1", "https://site.test/search?q=bot"), "ok")
    // A page to return to named relative to the sign-in page, as a page about bots beside it, however the address
    // asked for spells it, and when its path does not decode, as written.
    for (
      const [address, askedAt] of [
        ["https://forum.test/forums/auth?next=bots", "https://forum.test/forums/bots"],
        ["https://forum.test/forums/auth?next=bots", "https://forum.test/forums/%62ots"],
        ["https://forum.test/forums/auth?next=bots%25E0", "https://forum.test/forums/bots%E0"]
      ] as const
    ) {
      assert.strictEqual(signInAt(address, askedAt), "ok", askedAt)
    }
    // The reading chosen where a value both names the page asked for relative to the sign-in page and holds a word
    // for a check for bots: a return, as above, though a site might mean it as its reason. No reading of the value
    // tells the two apart, and this one reads no return to the page asked for as a reason.
    assert.strictEqual(
      signInAt("https://site.test/articles/auth?from=bot-detection", "https://site.test/articles/bot-detection"),
      "ok"
    )
    // A document the caller's own input led the page to, as its own search for robots, whose query holds the
    // caller's words, however a sign-in page it might be.
    for (
      const address of [
        "https://forum.example/search?q=robot+vacuum",
        "https://accounts.site.test/auth?from=bot-detection"
      ]
    ) {
      assert.strictEqual(signInAt(address, undefined), "ok", address)
    }
    // The sign-in page itself asked for, whatever its address, and with only another fragment.
    const botDetection = "https://accounts.site.test/auth?from=bot-detection"
    assert.strictEqual(signInAt(botDetection, botDetection), "ok")
    assert.strictEqual(signInAt(`${botDetection}#password`, botDetection), "ok")
    // Words that only hold the letters, and the steps ordinary sign-in flows name "challenge".
    for (
      const address of [
        "https://site.test/auth?from=robotics&shelf=bottles",
        "https://accounts.site.test/auth?step=challenge",
        "https://accounts.site.test/authorize?code_challenge=abc&code_challenge_method=S256"
      ]
    ) {
      assert.strictEqual(signInAt(address, "https://site.test/"), "ok", address)
    }
    // A page with no password field at such an address is judged as any other.
    assert.strictEqual(
      signInAt("https://site.test/?from=bot-detection", "https://site.test/", 200, { passwordField: false }),
      "ok"
    )
  })

  it("calls a page that shows next to nothing, at an address the site sent the page asked for to whose query names a check for bots, that check", () => {
    const listing = "https://shop.test/dresses?page=2"
    // As a check's own address names the page to return to, the CAPTCHA it shows and the request it checks.
    const check =
      "https://shop.test/risk/check?captcha_type=7&return=https%3A%2F%2Fshop.test%2Fdresses%3Fpage%3D2&id=E1"
    assert.strictEqual(pageAt(check, listing, 200, emptyCheck), "captcha")
    // Whatever its status, and at any thinness that leads nowhere.
    for (const status of [200, 202, 403, 429]) {
      assert.strictEqual(pageAt(check, listing, status, emptyCheck), "captcha", String(status))
    }
    assert.strictEqual(pageAt(check, listing, 200, { words: thin, links: few }), "captcha")
    // A name that pairs a word for bots with one for a check, apart, run on by a capital or run together, names no
    // CAPTCHA: a challenge, unless the page itself is named for one.
    for (
      const botCheck of [
        "https://shop.test/verify?bot_check=1",
        "https://shop.test/verify?botDetection=1",
        "https://shop.test/verify?robot_verify=1",
        "https://shop.test/verify?botcheck=1",
        "https://shop.test/verify?antibot_challenge=1"
      ]
    ) {
      assert.strictEqual(pageAt(botCheck, listing, 200, emptyCheck), "challenge", botCheck)
      assert.strictEqual(pageAt(botCheck, listing, 200, { ...emptyCheck, captcha: true }), "captcha", botCheck)
      // Or headed as one: titled a CAPTCHA, its first heading the check's.
      assert.strictEqual(
        pageAt(botCheck, listing, 200, { words: thin, links: few, namesACheck: true, headedAsACaptcha: true }),
        "captcha",
        botCheck
      )
    }
    assert.strictEqual(pageAt("https://shop.test/verify?recaptchaToken=a1", listing, 403, emptyCheck), "captcha")
  })

  it("keeps a thin page at an address that names no check of the site's sending, or a page with content there, as before", () => {
    const listing = "https://shop.test/dresses"
    const check = "https://shop.test/risk/check?captcha_type=7"
    // The page asked for itself, with only another fragment, or a document the caller's own input led the page to.
    assert.strictEqual(pageAt(check, check, 200, emptyCheck), "empty")
    assert.strictEqual(pageAt(`${check}#top`, check, 200, emptyCheck), "empty")
    assert.strictEqual(pageAt(check, undefined, 200, emptyCheck), "empty")
    // A query the page asked for had, carried over, or a page to return to that names a CAPTCHA.
    assert.strictEqual(
      pageAt("https://shop.test/search?q=captcha&sort=new", "https://shop.test/search?q=captcha", 200, emptyCheck),
      "empty"
    )
    assert.strictEqual(pageAt("https://shop.test/wait?next=%2Fcaptcha-help", listing, 200, emptyCheck), "empty")
    // A search's terms the site moved into the query, from the path or a page that names them, to a short page of
    // no results that leads almost nowhere: no parameter's name says why.
    const noResults = { words: 12, links: few }
    for (
      const [address, from] of [
        ["https://shop.test/search?q=robot", "https://shop.test/search/robot"],
        ["https://shop.test/search?q=robot", "https://shop.test/robots"],
        ["https://shop.test/search?category=bots&q=captcha", "https://shop.test/bots/captcha"]
      ] as const
    ) {
      assert.strictEqual(pageAt(address, from, 200, noResults), "ok", address)
    }
    // A name with a word for bots and none for a check: the bot a page is about, or what a site concluded of its
    // visitor.
    for (
      const [address, from] of [
        ["https://shop.test/status?bot_id=42", "https://shop.test/bots/42/status"],
        ["https://shop.test/verify?isBot=1", listing],
        ["https://shop.test/verify?robots=all", listing]
      ] as const
    ) {
      assert.strictEqual(pageAt(address, from, 200, noResults), "ok", address)
    }
    // A parameter the address asked for had already, its value only written anew, as a filter's: one whose name
    // names a check, which only a name the address asked for did not have would make a reason, and others.
    for (
      const [address, from] of [
        ["https://shop.test/report?bot_check=1", "https://shop.test/report?bot_check=true"],
        ["https://shop.test/report/?captcha_type=7", "https://shop.test/report?captcha_type=07"],
        ["https://shop.test/traffic/?bot=1", "https://shop.test/traffic?bot=true"],
        ["https://shop.test/report?bot_id=7", "https://shop.test/report?bot_id=007"]
      ] as const
    ) {
      assert.strictEqual(pageAt(address, from, 200, noResults), "ok", address)
    }
    // A reason given only in a value, which a search's terms could be.
    assert.strictEqual(pageAt("https://shop.test/verify?from=bot-detection", listing, 200, noResults), "ok")
    // A 401 that asks for HTTP authentication only asks for credentials, wherever the site led the page.
    assert.strictEqual(
      judge({
        _tag: "Loaded",
        url: "https://shop.test/private/reports?bot_check=1",
        askedFor: "https://shop.test/private/",
        status: 401,
        signals: { ...sitesOwnPage, ...noResults },
        refreshHeaderAfter: undefined,
        asksForAuthentication: true
      }),
      "ok"
    )
    // A page past thin, or one that leads on into the site: the site's own, as before.
    assert.strictEqual(pageAt(check, listing, 200, { words: full, links: few }), "ok")
    assert.strictEqual(pageAt(check, listing, 200, { words: thin, links: many }), "ok")
  })

  it.prop(
    "never reads a page judged at the address asked for, or at it with another fragment, as one the site sent a bot to",
    [AnyAddress, AnyFragment, AnySignals, Count, Schema.Boolean],
    ([address, otherFragment, signals, status, asksForAuthentication]) => {
      // The same page judged at an address with no query, where neither rule on a page the site sent a bot to can
      // apply, as every other rule reads no address.
      const judgedAt = (url: string, askedFor: string) =>
        judge({
          _tag: "Loaded",
          url,
          askedFor,
          status: 100 + (status % 500),
          signals: signals satisfies Content.PageSignals,
          refreshHeaderAfter: undefined,
          asksForAuthentication
        })
      const askedFor = addressOf(address, address.fragment)
      const withoutTheRule = judgedAt("https://site.test/", "https://site.test/")
      assert.strictEqual(judgedAt(askedFor, askedFor), withoutTheRule, askedFor)
      assert.strictEqual(judgedAt(addressOf(address, otherFragment), askedFor), withoutTheRule, askedFor)
    }
  )

  it("calls a sign-in page the site sent the page asked for to blocked, on its own host or another", () => {
    // A profile page sent to the site's home page, which is its sign-in page: titled so, past thin, leading
    // everywhere through its lists of links, with two forms, and a password field once a browser builds it.
    const signInHome = { words: 1_700, links: 400, form: true, titleNamesSignIn: true }
    for (const passwordField of [false, true]) {
      assert.strictEqual(
        pageAt("https://example.com/", "https://example.com/company/acme", 200, { ...signInHome, passwordField }),
        "blocked",
        String(passwordField)
      )
    }
    // A product page sent to another host's sign-in page, whose form a script builds with its password field, and
    // a footer below it: titled "登录" (`titleNamesSignIn`), or with a slogan, as its host names signing in.
    const product = "https://shop.example.com/item/12345.html"
    const footered = { words: 300, links: 40, passwordField: true }
    for (const titleNamesSignIn of [true, false]) {
      assert.strictEqual(
        pageAt("https://login.example.net/", product, 200, { ...footered, titleNamesSignIn }),
        "blocked",
        String(titleNamesSignIn)
      )
    }
    // A profile sent to the sign-in page at a path that names it, titled with the site's name alone, past thin
    // with a long list of languages.
    assert.strictEqual(
      signInAt("https://example.com/accounts/login/?next=%2Facme%2F", "https://example.com/acme/", 200, {
        words: 840,
        links: 120
      }),
      "blocked"
    )
    // A page for members only, sent to sign in and back, as any visitor is: another Session may still be served it.
    assert.strictEqual(signInAt("https://example.com/login?next=%2Faccount", "https://example.com/account"), "blocked")
    // Whatever the sign-in page is served with, as a 401 that asks for credentials.
    assert.strictEqual(signInAt("https://example.com/sign-in", "https://example.com/account", 401), "blocked")
    // Led on by the page renaming its own address, as `history.replaceState` does: its sign-in page is shown in
    // place of the page asked for all the same.
    assert.strictEqual(signInAt("https://example.com/login", "https://example.com/account"), "blocked")
  })

  it("keeps a page the site led the page asked for to its own, when it is no sign-in page, or when the page is not moved", () => {
    const signInPage = { words: thin, links: few, passwordField: true, form: true, titleNamesSignIn: true }
    // A deep page sent to the site's home page, with a sign-in box in its header and the site's name as its title,
    // long or short, with a large menu or a small one: no address says where to return.
    for (const [words, links] of [[full, many], [65, many], [48, 6]] as const) {
      assert.strictEqual(
        signInAt("https://news.example.com/", "https://news.example.com/2026/12/a-long-story", 200, { words, links }),
        "ok",
        `${words} words, ${links} links`
      )
    }
    // So too a thin sign-in page that leads nowhere, under a title and at a path that name no sign-in, though its
    // query names a page to return to: a stated limit, which a title or an address that names signing in lifts.
    assert.strictEqual(
      signInAt("https://example.com/session/new?return_to=%2Facme", "https://example.com/acme", 200, {
        words: thin,
        links: few
      }),
      "ok"
    )
    // Sent to its secure or canonical address, with a trailing slash, a query or a fragment of the site's: the page
    // asked for, however much it reads as a sign-in page.
    assert.strictEqual(pageAt("https://www.example.com/a/?ref=x#top", "http://example.com/a", 200, signInPage), "ok")
    // So too an upgrade to HTTPS from an address that names HTTPS's port.
    assert.strictEqual(
      pageAt("https://portal.example/account", "http://portal.example:443/account", 200, signInPage),
      "ok"
    )
    // A sign-in page asked for, and led on to its next step.
    for (
      const [address, from] of [
        ["https://example.com/login/?next=/", "https://example.com/login"],
        ["https://example.com/login/identifier", "https://example.com/login"],
        ["https://login.example.net/u/password", "https://login.example.net/"]
      ] as const
    ) {
      assert.strictEqual(pageAt(address, from, 200, signInPage), "ok", address)
    }
    // A page the site did not lead on: at the address asked for, or one the caller's own input led the page to.
    assert.strictEqual(pageAt("https://example.com/login", "https://example.com/login", 200, signInPage), "ok")
    assert.strictEqual(pageAt("https://example.com/login", undefined, 200, signInPage), "ok")
    // A page with neither a form nor a password field asks for nothing, however its title and address read.
    assert.strictEqual(
      pageAt("https://example.com/login", "https://example.com/acme", 200, { titleNamesSignIn: true }),
      "ok"
    )
    // An article about signing in, with a search form, reached from its short link: its slug holds other words,
    // one of them past an encoded slash.
    for (
      const address of [
        "https://example.com/help/how-to-log-in",
        "https://example.com/kb/login%2Ftroubleshooting",
        "https://example.com/kb/login.php%2Ftroubleshooting",
        "https://example.com/kb/login.aspx%2Ftroubleshooting",
        "https://example.com/kb/login-%E6%95%85%E9%9A%9C%E6%8E%92%E9%99%A4"
      ]
    ) {
      assert.strictEqual(pageAt(address, "https://example.com/?p=7", 200, { form: true }), "ok", address)
    }
    // A check the site sent the page to, at a sign-in host, that shows next to nothing but its form: the check, of
    // its kind, as before.
    const product = "https://shop.example.com/item/12345.html"
    const checkForm = { ...emptyCheck, form: true }
    assert.strictEqual(pageAt("https://login.example.net/?bot_check=1", product, 200, checkForm), "challenge")
    assert.strictEqual(pageAt("https://login.example.net/?captcha_type=7", product, 200, checkForm), "captcha")
    // A response that asks for HTTP authentication, and a request whose actions, still to run, may sign in.
    assert.strictEqual(toSignIn(true, false), "ok")
    assert.strictEqual(toSignIn(false, true), "ok")
    assert.strictEqual(toSignIn(false, false), "blocked")
  })

  it("keeps a short home page with a sign-in box in its header the site's own, whatever place its query names", () => {
    // A club's old page redirected to its home page of 48 words and six links, whose header holds a sign-in box,
    // with a query whose value holds a slash, as a time zone or a campaign does.
    for (
      const home of [
        "https://club.example/",
        "https://club.example/?timezone=America%2FNew_York",
        "https://club.example/?utm_campaign=summer%2Ffall"
      ]
    ) {
      assert.strictEqual(
        signInAt(home, "https://club.example/old-classes", 200, { words: 48, links: 6 }),
        "ok",
        home
      )
    }
  })

  it.prop(
    "reads a host's label or a path's segment as a sign-in page by its words alone, however written",
    [
      Schema.Literals(["log", "Log", "LOG", "sign", "Sign"]),
      Schema.Literals(["in", "In", "IN", "on", "On"]),
      Schema.Literals(["", "-", "_", " "]),
      Schema.Literals(["", ".php", ".html", ".aspx"]),
      Schema.Literals(["", "accounts/", "u/"]),
      Schema.Literals(["", "-help", "how-to-", "/help", "-故障排除"])
    ],
    ([verb, particle, joiner, extension, folder, otherWords]) => {
      const named = `${verb}${joiner}${particle}`
      const segment = otherWords === "how-to-" ? `how-to-${named}` : `${named}${otherWords}`
      const signInPath = `https://example.com/${folder}${encodeURIComponent(`${segment}${extension}`)}`
      const verdict = otherWords === "" ? "blocked" : "ok"
      // Past thin, under a title that names no sign-in: only the address says what the page is.
      assert.strictEqual(signInAt(signInPath, "https://example.com/acme"), verdict, signInPath)
      // A host's label holds no underscore, space or extension.
      if (joiner === "" || joiner === "-") {
        const signInHost = `https://${named}${otherWords === "-help" ? otherWords : ""}.example.net/`
        const hostVerdict = otherWords === "-help" ? "ok" : "blocked"
        assert.strictEqual(signInAt(signInHost, "https://example.com/acme"), hostVerdict, signInHost)
      }
      // Asked for at such an address, the page is a sign-in page led on to its next step, wherever it goes.
      if (otherWords === "") {
        const welcome = { titleNamesSignIn: true, words: thin }
        assert.strictEqual(signInAt("https://example.com/welcome", signInPath, 200, welcome), "ok", signInPath)
      }
    }
  )

  it.effect("calls a page that asks its visitor to click a button to continue, which the site sent the page asked for to, blocked, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const notice = yield* signalsOf(continuePage)
      // Among the shop's menus and footer, which lead everywhere in the site.
      assert.isAtLeast(notice.links, 10)
      assert.isTrue(notice.asksToContinue)
      const product = "https://shop.example/item/123"
      for (const status of [200, 403]) {
        assert.strictEqual(pageAt("https://shop.example/continue", product, status, notice), "blocked", String(status))
      }
      // On another host too.
      assert.strictEqual(pageAt("https://checkpoint.example.net/", product, 200, notice), "blocked")
      // Asked for itself, led to by the caller's own input, or moved only to the address asked for with a query: the
      // site's own page.
      assert.strictEqual(pageAt("https://shop.example/continue", "https://shop.example/continue", 200, notice), "ok")
      assert.strictEqual(pageAt("https://shop.example/continue", undefined, 200, notice), "ok")
      assert.strictEqual(pageAt(`${product}?ref=continue`, product, 200, notice), "ok")
      // A short product page that links on to read more, at the address asked for.
      const productPage = yield* signalsOf(shortProductPage)
      assert.isFalse(productPage.asksToContinue)
      assert.strictEqual(pageAt(product, product, 200, productPage), "ok")
      // A page that asks its visitor to follow a link, beside its header's search box, which is no button to press.
      const linkOnly = yield* signalsOf(linkOnlyNoticePage)
      assert.isFalse(linkOnly.asksToContinue)
      assert.strictEqual(pageAt("https://shop.example/orders", "https://shop.example/account", 200, linkOnly), "ok")
      // A checkout's next step, whose content runs past the few hundred characters of such a notice.
      const checkout = yield* signalsOf(checkoutStepPage)
      assert.isFalse(checkout.asksToContinue)
      assert.strictEqual(
        pageAt("https://shop.example/checkout/review", "https://shop.example/checkout", 200, checkout),
        "ok"
      )
    }).pipe(Effect.provide(Content.layer)))

  it.prop(
    "never reads a sign-in page, or one that asks to click a button to continue, as one the site sent its visitor to when only the scheme, a default port, `www.`, a trailing slash, the query or the fragment changed",
    [Schema.Literals(["", "a", "company/acme", "accounts/sign-in"]), AnyWriting, AnyWriting],
    ([path, from, to]) => {
      const written = ({ fragment, port, query, scheme, slash, www }: typeof AnyWriting.Type) =>
        `${scheme}://${www ? "www." : ""}example.com${port}/${path}${
          slash && path !== "" ? "/" : ""
        }${query}${fragment}`
      const signInPage = { words: thin, links: few, passwordField: true, form: true, titleNamesSignIn: true }
      assert.strictEqual(pageAt(written(to), written(from), 200, signInPage), "ok", written(to))
      assert.strictEqual(pageAt(written(to), written(from), 200, { asksToContinue: true }), "ok", written(to))
    }
  )

  it("tells a CAPTCHA and a challenge apart among refusals", () => {
    assert.strictEqual(loaded(403, { words: thin, captcha: true }), "captcha")
    assert.strictEqual(loaded(429, { words: thin, refreshAfter: 5 }), "challenge")
    assert.strictEqual(loaded(403, { words: thin }, 3), "challenge")
    assert.strictEqual(loaded(403, { words: thin, refreshAfter: 300 }), "blocked")
  })

  it("returns a refusal with plenty of content as the site's own page", () => {
    assert.strictEqual(loaded(403, { words: full }), "ok")
    assert.strictEqual(loaded(403, { words: full, captcha: true }), "ok")
  })

  it("calls a refused page whose title says access was refused blocked, at any length and with any links", () => {
    for (const status of [202, 401, 403, 405, 429]) {
      assert.strictEqual(loaded(status, { titleRefusesAccess: true, namesARefusal: true }), "blocked", String(status))
    }
    // Served as a success, or with a password field, as a sign-in page that says access is restricted: as before.
    assert.strictEqual(loaded(200, { titleRefusesAccess: true, namesARefusal: true }), "ok")
    assert.strictEqual(loaded(403, { titleRefusesAccess: true, passwordField: true, form: true }), "ok")
    // A CAPTCHA named in its HTML may be any of the site's forms', as a newsletter's sign-up: blocked still.
    assert.strictEqual(loaded(403, { titleRefusesAccess: true, namesARefusal: true, captcha: true }), "blocked")
    // One that sends itself elsewhere within 30 seconds is a check that may pass, as any such block is.
    assert.strictEqual(loaded(429, { titleRefusesAccess: true, namesARefusal: true }, 5), "challenge")
    // A title that names traffic, not a refusal of access, as a site's own report on a 202: the site's own page.
    assert.strictEqual(loaded(202, { namesARefusal: true }), "ok")
  })

  it("never calls a page blocked for signs that ordinary pages have too", () => {
    // A sign-in page with an invisible CAPTCHA, a "redirecting" notice, a
    // site's own short error and maintenance pages.
    assert.strictEqual(loaded(200, { words: thin, captcha: true }), "ok")
    assert.strictEqual(loaded(200, { words: thin, refreshAfter: 5 }), "ok")
    assert.strictEqual(loaded(404, { words: thin, refreshAfter: 5 }, 0), "ok")
    assert.strictEqual(loaded(503, { words: 5 }), "ok")
    assert.strictEqual(loaded(500, { words: thin }), "ok")
  })

  it("calls a refused page that leads nowhere in the site and says it refuses a block, whatever its words", () => {
    // A refusal that explains itself at length, with a link or two to the
    // vendor or the home page, and one with a CAPTCHA below its explanation.
    assert.strictEqual(loaded(403, { words: 120, links: 1, namesARefusal: true }), "blocked")
    assert.strictEqual(loaded(429, { words: 180, links: 3, captcha: true }), "captcha")
    assert.strictEqual(loaded(405, { words: 61, links: 0, captcha: true }), "captcha")
    // The site's own page about a refusal leads on into the site, or says
    // nothing of a check or a refusal of access, however few its links.
    assert.strictEqual(loaded(403, { words: 120, links: many, namesARefusal: true }), "ok")
    assert.strictEqual(loaded(403, { words: 197, links: 0 }), "ok")
    // A long sign-in page, whatever it says; a thin refused one is still a block.
    assert.strictEqual(loaded(403, { words: 150, links: few, passwordField: true, namesARefusal: true }), "ok")
    assert.strictEqual(loaded(403, { words: 150, links: few, passwordField: true, captcha: true }), "ok")
    assert.strictEqual(loaded(403, { words: thin, passwordField: true, namesARefusal: true }), "blocked")
    assert.strictEqual(loaded(202, { words: 157, links: 0 }), "ok")
  })

  it("calls a refused page that says it checks its visitor a challenge", () => {
    assert.strictEqual(loaded(403, { words: 117, links: few, namesACheck: true }), "challenge")
    assert.strictEqual(loaded(401, { words: thin, namesACheck: true }), "challenge")
    assert.strictEqual(loaded(403, { words: thin, namesARefusal: true }), "blocked")
  })

  it("calls a thin page that leads nowhere and says it checks or refuses its visitor a block, with any status", () => {
    assert.strictEqual(loaded(200, { words: 58, links: 3, namesARefusal: true }), "blocked")
    assert.strictEqual(loaded(200, { words: thin, links: 0, namesACheck: true }), "challenge")
    assert.strictEqual(loaded(200, { words: thin, links: 0, namesACheck: true, captcha: true }), "captcha")
    assert.strictEqual(loaded(503, { words: thin, links: few, namesARefusal: true }), "blocked")
  })

  it("never calls a page blocked for what it says when it is the site's own", () => {
    // An article about blocked traffic, a short page of the site's with its
    // menu, and a sign-in page that says access is for members.
    assert.strictEqual(loaded(200, { namesARefusal: true, namesACheck: true }), "ok")
    assert.strictEqual(loaded(200, { words: thin, namesARefusal: true }), "ok")
    assert.strictEqual(loaded(200, { words: thin, links: few, namesARefusal: true, passwordField: true }), "ok")
    // A 401 that asks for HTTP authentication, whatever it says.
    assert.strictEqual(loaded(401, { words: thin, links: few, namesARefusal: true }, undefined, true), "ok")
    // A long page with few links is no stand-in either, whatever it says.
    assert.strictEqual(loaded(200, { links: few, namesACheck: true }), "ok")
    // A tiny page that says nothing of the kind, such as a domain's placeholder.
    assert.strictEqual(loaded(200, { words: thin, links: 1 }), "ok")
  })

  it("calls a thin page that leads nowhere and says only that a service powers and protects it a challenge, and no other page", () => {
    assert.strictEqual(loaded(200, { words: 5, links: 1, namesAProtection: true }), "challenge")
    // A refusal that is thin and leads nowhere is a check by it too; one that leads on is a plain refusal.
    assert.strictEqual(loaded(403, { words: thin, links: few, namesAProtection: true }), "challenge")
    assert.strictEqual(loaded(403, { words: thin, links: 10, namesAProtection: true }), "blocked")
    // A site's own page that credits a service in its footer: past thin, or leading on into the site.
    assert.strictEqual(loaded(403, { words: 132, links: 0, namesAProtection: true }), "ok")
    assert.strictEqual(loaded(200, { words: 132, links: 0, namesAProtection: true }), "ok")
    assert.strictEqual(loaded(200, { words: thin, links: many, namesAProtection: true }), "ok")
  })

  it("calls a page that leads nowhere and says the site took its visitor for a bot a block, at any length and with any status", () => {
    // Explaining at length why, as such a page does, past thin.
    assert.strictEqual(loaded(200, { words: 105, links: 0, suspectsABot: true }), "blocked")
    assert.strictEqual(loaded(200, { words: full, links: few, suspectsABot: true }), "blocked")
    assert.strictEqual(loaded(404, { words: thin, links: 0, suspectsABot: true }), "blocked")
    // Its kind is read as any block's.
    assert.strictEqual(loaded(200, { words: 105, links: 0, suspectsABot: true, captcha: true }), "captcha")
    assert.strictEqual(loaded(200, { words: 105, links: 0, suspectsABot: true, namesACheck: true }), "challenge")
    // An article about bots leads on into its site; a sign-in page is the site's own.
    assert.strictEqual(loaded(200, { links: many, suspectsABot: true }), "ok")
    assert.strictEqual(loaded(200, { words: 105, links: 0, suspectsABot: true, passwordField: true }), "ok")
    assert.strictEqual(loaded(401, { words: thin, links: 0, suspectsABot: true }, undefined, true), "ok")
    // A 401 sign-in page, which asks for no HTTP authentication but has a password field, only asks for credentials.
    assert.strictEqual(loaded(401, { words: thin, links: 0, suspectsABot: true, passwordField: true }), "ok")
  })

  it("calls a page that leads nowhere and states it was refused with 403 a block, at any length and with any status", () => {
    assert.strictEqual(loaded(200, { words: 2, links: 0, statesItIsForbidden: true }), "blocked")
    // Beside a long notice of the site's own, about cookies.
    assert.strictEqual(loaded(200, { words: 500, links: 1, statesItIsForbidden: true }), "blocked")
    assert.strictEqual(loaded(404, { words: full, links: few, statesItIsForbidden: true }), "blocked")
    // Its kind is read as any block's.
    assert.strictEqual(loaded(200, { words: 500, links: 1, statesItIsForbidden: true, captcha: true }), "captcha")
    // A page that leads on into its site, and a sign-in page, are the site's own.
    assert.strictEqual(loaded(200, { links: many, statesItIsForbidden: true }), "ok")
    assert.strictEqual(loaded(200, { words: 500, links: 1, statesItIsForbidden: true, passwordField: true }), "ok")
    assert.strictEqual(loaded(401, { words: thin, links: 0, statesItIsForbidden: true }, undefined, true), "ok")
    // A page whose body is empty and whose title alone states it is a block, not `empty`.
    assert.strictEqual(loaded(200, { words: 0, links: 0, statesItIsForbidden: true }), "blocked")
    // A block is read before an error: a page that states 403 and also says something went wrong is a block.
    assert.strictEqual(loaded(200, { words: 5, links: 0, statesItIsForbidden: true, namesAnError: true }), "blocked")
  })

  it("calls a thin page served as a success, with no link and no form, that says an error happened an error", () => {
    for (const status of [200, 203]) {
      assert.strictEqual(loaded(status, { words: 12, links: 0, namesAnError: true }), "error", String(status))
    }
    // Something to follow or fill in, more to read, or a status that is no success: the site's own page, as before.
    assert.strictEqual(loaded(200, { words: 12, links: 1, namesAnError: true }), "ok")
    assert.strictEqual(loaded(200, { words: 12, links: 0, form: true, namesAnError: true }), "ok")
    assert.strictEqual(loaded(200, { words: 120, links: 0, namesAnError: true }), "ok")
    for (const status of [404, 500, 503]) {
      assert.strictEqual(loaded(status, { words: 12, links: 0, namesAnError: true }), "ok", String(status))
    }
    // A page whose body is empty but whose title says it failed says why it is empty.
    assert.strictEqual(loaded(200, { words: 0, links: 0, namesAnError: true }), "error")
    assert.strictEqual(loaded(200, { words: 0, links: 0 }), "empty")
    // A block is read first, as a refusal that also says something went wrong.
    assert.strictEqual(loaded(403, { words: 12, links: 0, namesAnError: true }), "blocked")
    assert.strictEqual(loaded(200, { words: 12, links: 0, namesAnError: true, namesARefusal: true }), "blocked")
  })

  it("calls a page that shows no words empty, unless the site refused it", () => {
    assert.strictEqual(loaded(200, { words: 0 }), "empty")
    assert.strictEqual(loaded(404, { words: 0 }), "empty")
    assert.strictEqual(loaded(403, { words: 0 }), "blocked")
  })

  it("calls a page that plays a video or a sound and shows no words the site's own page", () => {
    assert.strictEqual(loaded(200, { words: 0, playsMedia: true }), "ok")
    // Refused, it is a block still.
    assert.strictEqual(loaded(403, { words: 0, playsMedia: true }), "blocked")
  })

  it.effect("reads a refusal that says it took its visitor for a bot, and a check powered and protected by a service, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // Past thin, with no link: a page served with 200 at this length was the site's own before.
      const suspicion = yield* signalsOf(botSuspicionPage)
      assert.isAtLeast(suspicion.words, 100)
      assert.strictEqual(suspicion.links, 0)
      assert.strictEqual(loaded(200, suspicion), "blocked")
      assert.strictEqual(loaded(200, yield* signalsOf(protectedCheckPage)), "challenge")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads the site's own page whose only bot phrase is in text a browser never draws as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // Past thin and leading nowhere, as the refusal above is.
      const undrawn = yield* signalsOf(undrawnBotPhrasePage)
      assert.isAtLeast(undrawn.words, 100)
      assert.isBelow(undrawn.links, 10)
      assert.isFalse(undrawn.suspectsABot)
      assert.strictEqual(loaded(200, undrawn), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a check in the site's own words that asks its visitor to press and hold a button, and not a device's, a robot's or a keyboard's help, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const check = yield* signalsOf(pressAndHoldPage)
      // Served with 200, as the measured page was: only what it says makes it a block.
      assert.strictEqual(loaded(200, check), "captcha")
      // The same signals with as many links as a site's own page shows are the site's.
      assert.strictEqual(loaded(200, { ...check, links: many }), "ok")
      // A site's own help pages, each as thin and leading almost nowhere, with no password field, that ask the same:
      // a device's, which says no "a human" and denies no robot or bot; a robot vacuum's, which names a robot and
      // denies none; and a keyboard's, which says the bare word "human". Only what each says keeps it the site's own.
      for (const page of [deviceHelpPage, robotHelpPage, keyboardHelpPage]) {
        const help = yield* signalsOf(page)
        assert.isBelow(help.words, 100, page)
        assert.isBelow(help.links, 10, page)
        assert.isFalse(help.passwordField, page)
        assert.strictEqual(loaded(200, help), "ok", page)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a check served with 200 that says in another language than English that it checks its visitor is not a robot, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const check = yield* signalsOf(notARobotCheckPage)
      // Thin and leading nowhere, with no CAPTCHA named: only what it says makes it a block.
      assert.isBelow(check.words, 100)
      assert.isBelow(check.links, 10)
      assert.isFalse(check.captcha)
      assert.strictEqual(loaded(200, check), "challenge")
      // The same words on a site's own page, which leads on into the site, are the site's.
      assert.strictEqual(loaded(200, { ...check, links: many }), "ok")
      // Such a check headed in Turkish capitals; in Chinese or Korean with part of its words in inline markup; with
      // "if" in its own instruction; or in its own form, which asks for one answer.
      for (
        const checkPage of [
          ...[
            "ROBOT OLMADIĞINIZI DOĞRULAYIN",
            "请确认您<strong>不是机器人</strong>",
            "로봇이 <strong>아님</strong>을 확인해 주세요",
            "Wenn Sie fortfahren möchten, bestätigen Sie bitte, dass Sie kein Roboter sind",
            "Klicken Sie auf Weiter, wenn Sie kein Roboter sind"
          ].map((heading) => fixturePage(`<h1>${heading}</h1><button type="button">Weiter</button>`)),
          fixturePage(
            "<form><h1>Подтвердите, что вы не робот</h1><label>Сколько будет три плюс пять? " +
              "<input name=\"answer\"></label><button>Проверить</button></form>",
            "<title>Проверка безопасности</title>"
          )
        ]
      ) {
        const signals = yield* signalsOf(checkPage)
        assert.strictEqual(loaded(200, signals), "challenge", checkPage)
      }
      // A site's own short pages, each thin and leading nowhere, that say such words outside a title or a heading,
      // in the first person, quoted, in a form to fill in or after "if": a contact form's own checkbox and its
      // verification step, shown or kept hidden by a style; a help page's sentence on a device; a series' episode;
      // searches that found nothing for them; and a help page headed with what to do if the visitor is not a robot.
      for (
        const own of [
          fixturePage(
            "<h1>Kontakt</h1><form><input type=\"email\" name=\"email\"><textarea name=\"message\"></textarea>" +
              "<label><input type=\"checkbox\"> Ich bin kein Roboter</label>" +
              "<section style=\"display:none\"><h2>Ich bin kein Roboter</h2></section><button>Senden</button></form>",
            "<title>Kontakt</title>"
          ),
          fixturePage(
            "<h1>Устройства</h1><p>Если вы не робот-пылесос, удалите устройство из списка.</p>",
            "<title>Устройства</title>"
          ),
          fixturePage("<h1>Я не робот</h1><p>Сериал, 2022. Серия 1.</p>", "<title>Я не робот — 1 серия</title>"),
          fixturePage("<h1>Результаты поиска: Я не робот</h1><p>Ничего не найдено.</p>"),
          fixturePage("<h1>0 результатов для \u2018вы не робот\u2019</h1>"),
          fixturePage("<h1>По запросу <q>вы не робот</q> ничего не найдено</h1>"),
          fixturePage(
            "<h1>Aucun résultat pour \u2018l\u2019aide pour vérifier que vous n\u2019êtes pas un robot\u2019</h1>"
          ),
          fixturePage(
            "<h1>Aucun résultat pour \u2018l\u2019<em>aide</em> pour vérifier que vous n\u2019êtes pas un robot\u2019</h1>"
          ),
          fixturePage("<h1>Нет результатов по запросу \"\"Проверяем, что вы не робот\"\"</h1>"),
          // A contact form's own verification step, headed in the second person, shown or kept hidden by a style.
          fixturePage(
            "<h1>Kontakt</h1><form><input type=\"email\" name=\"email\"><textarea name=\"message\"></textarea>" +
              "<h2>Bitte bestätigen Sie, dass Sie kein Roboter sind</h2><input type=\"checkbox\">" +
              "<button>Senden</button></form>",
            "<title>Kontakt</title>"
          ),
          fixturePage(
            "<h1>Kontakt</h1><form><input type=\"email\" name=\"email\"><textarea name=\"message\"></textarea>" +
              "<section style=\"display:none\"><h2>Bitte bestätigen Sie, dass Sie kein Roboter sind</h2></section>" +
              "<button>Senden</button></form>",
            "<title>Kontakt</title>"
          ),
          // A help page headed with what to do if the visitor is not a robot.
          fixturePage("<h1>Что делать, если вы не робот?</h1><p>Обновите страницу и попробуйте снова.</p>"),
          fixturePage("<h1>По запросу «Вы не робот» ничего не найдено</h1>", "<title>Поиск: «вы не робот»</title>")
        ]
      ) {
        const signals = yield* signalsOf(own)
        assert.isBelow(signals.words, 100, own)
        assert.isBelow(signals.links, 10, own)
        assert.strictEqual(loaded(200, signals), "ok", own)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a real article or help page that says its visitor is not a robot, in English or another language, as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // News stories about CAPTCHAs, in Russian and German titled and headed with what a check says to its visitor,
      // and in English with "I'm not a robot" in their text: past thin, and leading nowhere, as an article read in
      // `http` Mode whose menu a script builds does.
      const articles = [
        fixturePage(
          "<article><h1>Почему сайты просят подтвердить, что вы не робот</h1>" +
            story(
              "Проверки появляются, когда сайт видит много запросов с одного адреса. Посетитель отмечает галочку " +
                "или выбирает картинки, и сайт открывается снова. Эксперты советуют не спешить и обновить страницу."
            ) +
            "<p><a href=\"/news\">Все новости</a></p></article>",
          "<title>Почему сайты просят подтвердить, что вы не робот</title>"
        ),
        fixturePage(
          "<article><h1>Warum Websites fragen, ob Sie kein Roboter sind</h1>" +
            "<h2>Woran Sie erkennen, dass Sie kein Roboter sind</h2>" +
            story(
              "Viele Websites zeigen eine Prüfung, wenn von einer Adresse sehr viele Anfragen kommen. Besucher " +
                "setzen ein Häkchen oder wählen Bilder aus, und die Seite öffnet sich wieder wie gewohnt."
            ) +
            "<p><a href=\"/news\">Alle Nachrichten</a></p></article>",
          "<title>Warum Websites fragen, ob Sie kein Roboter sind</title>"
        ),
        fixturePage(
          "<article><h1>Why sites keep asking if you are human</h1>" +
            story(
              "Ticking the box that says \u201cI'm not a robot\u201d is the most common check on the web. Sites " +
                "show it when one address sends many requests, and most visitors pass it in a second or two."
            ) +
            "<p><a href=\"/news\">All news</a></p></article>",
          "<title>Why sites keep asking if you are human</title>"
        )
      ]
      for (const article of articles) {
        const signals = yield* signalsOf(article)
        assert.isAtLeast(signals.words, 100, article)
        assert.isBelow(signals.links, 10, article)
        assert.strictEqual(loaded(200, signals), "ok", article)
      }
      // Help pages: a short one that says it only in its text, leading nowhere; and a short one headed with it among
      // the site's menus, which lead on into the site.
      const helpInText = fixturePage(
        "<h1>Anmeldung</h1><p>Bestätigen Sie, dass Sie kein Roboter sind, indem Sie das Kästchen markieren.</p>" +
          "<p><a href=\"/hilfe\">Weitere Hilfe</a></p>",
        "<title>Hilfe: Anmeldung</title>"
      )
      const inText = yield* signalsOf(helpInText)
      assert.isBelow(inText.words, 100)
      assert.isBelow(inText.links, 10)
      assert.strictEqual(loaded(200, inText), "ok")
      const helpHeaded = yield* signalsOf(
        fixturePage(
          `<nav>${
            [
              "Главная",
              "Помощь",
              "Безопасность",
              "Вход",
              "Аккаунт",
              "Почта",
              "Новости",
              "Контакты",
              "Вакансии",
              "Пресса"
            ]
              .map((name, index) => `<a href="/${index}">${name}</a>`).join("")
          }</nav><h1>Как подтвердить, что вы не робот</h1><p>Отметьте галочку и нажмите «Продолжить».</p>`,
          "<title>Помощь</title>"
        )
      )
      assert.isBelow(helpHeaded.words, 100)
      assert.isTrue(helpHeaded.namesACheck)
      assert.strictEqual(loaded(200, helpHeaded), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a check that says in another language that it is checking its visitor's browser as a challenge, and a long help page about such checks as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // A check that says so in a paragraph of its own beside a spinner, under a title that says nothing; and one
      // that says so in its heading. Each is thin and leads nowhere, whatever status the site serves it with.
      const checks = [
        "Проверяем браузер",
        "Нужна небольшая проверка браузера",
        "Перевіряємо ваш браузер",
        "Ihr Browser wird überprüft",
        "Vérification de votre navigateur",
        "Verificando tu navegador",
        "Verificando seu navegador",
        "Stiamo verificando il tuo browser",
        "Sprawdzanie przeglądarki",
        "Tarayıcınız kontrol ediliyor",
        "正在检查您的浏览器",
        "ブラウザを確認しています",
        "브라우저를 확인하는 중입니다"
      ].flatMap((words) => [
        fixturePage(`<div><p>${words}</p><div class="spinner"></div></div>`, "<title>...</title>"),
        fixturePage(`<h1>${words}</h1><p><a href="/help">?</a></p>`)
      ])
      for (const check of checks) {
        const signals = yield* signalsOf(check)
        assert.isBelow(signals.words, 100, check)
        assert.isBelow(signals.links, 10, check)
        for (const status of [200, 403, 498]) {
          assert.strictEqual(loaded(status, signals), "challenge", `${status} ${check}`)
        }
      }
      // Help pages and articles about such checks, past thin, and leading nowhere, as a page read in `http` Mode
      // whose menu a script builds does.
      const helpPages = [
        fixturePage(
          "<article><h1>Проверка браузера: зачем сайты проверяют ваш браузер</h1>" +
            story(
              "Иногда сайт показывает страницу «Проверяем браузер» на несколько секунд. Так сайт убеждается, что " +
                "запросы приходят от обычного браузера. Если проверка браузера не проходит, обновите страницу."
            ) +
            "<p><a href=\"/help\">Вся справка</a></p></article>",
          "<title>Проверка браузера — Справка</title>"
        ),
        fixturePage(
          "<article><h1>Warum Ihr Browser überprüft wird</h1>" +
            story(
              "Manche Websites zeigen kurz den Hinweis, dass Ihr Browser überprüft wird. Die Überprüfung Ihres " +
                "Browsers dauert meist nur wenige Sekunden, danach öffnet sich die Seite wieder wie gewohnt."
            ) +
            "<p><a href=\"/hilfe\">Alle Hilfethemen</a></p></article>",
          "<title>Hilfe: Browser-Überprüfung</title>"
        ),
        fixturePage(
          "<article><h1>为什么网站会显示“正在检查您的浏览器”</h1>" +
            story(
              "有些网站在打开之前会显示正在检查您的浏览器的页面。这通常只需要几秒钟，之后页面会自动打开。" +
                "如果页面一直没有打开，可以刷新页面或者稍后再试。"
            ) +
            "<p><a href=\"/help\">帮助中心</a></p></article>",
          "<title>帮助中心</title>"
        )
      ]
      for (const help of helpPages) {
        const signals = yield* signalsOf(help)
        assert.isAtLeast(signals.words, 100, help)
        assert.isBelow(signals.links, 10, help)
        assert.isTrue(signals.namesACheck, help)
        assert.strictEqual(loaded(200, signals), "ok", help)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a notice that it detected unusual traffic or behavior as a block, and a long article about such notices as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // A refusal served with 403 under a long dialog about cookies, which takes it past thin, with a link or two.
      const paused = yield* signalsOf(fixturePage(
        "<h1>Your visit is on hold</h1>" +
          "<p>We've detected unusual behavior on either your network or your browser.</p>" +
          "<ul><li>Sign in if you haven't already</li><li>Try another network</li></ul>" +
          "<div role=\"dialog\"><h2>Your privacy</h2>" +
          story(
            "We and our partners store and read cookies on your device to make the site work, to measure how it " +
              "is used and to show you relevant offers. You can accept or refuse them in the settings below."
          ) +
          "<button>Accept all</button><button>Reject all</button><a href=\"/privacy\">Privacy policy</a></div>",
        "<title>Your visit is on hold</title>"
      ))
      assert.isAtLeast(paused.words, 100)
      assert.isBelow(paused.links, 10)
      assert.strictEqual(loaded(403, paused), "blocked")
      // The same refusal that names the visitor's address, whose dots end no sentence.
      const pausedAt = yield* signalsOf(fixturePage(
        "<h1>Your visit is on hold</h1><p>We've detected unusual behavior from IP address 192.0.2.20 on your network.</p>" +
          story("We and our partners store and read cookies on your device to make the site work and measure it."),
        "<title>Your visit is on hold</title>"
      ))
      assert.isAtLeast(pausedAt.words, 100)
      assert.strictEqual(loaded(403, pausedAt), "blocked")
      // Short notices that say so in another language, served with 200 or with 429: thin, and leading nowhere.
      for (
        const notice of [
          "Мы обнаружили необычный трафик из вашей сети. Повторите попытку позже.",
          "Ми виявили незвичний трафік з вашої мережі. Спробуйте пізніше.",
          "Wir haben ungewöhnlichen Datenverkehr aus Ihrem Netzwerk festgestellt.",
          "Nous avons détecté un trafic inhabituel provenant de votre réseau.",
          "Hemos detectado tráfico inusual desde tu red.",
          "Detectamos tráfego incomum na sua rede.",
          "Abbiamo rilevato traffico insolito dalla tua rete.",
          "Wykryliśmy nietypowy ruch z Twojej sieci.",
          "Ağınızdan olağan dışı trafik tespit ettik.",
          "我们检测到您的网络存在异常流量。",
          "お使いのネットワークから通常と異なるトラフィックが検出されました。",
          "네트워크에서 비정상적인 트래픽이 감지되었습니다."
        ].map((words) => fixturePage(`<main><p>${words}</p><p><a href="/">Home</a></p></main>`))
      ) {
        const signals = yield* signalsOf(notice)
        assert.isBelow(signals.words, 100, notice)
        for (const status of [200, 429]) {
          assert.strictEqual(loaded(status, signals), "blocked", `${status} ${notice}`)
        }
      }
      // Articles about such notices, past thin, and leading nowhere.
      for (
        const article of [
          fixturePage(
            "<article><h1>Why a site says it detected unusual traffic</h1>" +
              story(
                "A notice that says a site detected unusual traffic or unusual behavior from your network often " +
                  "follows many requests from one address. Waiting a few minutes usually lets you back in."
              ) +
              "<p><a href=\"/news\">All news</a></p></article>",
            "<title>Why a site says it detected unusual traffic</title>"
          ),
          fixturePage(
            "<article><h1>Что значит «необычный трафик из вашей сети»</h1>" +
              story(
                "Сообщение о том, что сайт обнаружил необычный трафик из вашей сети, обычно появляется после запросов " +
                  "с одного адреса. Чаще всего достаточно подождать несколько минут и открыть страницу снова."
              ) +
              "<p><a href=\"/news\">Все новости</a></p></article>",
            "<title>Что значит «необычный трафик»</title>"
          )
        ]
      ) {
        const signals = yield* signalsOf(article)
        assert.isAtLeast(signals.words, 100, article)
        assert.isBelow(signals.links, 10, article)
        assert.isTrue(signals.namesARefusal, article)
        assert.strictEqual(loaded(200, signals), "ok", article)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a page titled a CAPTCHA whose first heading says it checks its visitor as a CAPTCHA when it is short and leads nowhere, and an article about CAPTCHAs as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      // A CAPTCHA served with 200: a notice, a heading that asks the visitor to show they are human, the pictures to
      // pick from and their instructions, past thin, and a link or two.
      const links = `<nav>${
        Array.from({ length: 3 }, (_, index) => `<a href="/section/${index}">Section ${index}</a>`).join("")
      }</nav>`
      const menu = `<nav>${
        Array.from({ length: 12 }, (_, index) => `<a href="/section/${index}">Section ${index}</a>`).join("")
      }</nav>`
      const paragraph =
        "<p>Pick every picture that shows a boat, then press the button to go on. If a picture is hard to see, ask " +
        "for a new set. The pictures change each time, and the check takes only a moment.</p>"
      const instructions = paragraph.repeat(4)
      for (
        const heading of [
          "Let's confirm you are human",
          "Подтвердите, что вы не робот",
          "Bitte bestätigen Sie, dass Sie kein Roboter sind"
        ]
      ) {
        const captchaPage = (around: string, body: string) =>
          fixturePage(
            `${around}<p>We saw a lot of traffic from your network.</p><h1>${heading}</h1>${body}` +
              "<button>Verify</button>",
            "<title>Example Shop Captcha</title>"
          )
        const signals = yield* signalsOf(captchaPage(links, instructions))
        assert.isAtLeast(signals.words, 100, heading)
        assert.isBelow(signals.words, 300, heading)
        assert.isBelow(signals.links, 10, heading)
        assert.isFalse(signals.captcha, heading)
        for (const status of [200, 403]) {
          assert.strictEqual(loaded(status, signals), "captcha", `${status} ${heading}`)
        }
        // The same page among the site's menu, or past 300 words, reads as the site's own: a page headed so that
        // leads on into the site, or explains at length, is no CAPTCHA served in place of one.
        const amongMenus = yield* signalsOf(captchaPage(menu, instructions))
        assert.isTrue(amongMenus.headedAsACaptcha, heading)
        assert.strictEqual(loaded(200, amongMenus), "ok", heading)
        const atLength = yield* signalsOf(captchaPage(links, paragraph.repeat(9)))
        assert.isAtLeast(atLength.words, 300, heading)
        assert.strictEqual(loaded(200, atLength), "ok", heading)
      }
      // A newsletter's sign-up page with a link or two, past thin, whose form asks for an address under its own
      // verification step, by its type or by what it asks a browser to fill in: the site's own page.
      for (const field of [`<input type="email" name="email">`, `<input name="address" autocomplete="email">`]) {
        const newsletter = yield* signalsOf(fixturePage(
          `${links}<form><h2>Confirm you are human</h2>${field}<button>Subscribe</button></form>${instructions}`,
          "<title>Subscribe | ImageCaptcha</title>"
        ))
        assert.isAtLeast(newsletter.words, 100, field)
        assert.isBelow(newsletter.links, 10, field)
        assert.isFalse(newsletter.headedAsACaptcha, field)
        assert.strictEqual(loaded(200, newsletter), "ok", field)
      }
      // Articles and help pages about CAPTCHAs, titled with the word, past thin and leading nowhere, which head
      // themselves with their subject or a question, whatever a later heading says.
      for (
        const article of [
          fixturePage(
            "<article><h1>CAPTCHA</h1><h2>Proving you are human</h2>" +
              story(
                "A CAPTCHA is a test that tells people and programs apart. Sites show one when they are unsure of a " +
                  "visitor, asking them to type distorted letters or to pick pictures that show a given object."
              ) +
              "<p><a href=\"/wiki\">Main page</a></p></article>",
            "<title>CAPTCHA - Example Encyclopedia</title>"
          ),
          fixturePage(
            "<article><h1>Why am I asked to show I'm not a robot?</h1>" +
              story(
                "Sites ask for this when many requests come from one address. Ticking the box or picking the " +
                  "pictures it asks for is usually enough, and the page opens again as before."
              ) +
              "<p><a href=\"/help\">All help</a></p></article>",
            "<title>Captcha Help | Example</title>"
          )
        ]
      ) {
        const signals = yield* signalsOf(article)
        assert.isAtLeast(signals.words, 100, article)
        assert.isBelow(signals.links, 10, article)
        assert.isTrue(signals.namesACheck, article)
        assert.strictEqual(loaded(200, signals), "ok", article)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a refusal served with 200 that states its status beside a long notice, and no page about HTTP statuses, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const pages: ReadonlyArray<readonly [string, Verdict]> = [
        [refusalStatusPage, "blocked"],
        [statusReferencePage, "ok"],
        [forbiddenArticlePage, "ok"]
      ]
      // Each past thin, and leading nowhere in its site.
      for (const [html, verdict] of pages) {
        const signals = yield* signalsOf(html)
        assert.isAtLeast(signals.words, 100)
        assert.isBelow(signals.links, 10)
        assert.strictEqual(loaded(200, signals), verdict)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a page that says only that it failed as an error, and a status page that says no errors occurred as the site's own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      assert.strictEqual(loaded(200, yield* signalsOf(failedPage)), "error")
      assert.strictEqual(loaded(200, yield* signalsOf(noErrorsPage)), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a refusal drawn among the site's menus, titled so, as a block, and the site's own page among them as its own, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const refusal = yield* signalsOf(titledRefusalPage)
      // Past thin, and leading everywhere in the site.
      assert.isAtLeast(refusal.words, 100)
      assert.isAtLeast(refusal.links, 10)
      assert.strictEqual(loaded(403, refusal), "blocked")
      // With a CAPTCHA in its newsletter's sign-up form, which its HTML names: a refusal still.
      const withNewsletter = yield* signalsOf(titledRefusalWithNewsletterPage)
      assert.isTrue(withNewsletter.captcha)
      assert.strictEqual(loaded(403, withNewsletter), "blocked")
      // A members' page, and a report held back with 202 whose title names automated traffic, among the same menus.
      assert.strictEqual(loaded(403, yield* signalsOf(membersPage)), "ok")
      const report = yield* signalsOf(trafficReportPage)
      assert.isTrue(report.namesARefusal)
      assert.strictEqual(loaded(202, report), "ok")
      // Nor a report whose subject is forbidden requests, or 403 Forbidden responses.
      assert.strictEqual(loaded(202, yield* signalsOf(forbiddenReportPage)), "ok")
      assert.strictEqual(loaded(202, yield* signalsOf(forbiddenResponsesReportPage)), "ok")
      // Nor such words inside a report's longer name, or before a colon that leads on to its subject.
      for (const title of ["Access Denied Events Report - The Shop", "403 Forbidden: Responses Report - The Shop"]) {
        assert.strictEqual(loaded(202, yield* signalsOf(reportTitled(title))), "ok", title)
      }
      // The status after a pipe with no space around it: a refusal, as with spaces.
      const piped = yield* signalsOf(refusalTitled("The Shop|403 Forbidden"))
      assert.isAtLeast(piped.words, 100)
      assert.isAtLeast(piped.links, 10)
      assert.strictEqual(loaded(403, piped), "blocked")
      // The refusal titled "Access is restricted", past thin and leading everywhere: a block, as "Access Denied" is.
      const restricted = yield* signalsOf(restrictedRefusalPage)
      assert.isAtLeast(restricted.words, 100)
      assert.isAtLeast(restricted.links, 10)
      assert.strictEqual(loaded(403, restricted), "blocked")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a page whose body is only a frame as empty, whatever its fallback says, from the HTML a server sends", () =>
    Effect.gen(function*() {
      assert.strictEqual(loaded(200, yield* signalsOf(frameOnlyPage)), "empty")
      // A fallback that says something went wrong says nothing of the page either.
      assert.strictEqual(loaded(200, yield* signalsOf(frameOnlyErrorPage)), "empty")
      // A player, whose fallback is left out as a frame's is, is the page's content.
      assert.strictEqual(loaded(200, yield* signalsOf(videoPage)), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a blank page whose only words are a title the parse put in the body as empty, from the HTML a browser serializes", () =>
    Effect.gen(function*() {
      assert.strictEqual(loaded(200, yield* signalsOf(headFrameShellPage)), "empty")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads an XML page whose only words are the titles its elements hold as the site's own page, read as HTML", () =>
    Effect.gen(function*() {
      // Its XHTML image makes the page one a browser renders as a document; the photo's title is the photo's own.
      const gallery = `<?xml version="1.0" encoding="utf-8"?><gallery><photo><title>Harbour at dusk</title>` +
        `<img xmlns="http://www.w3.org/1999/xhtml" src="harbour.jpg"/></photo></gallery>`
      assert.strictEqual(loaded(200, yield* signalsOf(gallery)), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a drawing whose only words are labels it draws through <use> as the site's own page, from the HTML a server sends", () =>
    Effect.gen(function*() {
      assert.strictEqual(loaded(200, yield* signalsOf(floorPlanPage)), "ok")
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads a check a site sent its visitor to, which shows nothing until its script runs, as a CAPTCHA, from the HTML a server sends", () =>
    Effect.gen(function*() {
      const check = yield* signalsOf(emptyCheckPage)
      assert.strictEqual(
        pageAt("https://shop.test/risk/check?captcha_type=7", "https://shop.test/dresses", 200, check),
        "captcha"
      )
      // At the address asked for, as before.
      assert.strictEqual(pageAt("https://shop.test/dresses", "https://shop.test/dresses", 200, check), "empty")
    }).pipe(Effect.provide(Content.layer)))
})
