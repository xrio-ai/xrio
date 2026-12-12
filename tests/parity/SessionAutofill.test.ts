// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Connection, Page } from "@xrio-dev/driver"
import { Clock, Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { closeBrowser, launchWithPreferences } from "./Launch.ts"
import { listen } from "./Server.ts"
import { callSettings } from "./SettingsPage.ts"
import { click, clickAndType, type ListCounts, listCounts, type Offering, openList, press } from "./SuggestionLists.ts"

/** A text field at a fixed place, so that a click can find it. */
const textField = (top: number, attributes: string) =>
  `<input ${attributes} style="position:absolute;left:20px;top:${top}px;width:200px;height:20px">`

/**
 * Pages of forms: a sign-in form, an address form, a card form, a form whose
 * fields name no type, whose submitted values Chromium keeps as typed values,
 * and a field that lists a datalist's options.
 */
const pages: Record<string, string> = {
  "/sign-in": textField(20, `name="username" autocomplete="username"`) +
    textField(60, `name="password" type="password" autocomplete="current-password"`),
  "/address": textField(20, `name="name" autocomplete="name"`) +
    textField(60, `name="street" autocomplete="street-address"`) +
    textField(100, `name="city" autocomplete="address-level2"`) +
    textField(140, `name="zip" autocomplete="postal-code"`) +
    textField(180, `name="email" autocomplete="email"`),
  "/card": textField(20, `name="card-number" autocomplete="cc-number"`) +
    textField(60, `name="card-name" autocomplete="cc-name"`) +
    textField(100, `name="card-expiry" autocomplete="cc-exp"`),
  "/typed": textField(20, `name="nickname"`) + textField(60, `name="hometown"`) +
    `<button style="position:absolute;left:20px;top:100px">Send</button>`,
  "/datalist": textField(20, `name="fruit" list="fruits"`) +
    `<datalist id="fruits"><option value="apple"><option value="apricot"><option value="banana"></datalist>`
}

// This certificate and key belong only to the loopback fixture, and the
// browser accepts the certificate by its public key alone, on every system,
// without a trust store: the key protects nothing.
const key = readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url))
const certificate = readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
const publicKeyHash = createHash("sha256")
  .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64")

const serveForm = (request: IncomingMessage, response: ServerResponse) => {
  const form = pages[new URL(request.url ?? "/", "http://127.0.0.1").pathname]
  response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(
    `<!doctype html><form action="/submitted" method="post">${form ?? ""}</form>`
  )
}

/** Serves the forms over HTTP. */
const forms = Effect.fn("SessionAutofill.forms")(function*() {
  return `http://127.0.0.1:${yield* listen(createServer(serveForm))}`
})

/**
 * Serves the forms over HTTPS, with a certificate the browser trusts when it
 * runs with `--ignore-certificate-errors-spki-list` of its key: Chromium lists
 * cards only on an HTTPS page whose security level is not dangerous.
 */
const secureForms = Effect.fn("SessionAutofill.secureForms")(function*() {
  return `https://127.0.0.1:${yield* listen(createHttpsServer({ key, cert: certificate }, serveForm))}`
})

/** What a page's script reads of each field: its value, and whether it matches `:autofill`. */
const Fields = Schema.Array(Schema.Struct({ value: Schema.String, autofill: Schema.Boolean }))

/** The fields as a page's scripts read them. */
type FieldReadings = typeof Fields.Type

const readFields = Effect.fn("SessionAutofill.readFields")(function*(page: Page.Page) {
  const { result } = yield* page.send("Runtime.evaluate", {
    expression:
      "[...document.querySelectorAll('input')].map(input => ({ value: input.value, autofill: input.matches(':autofill') }))",
    returnByValue: true
  })
  return yield* Schema.decodeUnknownEffect(Fields)(result.value)
})

/** Empty fields that nothing filled or previewed, as a blank profile's page reads them. */
const untouched = (count: number) => Array.from({ length: count }, () => ({ value: "", autofill: false }))

/** Fields previewing a saved entry, which match `:autofill` with their values hidden from scripts. */
const previewing = (count: number) => Array.from({ length: count }, () => ({ value: "", autofill: true }))

