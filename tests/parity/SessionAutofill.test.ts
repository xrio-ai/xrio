// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { closeBrowser, launchWithPreferences } from "./Launch.ts"
import { listen } from "./Server.ts"
import { callSettings } from "./SettingsPage.ts"

/** A text field at a fixed place, so that a click can find it. */
const textField = (top: number, attributes: string) =>
  `<input ${attributes} style="position:absolute;left:20px;top:${top}px;width:200px;height:20px">`

/**
 * Serves three pages of forms: a sign-in form, an address form, and a form
 * whose fields name no type, whose submitted values Chromium keeps as typed
 * values.
 */
const forms = Effect.fn("SessionAutofill.forms")(function*() {
  const pages: Record<string, string> = {
    "/sign-in": textField(20, `name="username" autocomplete="username"`) +
      textField(60, `name="password" type="password" autocomplete="current-password"`),
    "/address": textField(20, `name="name" autocomplete="name"`) +
      textField(60, `name="street" autocomplete="street-address"`) +
      textField(100, `name="city" autocomplete="address-level2"`) +
      textField(140, `name="zip" autocomplete="postal-code"`) +
      textField(180, `name="email" autocomplete="email"`),
    "/typed": textField(20, `name="nickname"`) + textField(60, `name="hometown"`) +
      `<button style="position:absolute;left:20px;top:100px">Send</button>`
  }
  const server = createServer((request, response) => {
    const form = pages[new URL(request.url ?? "/", "http://127.0.0.1").pathname]
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(
      `<!doctype html><form action="/submitted" method="post">${form ?? ""}</form>`
    )
  })
  return `http://127.0.0.1:${yield* listen(server)}`
})

/** What a page's script reads of each field: its value, and whether it matches `:autofill`. */
const Fields = Schema.Array(Schema.Struct({ value: Schema.String, autofill: Schema.Boolean }))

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

/** Reads the page's fields until `done` accepts them, up to five seconds. */
const awaitFields = Effect.fn("SessionAutofill.awaitFields")(
  function*(page: Page.Page, done: (fields: Schema.Schema.Type<typeof Fields>) => boolean) {
    while (true) {
      const fields = yield* readFields(page)
      if (done(fields)) return fields
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout("5 seconds")
)

/** A trusted click at a page's point, which also counts as the person's gesture. */
const click = Effect.fn("SessionAutofill.click")(function*(page: Page.Page, x: number, y: number) {
  yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
})

/** A trusted press of a key that types nothing, such as an arrow. */
const press = Effect.fn("SessionAutofill.press")(function*(page: Page.Page, key: string, keyCode: number) {
  yield* page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: keyCode })
  yield* page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: keyCode })
})

/**
 * Clicks the field at `y`, types `prefix` into it, and moves to the first of
 * the suggestions the browser lists under it, which previews that suggestion
 * in the form. Returns the fields as the page's scripts read them then, and
 * closes the list again, which clears the preview: Chromium 154's headless
 * browser on Linux crashes if it closes while a list is open, freeing the
 * list's window before the list.
 */
const previewSuggestion = Effect.fn("SessionAutofill.previewSuggestion")(
  function*(page: Page.Page, y: number, prefix: string = "") {
    yield* click(page, 100, y)
    if (prefix !== "") yield* page.send("Input.insertText", { text: prefix })
    // The list opens after the click and the typing, before the key.
    yield* Effect.sleep("500 millis")
    yield* press(page, "ArrowDown", 40)
    const previewed = yield* awaitFields(page, (fields) => fields[0]?.autofill === true)
    // A click beside the form takes the focus from the field, which closes
    // the list. Escape, in a headless browser, left the preview in place.
    yield* click(page, 600, 400)
    yield* awaitFields(page, (fields) => fields[0]?.autofill === false)
    return previewed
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

  it.effect("a regular profile's saved address and typed values reach no Session page without input", () =>
    Effect.gen(function*() {
      const site = yield* forms()
      const connection = yield* launchWithPreferences({})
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
      // Values submitted in a form of the regular profile.
      const typing = yield* openRegularPage(connection, `${site}/typed`)
      yield* click(typing, 100, 30)
      yield* typing.send("Input.insertText", { text: "zebra" })
      yield* click(typing, 100, 70)
      yield* typing.send("Input.insertText", { text: "otterburn" })
      yield* click(typing, 40, 110)
      const session = {
        address: yield* openSessionPage(connection, `${site}/address`),
        typed: yield* openSessionPage(connection, `${site}/typed`)
      }
      // In the regular profile, each is listed under its field and previewed
      // in the form when input moves to it, with its values hidden from the
      // page's scripts until it is chosen.
      assert.deepEqual(
        yield* previewSuggestion(yield* openRegularPage(connection, `${site}/address`), 30),
        Array.from({ length: 5 }, () => ({ value: "", autofill: true })),
        "the address previewed"
      )
      assert.deepEqual(
        yield* previewSuggestion(yield* openRegularPage(connection, `${site}/typed`), 30, "z"),
        [{ value: "z", autofill: true }, { value: "", autofill: false }],
        "the typed value previewed"
      )
      assert.deepEqual(yield* readFields(session.address), untouched(5))
      assert.deepEqual(yield* readFields(session.typed), untouched(2))
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))
})
