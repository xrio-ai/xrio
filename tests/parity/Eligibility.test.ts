// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-ai/driver"
import { Effect, FileSystem } from "effect"
import { readFileSync } from "node:fs"
import { createServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { awaitParsedAccountList, parsedAccountLists } from "./AccountLists.ts"
import { browserEventBound, browserExitBound, eligibilitySettings, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { onLinux, skipAllUnless, withoutTrustStore } from "./Skips.ts"
import { trustDirectory } from "./Trust.ts"

// Explicit validity and sign-in fields let the native diagnostic distinguish
// these self-authored cookie accounts from an empty successful reply.
const accounts = {
  a: "CiEaDmFAZXhhbXBsZS50ZXN0SAFSCWZpeHR1cmUtYXAAeAE=",
  b: "CiEaDmJAZXhhbXBsZS50ZXN0SAFSCWZpeHR1cmUtYnAAeAE=",
  empty: ""
}
// Field 1 is eligibility. Field 8 adds the required query pair udm=50.
// The local rule exercises real navigation demand, with cobrowse left false.
const eligibleRule = Buffer.from("0801420b0a090a0375646d12023530", "hex")
const ineligibleRule = Buffer.from("0800420b0a090a0375646d12023530", "hex")
const fixture = Effect.fn("Eligibility.fixture")(function*(navigationRules: boolean = false) {
  const requests: Array<{ url: string; cookie: string; authorizationPresent: boolean }> = []
  let account: keyof typeof accounts = "empty"
  // Navigation controls need an eligible cached rule before following a link.
  let eligible = navigationRules
  let holdNext = false
  let releaseResponse: (() => void) | undefined
  const server = createServer({
    key: readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
  }, (request, response) => {
    const url = request.url ?? ""
    requests.push({
      url,
      cookie: request.headers.cookie ?? "",
      authorizationPresent: request.headers.authorization !== undefined
    })
    if (url.startsWith("/ListAccounts")) {
      response.writeHead(200, { "content-type": "text/plain" }).end(accounts[account])
    } else if (url.startsWith("/async/folae")) {
      const body = navigationRules
        ? (eligible ? eligibleRule : ineligibleRule)
        : Buffer.from([8, eligible ? 1 : 0])
      response.writeHead(200, { "content-type": "application/x-protobuf" })
      if (holdNext) {
        holdNext = false
        releaseResponse = () => response.end(body)
      } else {
        response.end(body)
      }
    } else if (url === "/set-a" || url === "/set-a-repeat" || url === "/set-b" || url === "/set-empty") {
      account = url === "/set-a" || url === "/set-a-repeat" ? "a" : url === "/set-b" ? "b" : "empty"
      response.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `SAPISID=fixture-${url.slice(5)}; Secure; HttpOnly; SameSite=None; Path=/`
      }).end(`<!doctype html><title>Fixture ${account}</title>`)
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end(
        `<!doctype html><title>Local page</title>
        <a id="matched" href="/search?udm=50">Matching link</a>
        <a id="unmatched" href="/search?udm=51">Unmatched link</a>`
      )
    }
  })
  const port = yield* listen(server)
  return {
    url: `https://127.0.0.1:${port}`,
    requests,
    eligibility: () => requests.filter((request) => request.url.startsWith("/async/folae")).length,
    makeEligible: () => {
      eligible = true
    },
    makeIneligible: () => {
      eligible = false
    },
    holdNextEligibility: () => {
      holdNext = true
    },
    releaseEligibility: () => {
      assert.isFalse(holdNext, "the fixture consumed the armed response hold")
      assert.isDefined(releaseResponse, "the real eligibility request reached the fixture")
      releaseResponse?.()
      releaseResponse = undefined
    }
  }
})

const histogramSample = Effect.fn("Eligibility.histogramSample")(
  function*(connection: Connection.Connection, name: string) {
    const { histograms } = yield* connection.send("Browser.getHistograms", { query: name, delta: false })
    const histogram = histograms.find((value) => value.name === name)
    return { count: histogram?.count ?? 0, sum: histogram?.sum ?? 0 }
  }
)
const eligibilityHistograms = {
  mismatch: "Omnibox.AimEligibility.EligibilityResponseAccountMismatch.User",
  oauth: "Omnibox.AimEligibility.EligibilityRequestOAuthFallback.User",
  primaryAccount: "Omnibox.AimEligibility.EligibilityRequestPrimaryAccountExists.User"
}
const awaitEligibilityRequest = Effect.fn("Eligibility.awaitEligibilityRequest")(
  function*(site: { readonly eligibility: () => number }) {
    while (site.eligibility() === 0) yield* Effect.sleep("20 millis")
  },
  Effect.timeout(browserEventBound)
)