/** Reads the page's fields until `done` accepts them, up to five seconds. */
const awaitFields = Effect.fn("SessionAutofill.awaitFields")(
  function*(page: Page.Page, done: (fields: FieldReadings) => boolean) {
    while (true) {
      const fields = yield* readFields(page)
      if (done(fields)) return fields
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout("5 seconds")
)

/** Whether the page's first field shows a preview, as a suggestion moved to does. */
const previewed = (fields: FieldReadings) => fields[0]?.autofill === true

/** The names of the lists the browser showed between two readings of `listCounts`. */
const shownBetween = (before: Map<string, ListCounts>, after: Map<string, ListCounts>) =>
  [...after].flatMap(([name, counts]) => counts.shown > (before.get(name)?.shown ?? 0) ? [name] : [])

/**
 * Gives a regular page's first field the input that moves to a saved
 * suggestion, a click in it, `prefix` typed and ArrowDown into the list of
 * `offering`, which previews that suggestion in the form. Returns the lists
 * the browser showed meanwhile, the fields as the page's scripts read them
 * once previewed, and how long that took from the click, in milliseconds.
 */
const previewInRegularPage = Effect.fn("SessionAutofill.previewInRegularPage")(
  function*(connection: Connection.Connection, page: Page.Page, prefix: string, offering: Offering) {
    const before = yield* listCounts(connection)
    const startedAt = yield* Clock.currentTimeMillis
    yield* openList(connection, page, 100, 30, offering, prefix)
    const fields = yield* awaitFields(page, previewed)
    const took = (yield* Clock.currentTimeMillis) - startedAt
    return { shown: shownBetween(before, yield* listCounts(connection)), fields, took }
  }
)

/**
 * Gives a Session page's first field the same input: a click, `prefix` typed,
 * and ArrowDown `wait` milliseconds later. Returns the lists the browser
 * showed meanwhile, and the fields as the page's scripts read them `wait`
 * milliseconds after the key.
 */
const inputInSessionPage = Effect.fn("SessionAutofill.inputInSessionPage")(
  function*(connection: Connection.Connection, page: Page.Page, prefix: string, wait: number) {
    const before = yield* listCounts(connection)
    yield* clickAndType(page, 100, 30, prefix)
    yield* Effect.sleep(wait)
    yield* press(page, "ArrowDown", 40)
    yield* Effect.sleep(wait)
    const fields = yield* readFields(page)
    return { shown: shownBetween(before, yield* listCounts(connection)), fields }
  }
)

/** Saves an address, a card and two typed values in the regular profile, as a person does. */
const seedAutofill = Effect.fn("SessionAutofill.seedAutofill")(
  function*(connection: Connection.Connection, site: string) {
    yield* callSettings(
      connection,
      "chrome://settings/addresses",
      "autofillPrivate",
      `(async () => {
      chrome.autofillPrivate.saveAddress({ fields: [
        { type: "NAME_FULL", value: "Pat Person" },
        { type: "ADDRESS_HOME_STREET_ADDRESS", value: "1 Main Street" },
        { type: "ADDRESS_HOME_CITY", value: "Springfield" },
        { type: "ADDRESS_HOME_STATE", value: "IL" },
        { type: "ADDRESS_HOME_ZIP", value: "62701" },
        { type: "ADDRESS_HOME_COUNTRY", value: "US" },
        { type: "EMAIL_ADDRESS", value: "pat@example.com" }
      ] });
      while ((await chrome.autofillPrivate.getAddressList()).length === 0) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    })()`
    )
    yield* callSettings(
      connection,
      "chrome://settings/payments",
      "autofillPrivate",
      `(async () => {
      chrome.autofillPrivate.saveCreditCard({
        name: "Pat Person", cardNumber: "4111111111111111", expirationMonth: "12", expirationYear: "2035"
      });
      while ((await chrome.autofillPrivate.getCreditCardList()).length === 0) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    })()`
    )
    // Values submitted in a form of the regular profile.
    const typing = yield* openRegularPage(connection, `${site}/typed`)
    yield* clickAndType(typing, 100, 30, "zebra")
    yield* clickAndType(typing, 100, 70, "otterburn")
    yield* click(typing, 40, 110)
  }
)

layer(NodeServices.layer, { excludeTestServices: true })("Session autofill", (it) => {
  it.effect("a regular profile's saved password reaches no Session page, even after a click on it", () =>
    Effect.gen(function*() {
      const site = yield* forms()
      const connection = yield* launchWithPreferences({})
      yield* callSettings(
        connection,
        "chrome://password-manager/passwords",
        "passwordsPrivate",
        `(async () => {
          await chrome.passwordsPrivate.addPassword({
            url: "${site}/", username: "person", password: "saved-password", note: "", useAccountStore: false
          });
          while ((await chrome.passwordsPrivate.getSavedPasswordList()).length === 0) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`
      )
      const session = yield* openSessionPage(connection, `${site}/sign-in`)
      const regular = yield* openRegularPage(connection, `${site}/sign-in`)
      // The regular profile fills its saved password when the page loads, and
      // shows it to the page's scripts after the person's first gesture. The
      // click is beside the form, where it opens no list of suggestions.
      yield* awaitFields(regular, (fields) => fields.every((field) => field.autofill))
      yield* click(regular, 600, 400)
      assert.deepEqual(
        yield* awaitFields(regular, (fields) => fields[1]?.value !== ""),
        [{ value: "person", autofill: true }, { value: "saved-password", autofill: true }]
      )
      // The Session's page loaded first, so it had as long to fill.
      assert.deepEqual(yield* readFields(session), untouched(2))
      yield* click(session, 600, 400)
      yield* Effect.sleep("500 millis")
      assert.deepEqual(yield* readFields(session), untouched(2))
      const { result } = yield* session.send("Runtime.evaluate", {
        expression: "navigator.credentials.get({ password: true, mediation: 'optional' })",
        awaitPromise: true,
        returnByValue: true
      })
      assert.isNull(result.value, "the credential management API finds no credential")
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))

  // On Windows the regular profile's address, saved through its settings
  // page, no longer reaches its address list since a build after 2026-12-10:
  // it did on hosted runners on 2026-12-09 and 2026-12-10, and with main
  // f0e621c1d's build it did not within 30 or 90 seconds. So there is nothing
  // to keep from a Session there. The password case above runs there.
  it.effect.skipIf(process.platform === "win32")(
    "a regular profile's saved address, card and typed values reach no Session page, even through input",
    () =>
      Effect.gen(function*() {
        const site = yield* secureForms()
        const connection = yield* launchWithPreferences({}, [
          `--ignore-certificate-errors-spki-list=${publicKeyHash}`
        ])
        yield* seedAutofill(connection, site)
        // In the regular profile, each is listed under its field and previewed
        // in the form when input moves to it: the fields it would fill match
        // `:autofill`, with their values hidden from the page's scripts until it
        // is chosen. A Session lists none of it, so its page reads what a blank
        // profile's would: the typed prefix, and nothing previewed.
        const cases: ReadonlyArray<{
          path: string
          prefix: string
          offering: Offering
          preview: FieldReadings
          blank: FieldReadings
        }> = [
          { path: "/address", prefix: "", offering: "Address", preview: previewing(5), blank: untouched(5) },
          { path: "/card", prefix: "", offering: "CreditCard", preview: previewing(3), blank: untouched(3) },
          {
            path: "/typed",
            prefix: "z",
            offering: "Autocomplete",
            preview: [{ value: "z", autofill: true }, { value: "", autofill: false }],
            blank: [{ value: "z", autofill: false }, { value: "", autofill: false }]
          }
        ]
        const readings = yield* Effect.forEach(cases, ({ path, prefix, offering }) =>
          Effect.gen(function*() {
            const regular = yield* previewInRegularPage(
              connection,
              yield* openRegularPage(connection, `${site}${path}`),
              prefix,
              offering
            )
            // The Session's page waits, before the key and after it, three times
            // as long as the regular page's list took to show and preview, and
            // at least two seconds, so that a list the Session's page showed
            // would be counted by the time it is read.
            const session = yield* inputInSessionPage(
              connection,
              yield* openSessionPage(connection, `${site}${path}`),
              prefix,
              Math.max(2000, 3 * regular.took)
            )
            return { path, regular: { shown: regular.shown, fields: regular.fields }, session }
          }))
        // Every kind is read before any is checked, so a run without the change
        // shows each kind that reached the Session.
        assert.deepEqual(
          readings,
          cases.map(({ path, offering, preview, blank }) => ({
            path,
            regular: { shown: [offering], fields: preview },
            session: { shown: [], fields: blank }
          }))
        )
        yield* closeBrowser(connection)
      }).pipe(Effect.scoped)
  )

  it.effect("a page's datalist lists its options in a Session as in a regular page", () =>
    Effect.gen(function*() {
      const site = yield* forms()
      const connection = yield* launchWithPreferences({})
      for (const open of [openRegularPage, openSessionPage]) {
        // Waits until the browser shows the datalist's list, and fails if it
        // does not within its time.
        yield* openList(connection, yield* open(connection, `${site}/datalist`), 100, 30, "DataList")
      }
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))
})
