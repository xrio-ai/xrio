// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Fiber, Schema, Stream } from "effect"
import { readFileSync } from "node:fs"
import { createServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { awaitParsedAccountList, parsedAccountLists } from "./AccountLists.ts"
import { launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { trustDirectory } from "./Trust.ts"

// The regular profile asks the account origin which accounts its cookies are
// signed in to, and FedCM marks that origin signed out when the list is empty.
// A request without cookies can only get the empty list, so the browser
// answers that one itself; these tests check that it never asks without a
// cookie to send, that it still asks with one, and that pages see what they
// see after Chrome's request: a passive FedCM request to the account origin
// fails before any account is fetched, until the origin says it is signed in.

/** A request the fixture received, by its path, with the cookies it carried. */
interface Received {
  readonly path: string
  readonly cookie: string
}

/** What a fixture page reports in its `#report` element's `data-result`. */
const Result = Schema.Struct({
  state: Schema.Literals(["success", "rejected"]),
  token: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String)
})

/** Runs `script`, an async function, when the page loads, and reports its result or its error's name. */
const reporting = (script: string) =>
  `<!doctype html><pre id="report"></pre><script>
(async () => {
  let result
  try { result = await (${script})() } catch (error) { result = { state: 'rejected', error: error.name } }
  document.querySelector('#report').setAttribute('data-result', JSON.stringify(result))
})()
</script>`

/**
 * Serves the account origin, `https://127.0.0.1`, with its account list and a
 * FedCM identity provider, and another site, `https://localhost` on the same
 * port, as the relying party. The account list is Gaia's reply to a request
 * without a signed-in account: HTTP 200 with an empty body. With `held`, the
 * replies wait until `release` is called, as a slow account origin's would.
 */
const serve = Effect.fn("AccountList.serve")(function*(held: boolean = false) {
  const requests: Array<Received> = []
  const heldReplies: Array<() => void> = []
  let holding = held
  const server = createServer({
    key: readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
  }, (request, response) => {
    const url = new URL(request.url ?? "/", `https://${request.headers.host}`)
    requests.push({ path: url.pathname, cookie: request.headers.cookie ?? "" })
    const json = (body: object, headers: Record<string, string> = {}) =>
      response.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(body))
    const html = (body: string, headers: Record<string, string> = {}) =>
      response.writeHead(200, { "content-type": "text/html", ...headers }).end(body)
    switch (url.pathname) {
      case "/ListAccounts": {
        const reply = () => response.writeHead(200, { "content-type": "application/binary" }).end()
        return holding ? heldReplies.push(reply) : reply()
      }
      case "/.well-known/web-identity":
        return json({ provider_urls: [`${url.origin}/fedcm.json`] })
      case "/fedcm.json":
        return json({
          accounts_endpoint: "/accounts",
          client_metadata_endpoint: "/client-metadata",
          id_assertion_endpoint: "/token",
          login_url: "/login"
        })
      case "/accounts":
        return json({
          accounts: [{
            id: "fixture-account",
            name: "Fixture Account",
            email: "fixture@example.test",
            given_name: "Fixture",
            approved_clients: []
          }]
        })
      case "/client-metadata":
        return json({ privacy_policy_url: `${url.origin}/privacy`, terms_of_service_url: `${url.origin}/terms` })
      case "/token":
        return json({ token: "fixture-token" }, {
          "access-control-allow-origin": request.headers.origin ?? "",
          "access-control-allow-credentials": "true"
        })
      case "/login":
        return html(reporting(`async () => {
          await navigator.login.setStatus('logged-in')
          return { state: 'success' }
        }`))
      case "/relying-party":
        // A passive request, as a page makes one without a click, given up
        // after three seconds.
        return html(reporting(`async () => {
          const credential = await navigator.credentials.get({
            identity: {
              mode: 'passive',
              providers: [{ configURL: ${
          JSON.stringify(`${url.searchParams.get("provider")}/fedcm.json`)
        }, clientId: 'fixture-client' }]
            },
            mediation: 'required',
            signal: AbortSignal.timeout(3000)
          })
          return { state: 'success', token: credential.token }
        }`))
      case "/set-cookie":
        return html("<!doctype html>", {
          "set-cookie": `${url.searchParams.get("name")}=fixture; Secure; HttpOnly; SameSite=None; Path=${
            url.searchParams.get("path") ?? "/"
          }`
        })
      default:
        return html("<!doctype html>")
    }
  })
  const port = yield* listen(server)
  const account = `https://127.0.0.1:${port}`
  return {
    account,
    site: `https://localhost:${port}`,
    requests,
    /** The account-list requests the browser sent. */
    listAccounts: () => requests.filter((request) => request.path === "/ListAccounts"),
    /** The FedCM account fetches, which a provider known to be signed out never gets. */
    accountFetches: () => requests.filter((request) => request.path === "/accounts").length,
    /** Sends the held account-list replies, and every later one at once. */
    release: () => {
      holding = false
      for (const reply of heldReplies.splice(0)) reply()
    },
    switches: [`--gaia-url=${account}/`, `--google-url=${account}/`]
  }
})