const click = Effect.fn("Eligibility.click")(function*(page: Page.Page, nodeId: number) {
  yield* page.send("DOM.scrollIntoViewIfNeeded", { nodeId })
  const { model } = yield* page.send("DOM.getBoxModel", { nodeId })
  const x = ((model.border[0] ?? 0) + (model.border[4] ?? 0)) / 2
  const y = ((model.border[1] ?? 0) + (model.border[5] ?? 0)) / 2
  yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
})

const diagnostic = Effect.fn("Eligibility.diagnostic")(
  function*(page: Page.Page, url: string, expected: string) {
    const navigation = yield* page.send("Page.navigate", { url })
    assert.isUndefined(navigation.errorText)
    if (navigation.loaderId !== undefined) {
      while ((yield* page.send("Page.getFrameTree", {})).frameTree.frame.loaderId !== navigation.loaderId) {
        yield* Effect.sleep("20 millis")
      }
    }
    // chrome://signin-internals hashes each email and Gaia ID unless its
    // "Show real identifiers" box is ticked, as it is here once the page's
    // script has drawn the cookie jar. A node the page replaced before the
    // click is looked up again; no mouse event has been sent for it then.
    if (url === "chrome://signin-internals") {
      while (true) {
        const snapshot = yield* page.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })
        if (snapshot.strings.includes("Accounts in Cookie Jar")) break
        yield* Effect.sleep("50 millis")
      }
      while (true) {
        const { root } = yield* page.send("DOM.getDocument", {})
        const { nodeId } = yield* page.send("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: "#show-real-identifiers-checkbox"
        })
        assert.isAbove(nodeId, 0, "the page offers its real identifiers")
        const clicked = yield* click(page, nodeId).pipe(
          Effect.as(true),
          Effect.catchTag(
            "CdpProtocolError",
            (error) => error.method.startsWith("DOM.") ? Effect.succeed(false) : Effect.fail(error)
          )
        )
        if (clicked) break
      }
    }
    while (true) {
      const snapshot = yield* page.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })
      if (snapshot.strings.some((value) => value.includes(expected))) return
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout(browserEventBound)
)

const inputValues = Effect.fn("Eligibility.inputValues")(function*(page: Page.Page) {
  const snapshot = yield* page.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })
  return snapshot.documents.flatMap((document) =>
    (document.nodes.inputValue?.value ?? []).map((index) => snapshot.strings[index])
  )
})

const followLink = Effect.fn("Eligibility.followLink")(
  function*(page: Page.Page, selector: string, url: string) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    assert.isAbove(nodeId, 0, `the real ${selector} link is present`)
    yield* click(page, nodeId)
    while ((yield* page.send("Page.getFrameTree", {})).frameTree.frame.url !== url) {
      yield* Effect.sleep("20 millis")
    }
  },
  Effect.timeout(browserEventBound)
)

const openEligibilityDiagnostic = Effect.fn("Eligibility.openEligibilityDiagnostic")(
  function*(page: Page.Page) {
    const url = "chrome://omnibox/aim-eligibility"
    const { frameTree } = yield* page.send("Page.getFrameTree", {})
    if (frameTree.frame.url !== url) yield* page.send("Page.navigate", { url })
    yield* page.send("DOM.enable", {})
    while (true) {
      const { nodes } = yield* page.send("DOM.getFlattenedDocument", { depth: -1, pierce: true })
      for (const node of nodes) {
        if (node.localName !== "cr-button") continue
        const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId: node.nodeId })
        if (/>\s*Request\s*</u.test(outerHTML)) return node.nodeId
      }
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout(browserEventBound)
)
const awaitResponse = Effect.fn("Eligibility.awaitResponse")(
  function*(page: Page.Page, expected: string) {
    while (!(yield* inputValues(page)).includes(expected)) yield* Effect.sleep("50 millis")
  },
  Effect.timeout(browserEventBound)
)
const requestEligibility = Effect.fn("Eligibility.requestEligibility")(function*(
  page: Page.Page,
  expected: string = "CAE="
) {
  yield* click(page, yield* openEligibilityDiagnostic(page))
  yield* awaitResponse(page, expected)
})