type Fixture = Effect.Success<ReturnType<typeof serve>>
type Launched = Effect.Success<ReturnType<typeof launch>>

/** Starts the browser with the fixture as its account origin, once it has its first account list. */
const start = Effect.fn("AccountList.start")(function*(fixture: Fixture) {
  const connection = yield* launch(fixture.switches, undefined, { XDG_DATA_HOME: yield* trustDirectory() })
  yield* awaitParsedAccountList(connection, 0)
  return connection
})

/** Closes the browser, which must exit cleanly. */
const close = Effect.fn("AccountList.close")(function*(browser: Launched) {
  yield* browser.send("Browser.close").pipe(Effect.ignore)
  assert.strictEqual(yield* browser.exitCode.pipe(Effect.timeout("10 seconds")), 0)
})

const read = Effect.fn("AccountList.read")(
  function*(page: Page.Page) {
    while (true) {
      const { root } = yield* page.send("DOM.getDocument", {})
      const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
      if (nodeId !== 0) {
        const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
        const index = attributes.indexOf("data-result")
        const json = index === -1 ? undefined : attributes[index + 1]
        if (json !== undefined) return yield* Schema.decodeEffect(Schema.fromJsonString(Result))(json)
      }
      yield* Effect.sleep("20 millis")
    }
  },
  Effect.timeout("10 seconds")
)

const visit = (page: Page.Page, url: string) => Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })

/** Asks for a credential from the account origin's provider on the other site, and reads the result. */
const requestCredential = Effect.fn("AccountList.requestCredential")(function*(page: Page.Page, fixture: Fixture) {
  yield* visit(page, `${fixture.site}/relying-party?provider=${encodeURIComponent(fixture.account)}`)
  return yield* read(page)
})

/**
 * Lets FedCM answer the page at once, and picks the fixture's account in the
 * first `dialogs` account choosers it shows. Join the returned fiber to check
 * that they were shown.
 */