// Suppress cookie refresh without disabling native identity bookkeeping.
// refresh-off and identity-off both store a reply arriving after the cookie
// account changes. Only refresh-off retains account IDs for the comparison;
// identity-off compares empty IDs and records a false mismatch sample.
//
// Quiet blank launches have no browser primary account;
// configured primary-account and token callbacks can still make requests.
//
// Native comparison settings replace only eligibility entries in the driver's
// request settings, retaining the others.
const identityParameters = "AimEligibilityServiceIdentityImprovements:"
  + "refresh_on_cookie_changes/false"
const featureSettings = {
  default: { disabled: [], enabled: [] },
  "identity-off": {
    disabled: ["AimServerRequestOnStartupEnabled", "AimEligibilityServiceIdentityImprovements"],
    enabled: []
  },
  "refresh-off": { disabled: ["AimServerRequestOnStartupEnabled"], enabled: [identityParameters] },
  "refresh-off-oauth": {
    disabled: ["AimServerRequestOnStartupEnabled"],
    enabled: [`${identityParameters}/oauth_enabled/true`]
  }
} as const
type EligibilitySetting = keyof typeof featureSettings

// Local account replies must be parsed before quiet windows start. Otherwise
// an offline identity service could hide an eligibility request that is due.
const start = Effect.fn("Eligibility.start")(function*(
  site: { readonly url: string },
  setting: EligibilitySetting,
  options: {
    readonly disabledFeature?: string
    readonly language?: string
    readonly disableBrowserSignin?: boolean
  } = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const userData = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-eligibility-" })
  // This existing setting exposes the native diagnostic, without seeding
  // eligibility, account state or a manual override.
  yield* fileSystem.writeFileString(`${userData}/Local State`, JSON.stringify({ internal_only_uis_enabled: true }))
  const environment = { XDG_DATA_HOME: yield* trustDirectory(), LANGUAGE: options.language ?? "en_US" }
  const selected = featureSettings[setting]
  const features = [
    ...selected.disabled,
    ...(options.disabledFeature === undefined ? [] : [options.disabledFeature])
  ]
  const switches = [
    `--google-base-url=${site.url}/`,
    `--gaia-url=${site.url}/`,
    `--google-url=${site.url}/`,
    "--ignore-google-port-numbers",
    ...(options.disableBrowserSignin ? ["--allow-browser-signin=false"] : [])
  ]
  const requestSettings = eligibilitySettings(features, selected.enabled)
  const connection = yield* launch(switches, userData, environment, requestSettings)
  yield* awaitParsedAccountList(connection, 0)
  return { connection, switches, userData, environment, requestSettings }
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Eligibility", (it) => {
  skipAllUnless(onLinux, withoutTrustStore)
  for (const setting of ["default", "refresh-off"] as const) {
    const candidate = setting !== "default"
    for (const regular of [true, false]) {
      it.effect(
        `native startup${regular ? " and explicit demand" : " in a Session"}, ${setting}`,
        () =>
          Effect.gen(function*() {
            const site = yield* fixture()
            const { connection } = yield* start(site, setting)
            // Earlier thirty-second measurements saw automatic queries within
            // a second. The parsed-account barrier and five-second windows keep
            // a settling margin without repeating the full request inventory.
            yield* Effect.sleep("5 seconds")
            const idleRequests = site.eligibility()
            if (candidate) assert.strictEqual(idleRequests, 0)
            else assert.isAbove(idleRequests, 0)
            let page: Page.Page
            if (regular) {
              const opened = yield* openRegularPage(connection, `${site.url}/ordinary`)
              assert.strictEqual(opened.navigation.response?.status, 200)
              assert.isFalse(opened.navigation.errorPage)
              page = opened
            } else {
              page = yield* Page.open(yield* BrowserContext.make(connection))
              const navigation = yield* Page.navigate(page, `${site.url}/ordinary`, {
                until: "load",
                maxWait: browserEventBound
              })
              assert.strictEqual(navigation.response?.status, 200)
              assert.isFalse(navigation.errorPage)
            }
            yield* Effect.sleep("5 seconds")
            const before = site.eligibility()
            if (candidate) assert.strictEqual(before, 0)
            else if (!regular) assert.isAbove(before, idleRequests, "the Session's own service reaches the fixture")
            else assert.strictEqual(before, idleRequests, "the regular-page phase adds no eligibility request")
            if (regular) {
              if (!candidate) {
                yield* openEligibilityDiagnostic(page)
                yield* awaitResponse(page, "CAA=")
              }
              site.makeEligible()
              yield* requestEligibility(page)
              assert.isAbove(site.eligibility(), before, "native diagnostic demand returns the changed true response")
            }
            yield* connection.send("Browser.close").pipe(Effect.ignore)
            assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
            if (candidate) assert.strictEqual(site.eligibility(), regular ? 1 : 0)
          }),
        { timeout: 180_000 }
      )
    }
  }
  for (const variant of ["default", "refresh-off"] as const) {
    it.effect(`actual cookie-account transitions with ${variant}`, () =>
      Effect.gen(function*() {
        const site = yield* fixture()
        // Keep cookie-only fixture accounts stable in both browsers;
        // they have no browser refresh tokens for account reconciliation.
        const { connection } = yield* start(site, variant, { disableBrowserSignin: true })
        assert.deepEqual(yield* histogramSample(connection, "Signin.SigninAllowed"), { count: 1, sum: 0 })
        const page = yield* openRegularPage(connection, `${site.url}/ordinary`)
        assert.strictEqual(page.navigation.response?.status, 200)
        // These focused controls wait for a parsed account reply or a parsed
        // demand result, then allow short settling intervals. The broad
        // startup/local-page windows are measured separately above.
        yield* Effect.sleep("2 seconds")
        const beforeDemand = site.eligibility()
        if (variant !== "default") assert.strictEqual(beforeDemand, 0)
        else {
          yield* openEligibilityDiagnostic(page)
          yield* awaitResponse(page, "CAA=")
        }
        site.makeEligible()
        yield* requestEligibility(page)
        assert.isAbove(site.eligibility(), beforeDemand)
        for (const account of ["a", "a-repeat", "b", "empty"]) {
          const before = site.eligibility()
          const beforeParsed = yield* parsedAccountLists(connection)
          const navigation = yield* Page.navigate(page, `${site.url}/set-${account}`, {
            until: "load",
            maxWait: browserEventBound
          })
          assert.strictEqual(navigation.response?.status, 200)
          assert.isFalse(navigation.errorPage)
          yield* awaitParsedAccountList(connection, beforeParsed)
          yield* Effect.sleep("3 seconds")
          const after = site.eligibility()
          if (variant === "default" && account !== "a-repeat") {
            assert.isAbove(after, before, "changed real cookie account refreshes eligibility")
          } else {
            assert.strictEqual(
              after,
              before,
              "no eligibility refresh for the selected features or the unchanged account"
            )
          }
          const cookieLookup = site.requests.findLast((request) => request.url.startsWith("/ListAccounts"))
          assert.include(cookieLookup?.cookie ?? "", `SAPISID=fixture-${account}`)
          if (account !== "a-repeat") {
            yield* diagnostic(
              page,
              "chrome://signin-internals",
              account === "empty" ? "No Accounts Present" : `fixture-${account}`
            )
          }
          yield* Effect.logDebug(
            JSON.stringify({
              variant,
              account,
              before,
              after,
              parsed: yield* parsedAccountLists(connection),
              requests: site.requests
            })
          )
        }
        const before = site.eligibility()
        site.makeIneligible()
        yield* requestEligibility(page, "CAA=")
        assert.isAbove(
          site.eligibility(),
          before,
          "explicit demand remains usable after the empty cookie-account reply"
        )
        assert.isFalse(
          site.requests.some((value) => value.url.startsWith("/Logout")),
          "cookie-only identities remain stable"
        )
        yield* connection.send("Browser.close").pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      }), { timeout: 300_000 })
  }
  for (const variant of ["matched", "navigation-off", "french"]) {
    it.effect(`cached native navigation and explicit locale with ${variant}`, () =>
      Effect.gen(function*() {
        // A parsed eligible rule is required to reach matching-navigation demand.
        const site = yield* fixture(true)
        const { connection, switches, userData, environment, requestSettings } = yield* start(
          site,
          "refresh-off",
          {
            ...(variant === "navigation-off" ? { disabledFeature: "AimUrlNavigationFetchEnabled" } : {}),
            language: variant === "french" ? "fr" : "en_US"
          }
        )
        const page = yield* openRegularPage(connection, `${site.url}/ordinary`)
        assert.strictEqual(page.navigation.response?.status, 200)
        yield* Effect.sleep("2 seconds")
        assert.strictEqual(site.eligibility(), 0)
        yield* requestEligibility(page, eligibleRule.toString("base64"))
        assert.strictEqual(site.eligibility(), 1)
        const explicit = site.requests.find((request) => request.url.startsWith("/async/folae"))
        assert.strictEqual(
          new URL(explicit?.url ?? "", site.url).searchParams.get("client_locale"),
          variant === "french" ? "fr" : "en-US"
        )
        yield* connection.send("Browser.close").pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
        const restarted = yield* launch(switches, userData, environment, requestSettings)
        yield* awaitParsedAccountList(restarted, 0)
        const cachedPage = yield* openRegularPage(restarted, `${site.url}/ordinary`)
        // This is a two-second cached-response restart control, not another
        // full startup inventory.
        yield* Effect.sleep("2 seconds")
        assert.strictEqual(site.eligibility(), 1, "the candidate stays quiet for two seconds after restart")
        yield* diagnostic(cachedPage, "chrome://omnibox/aim-eligibility", eligibleRule.toString("base64"))
        const links = yield* Page.navigate(cachedPage, `${site.url}/ordinary`, {
          until: "load",
          maxWait: browserEventBound
        })
        assert.strictEqual(links.response?.status, 200)
        yield* followLink(cachedPage, "#unmatched", `${site.url}/search?udm=51`)
        yield* Effect.sleep("2 seconds")
        assert.isTrue(site.requests.some((request) => request.url === "/search?udm=51"))
        assert.strictEqual(site.eligibility(), 1, "unmatched page link does not refresh eligibility")
        site.makeIneligible()
        yield* followLink(cachedPage, "#matched", `${site.url}/search?udm=50`)
        yield* Effect.sleep("3 seconds")
        assert.isTrue(site.requests.some((request) => request.url === "/search?udm=50"))
        assert.strictEqual(site.eligibility(), variant === "navigation-off" ? 1 : 2)
        if (variant !== "navigation-off") {
          const refreshed = site.requests.findLast((request) => request.url.startsWith("/async/folae"))
          assert.strictEqual(
            new URL(refreshed?.url ?? "", site.url).searchParams.get("client_locale"),
            variant === "french" ? "fr" : "en-US",
            "matching navigation after restart uses the launch locale"
          )
        }
        yield* diagnostic(
          cachedPage,
          "chrome://omnibox/aim-eligibility",
          (variant === "navigation-off" ? eligibleRule : ineligibleRule).toString("base64")
        )
        yield* Effect.logDebug(JSON.stringify({ variant, requests: site.requests, eligibility: site.eligibility() }))
        yield* restarted.send("Browser.close").pipe(Effect.ignore)
        assert.strictEqual(yield* restarted.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      }), { timeout: 300_000 })
  }
  // The OAuth-enabled case exercises the optional no-primary cookie branch.
  // It is a capability control. The launch candidate keeps OAuth's default.
  for (
    const control of [
      { setting: "identity-off", account: "b", mismatch: 0 },
      { setting: "refresh-off", account: "b", mismatch: 1 },
      { setting: "refresh-off", account: "a-repeat", mismatch: 0 },
      { setting: "refresh-off-oauth", account: "b", mismatch: 1 }
    ] as const
  ) {
    it.effect(
      `native response account attribution, ${control.setting}, ${control.account}`,
      () =>
        Effect.gen(function*() {
          const site = yield* fixture()
          // Cookie-only accounts have no browser refresh tokens. Disable
          // browser sign-in for this fixture so Chrome's account reconciler
          // does not log them out and leave its account list stale.
          const { connection } = yield* start(site, control.setting, { disableBrowserSignin: true })
          assert.deepEqual(yield* histogramSample(connection, "Signin.SigninAllowed"), { count: 1, sum: 0 })
          const page = yield* openRegularPage(connection, `${site.url}/ordinary`)
          const beforeAccount = yield* parsedAccountLists(connection)
          const firstAccount = yield* Page.navigate(page, `${site.url}/set-a`, {
            until: "load",
            maxWait: browserEventBound
          })
          assert.strictEqual(firstAccount.response?.status, 200)
          yield* awaitParsedAccountList(connection, beforeAccount)
          yield* diagnostic(page, "chrome://signin-internals", "fixture-a")
          yield* Effect.sleep("2 seconds")
          assert.strictEqual(site.eligibility(), 0)
          site.makeEligible()
          site.holdNextEligibility()
          const requestButton = yield* openEligibilityDiagnostic(page)
          yield* click(page, requestButton)
          yield* awaitEligibilityRequest(site)
          assert.deepEqual(yield* histogramSample(connection, eligibilityHistograms.mismatch), { count: 0, sum: 0 })
          const request = site.requests.find((value) => value.url.startsWith("/async/folae"))
          assert.include(request?.cookie ?? "", "SAPISID=fixture-a")
          assert.isFalse(request?.authorizationPresent)
          const beforeChange = yield* parsedAccountLists(connection)
          const changed = yield* Page.navigate(page, `${site.url}/set-${control.account}`, {
            until: "load",
            maxWait: browserEventBound
          })
          assert.strictEqual(changed.response?.status, 200)
          yield* awaitParsedAccountList(connection, beforeChange)
          yield* diagnostic(
            page,
            "chrome://signin-internals",
            control.account === "b" ? "fixture-b" : "fixture-a"
          )
          yield* Effect.sleep("2 seconds")
          assert.strictEqual(site.eligibility(), 1, "no automatic refresh cancels the held native request")
          // Reopen the diagnostic and await its controls before releasing the
          // held reply. No second Request input is sent here.
          yield* openEligibilityDiagnostic(page)
          site.releaseEligibility()
          yield* awaitResponse(page, "CAE=")
          assert.deepEqual(yield* histogramSample(connection, eligibilityHistograms.mismatch), {
            count: 1,
            sum: control.mismatch
          })
          // This native counter stores use_oauth, despite its fallback name.
          // Without a primary account, the optional branch must use cookies.
          const oauthBranch = control.setting === "refresh-off-oauth"
          assert.deepEqual(
            yield* histogramSample(connection, eligibilityHistograms.oauth),
            { count: oauthBranch ? 1 : 0, sum: 0 }
          )
          assert.deepEqual(
            yield* histogramSample(connection, eligibilityHistograms.primaryAccount),
            { count: 1, sum: 0 }
          )
          // A new explicit request must use the current account and replace the
          // earlier cached result, without inheriting its mismatch.
          site.makeIneligible()
          yield* requestEligibility(page, "CAA=")
          assert.strictEqual(site.eligibility(), 2)
          const currentRequest = site.requests.findLast((value) => value.url.startsWith("/async/folae"))
          assert.include(currentRequest?.cookie ?? "", `SAPISID=fixture-${control.account}`)
          assert.isFalse(currentRequest?.authorizationPresent)
          assert.deepEqual(yield* histogramSample(connection, eligibilityHistograms.mismatch), {
            count: 2,
            sum: control.mismatch
          })
          assert.deepEqual(
            yield* histogramSample(connection, eligibilityHistograms.oauth),
            { count: oauthBranch ? 2 : 0, sum: 0 }
          )
          assert.deepEqual(
            yield* histogramSample(connection, eligibilityHistograms.primaryAccount),
            { count: 2, sum: 0 }
          )
          assert.isFalse(
            site.requests.some((value) => value.url.startsWith("/Logout")),
            "cookie-only identities remain stable"
          )
          yield* Effect.logDebug(
            JSON.stringify({
              control,
              mismatch: yield* histogramSample(connection, eligibilityHistograms.mismatch),
              requests: site.requests
            })
          )
          yield* connection.send("Browser.close").pipe(Effect.ignore)
          assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
        }),
      { timeout: 180_000 }
    )
  }
})