const chooseAccounts = Effect.fn("AccountList.chooseAccounts")(function*(page: Page.Page, dialogs: number) {
  yield* page.send("FedCm.enable", { disableRejectionDelay: true })
  const shown = yield* page.listen("FedCm.dialogShown")
  return yield* Stream.runForEach(
    Stream.take(shown, dialogs),
    (dialog) => page.send("FedCm.selectAccount", { dialogId: dialog.dialogId, accountIndex: 0 })
  ).pipe(Effect.forkScoped)
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Account list", (it) => {
  it.effect(
    "the regular profile sends no account list without a cookie, and FedCM sees the empty list",
    () =>
      Effect.gen(function*() {
        const fixture = yield* serve()
        const connection = yield* start(fixture)
        // Chrome's startup callers ask within a second of launch.
        yield* Effect.sleep("5 seconds")
        assert.lengthOf(fixture.listAccounts(), 0)

        const page = yield* openRegularPage(connection, `${fixture.site}/`)
        const dialogs = yield* chooseAccounts(page, 1)
        assert.deepStrictEqual(yield* requestCredential(page, fixture), { state: "rejected", error: "NetworkError" })
        assert.strictEqual(fixture.accountFetches(), 0, "a provider known to be signed out is not asked")
        // The provider's own word still counts, as in Chrome.
        yield* visit(page, `${fixture.account}/login`)
        assert.deepStrictEqual(yield* read(page), { state: "success" })
        assert.deepStrictEqual(yield* requestCredential(page, fixture), { state: "success", token: "fixture-token" })
        yield* Fiber.join(dialogs).pipe(Effect.timeout("5 seconds"))

        assert.lengthOf(fixture.listAccounts(), 0)
        yield* close(connection)
      }),
    { timeout: 60_000 }
  )

  it.effect("a Google cookie a page sets sends the account list, carrying it", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* start(fixture)
      const before = yield* parsedAccountLists(connection)
      // Setting the sign-in cookie makes the browser check its account list again.
      yield* openRegularPage(connection, `${fixture.account}/set-cookie?name=SAPISID`)
      yield* awaitParsedAccountList(connection, before)
      const sent = fixture.listAccounts()
      assert.lengthOf(sent, 1)
      assert.strictEqual(sent[0]?.cookie, "SAPISID=fixture")
      yield* close(connection)
    }), { timeout: 60_000 })

  it.effect("cookies the account list would not carry leave its answer to the browser", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* start(fixture)
      // Another site's cookie, and one of the account origin on a path the request does not take.
      const page = yield* openRegularPage(connection, `${fixture.site}/set-cookie?name=other-site`)
      yield* visit(page, `${fixture.account}/set-cookie?name=other-path&path=/elsewhere`)
      yield* visit(page, `${fixture.account}/set-cookie?name=deleted`)
      const before = yield* parsedAccountLists(connection)
      // Deleting a cookie of the Google origin, which the fixture also serves as the account origin,
      // makes the browser check its account list again.
      yield* page.send("Network.deleteCookies", { name: "deleted", url: `${fixture.account}/` })
      yield* awaitParsedAccountList(connection, before)
      assert.lengthOf(fixture.listAccounts(), 0)
      // The cookies are there, and pages still send them.
      yield* visit(page, `${fixture.account}/elsewhere`)
      assert.strictEqual(
        fixture.requests.findLast((request) => request.path === "/elsewhere")?.cookie,
        "other-path=fixture"
      )
      yield* close(connection)
    }), { timeout: 60_000 })

  it.effect("a cookie the account list would carry sends it", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* start(fixture)
      const page = yield* openRegularPage(connection, `${fixture.account}/set-cookie?name=carried`)
      yield* visit(page, `${fixture.account}/set-cookie?name=deleted`)
      const before = yield* parsedAccountLists(connection)
      yield* page.send("Network.deleteCookies", { name: "deleted", url: `${fixture.account}/` })
      yield* awaitParsedAccountList(connection, before)
      const sent = fixture.listAccounts()
      assert.lengthOf(sent, 1)
      assert.strictEqual(sent[0]?.cookie, "carried=fixture")
      yield* close(connection)
    }), { timeout: 60_000 })

  it.effect("a Session's sign-in never reaches the regular profile's account list", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* start(fixture)
      const before = yield* parsedAccountLists(connection)
      const session = yield* Page.open(yield* BrowserContext.make(connection))
      yield* visit(session, `${fixture.account}/set-cookie?name=SAPISID`)
      // The Session keeps the cookie: its next request carries it.
      yield* visit(session, `${fixture.account}/signed-in`)
      assert.strictEqual(
        fixture.requests.findLast((request) => request.path === "/signed-in")?.cookie,
        "SAPISID=fixture"
      )
      yield* Effect.sleep("5 seconds")
      assert.lengthOf(fixture.listAccounts(), 0)
      assert.strictEqual(
        yield* parsedAccountLists(connection),
        before,
        "the regular profile did not check its list again"
      )

      const page = yield* openRegularPage(connection, `${fixture.site}/`)
      yield* page.send("FedCm.enable", { disableRejectionDelay: true })
      assert.deepStrictEqual(yield* requestCredential(page, fixture), { state: "rejected", error: "NetworkError" })
      yield* close(connection)
    }), { timeout: 60_000 })

  // The regular profile's account list sets FedCM's status for its own
  // profile, so a Session's passive request fetches accounts whether the list
  // has completed or not, and whether the browser sends the request or
  // answers it itself.
  it.effect(
    "a page in a Session sees the same FedCM right after launch and after the account list",
    () =>
      Effect.gen(function*() {
        // Held, the request a build without the patch sends stays pending until the Session has asked.
        const fixture = yield* serve(true)
        const connection = yield* launch(fixture.switches, undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const dialogs = yield* chooseAccounts(page, 2)
        assert.deepStrictEqual(yield* requestCredential(page, fixture), { state: "success", token: "fixture-token" })
        assert.strictEqual(fixture.accountFetches(), 1)

        fixture.release()
        yield* awaitParsedAccountList(connection, 0)
        assert.deepStrictEqual(yield* requestCredential(page, fixture), { state: "success", token: "fixture-token" })
        assert.strictEqual(fixture.accountFetches(), 2)
        yield* Fiber.join(dialogs).pipe(Effect.timeout("5 seconds"))
        yield* close(connection)
      }),
    { timeout: 60_000 }
  )
})
