// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, FileSystem, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { launch } from "./Launch.ts"

class PermissionFixtureError extends Schema.TaggedError<PermissionFixtureError>()("PermissionFixtureError", {
  message: Schema.String
}) {}

const fixture = Effect.fn("SessionPermissions.fixture")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
      <button id="request" style="position:fixed;left:20px;top:20px;width:200px;height:80px">Request notification</button>
      <pre id="report"></pre><script>
        const report = document.querySelector('#report');
        const query = () => navigator.permissions.query({name: 'notifications'});
        query().then(status => {
          const publish = () => report.setAttribute('data-state', status.state);
          status.onchange = publish;
          publish();
        });
        document.querySelector('#request').onclick = async event => {
          const trusted = event.isTrusted;
          const active = navigator.userActivation.isActive;
          const asked = performance.now();
          const permission = await Notification.requestPermission();
          const milliseconds = performance.now() - asked;
          const status = await query();
          report.setAttribute('data-request', JSON.stringify({permission, state: status.state, trusted, active, milliseconds}));
        };
      </script>`)
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number, PermissionFixtureError>((resume) => {
      const onError = (error: Error) => resume(Effect.fail(new PermissionFixtureError({ message: error.message })))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError)
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new PermissionFixtureError({ message: "No fixture port" })) :
            Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  return `http://127.0.0.1:${port}/`
})

const attribute = Effect.fn("SessionPermissions.attribute")(function*(page: Page.Page, name: string) {
  while (true) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId > 0) {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf(name)
      const value = index < 0 ? undefined : attributes[index + 1]
      if (value !== undefined) return value
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("10 seconds"))

const openSessionPage = Effect.fn("SessionPermissions.openSessionPage")(
  function*(connection: Connection.Connection, url: string) {
    const context = yield* BrowserContext.make(connection)
    const page = yield* Page.open(context)
    yield* Page.navigate(page, url, { until: "load", maxWait: "10 seconds" })
    return page
  }
)

const Request = Schema.Struct({
  permission: Schema.Literals(["default", "denied", "granted"]),
  state: Schema.Literals(["prompt", "denied", "granted"]),
  trusted: Schema.Boolean,
  active: Schema.Boolean,
  milliseconds: Schema.Number
})
/** Clicks the page's button, requires a denial, and returns how long it took. */
const requestDenial = Effect.fn("SessionPermissions.requestDenial")(
  function*(connection: Connection.Connection, page: Page.Page) {
    // A headless screen denies the prompt, in the regular profile and in
    // Sessions alike. The test does not override permissions.
    yield* connection.send("Target.activateTarget", { targetId: page.targetId })
    yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 80, y: 50, button: "left", clickCount: 1 })
    yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 80, y: 50, button: "left", clickCount: 1 })
    const { milliseconds, ...answer } = yield* Schema.decodeEffect(Schema.fromJsonString(Request))(
      yield* attribute(page, "data-request")
    )
    assert.deepEqual(answer, { permission: "denied", state: "denied", trusted: true, active: true })
    return milliseconds
  }
)

const launchPreferences = Effect.fn("SessionPermissions.launchPreferences")(function*(preferences: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-permission-parity-" })
  yield* fileSystem.makeDirectory(`${directory}/Default`)
  yield* fileSystem.writeFileString(`${directory}/Default/Preferences`, preferences)
  return yield* launch([], directory)
})

layer(NodeServices.layer, { excludeTestServices: true })("Session permissions", (it) => {
  it.effect("a Session denies a notification request at once, as a regular profile does", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launch()
      // The Session asks first, while the origin's permission is fresh in the
      // Session and in the regular profile, so no stored denial can answer
      // before the off-the-record check.
      const session = yield* requestDenial(connection, yield* openSessionPage(connection, url))
      const regular = yield* requestDenial(connection, yield* openRegularPage(connection, url))
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      // Off the record, Chromium waits a random one to two seconds before it
      // denies; a headless regular profile denies within a few milliseconds.
      assert.isBelow(regular, 500, "the regular profile denies at once")
      assert.isBelow(session, 500)
    }))

  it.effect("a regular-page notification denial does not reach fresh or already-open Sessions", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launch()
      const live = yield* openSessionPage(connection, url)
      assert.strictEqual(yield* attribute(live, "data-state"), "prompt")
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "prompt")
      yield* requestDenial(connection, regular)
      yield* Page.navigate(regular, url, { until: "load", maxWait: "10 seconds" })
      assert.strictEqual(yield* attribute(regular, "data-state"), "denied", "regular denial is stored")
      const fresh = yield* openSessionPage(connection, url)
      const freshState = yield* attribute(fresh, "data-state")
      yield* Page.navigate(live, url, { until: "load", maxWait: "10 seconds" })
      const liveState = yield* attribute(live, "data-state")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      assert.deepEqual({ freshState, liveState }, { freshState: "prompt", liveState: "prompt" })
    }))

  it.effect("a manually configured per-site notification block stays in the regular profile", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launchPreferences(JSON.stringify({
        profile: {
          content_settings: {
            exceptions: { notifications: { [`${new URL(url).origin},*`]: { setting: 2 } } }
          }
        }
      }))
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "denied", "native preferences load the site block")
      const session = yield* openSessionPage(connection, url)
      const state = yield* attribute(session, "data-state")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      assert.strictEqual(state, "prompt")
    }))

  it.effect("a configured global notification block still applies to Sessions", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launchPreferences(JSON.stringify({
        profile: { default_content_setting_values: { notifications: 2 } }
      }))
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "denied")
      const session = yield* openSessionPage(connection, url)
      const state = yield* attribute(session, "data-state")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      assert.strictEqual(state, "denied")
    }))

  it.effect("a Session keeps its own notification denial without giving it to other pages", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launch()
      const other = yield* openSessionPage(connection, url)
      assert.strictEqual(yield* attribute(other, "data-state"), "prompt")
      yield* Effect.scoped(Effect.gen(function*() {
        const owner = yield* openSessionPage(connection, url)
        assert.strictEqual(yield* attribute(owner, "data-state"), "prompt")
        yield* requestDenial(connection, owner)
        yield* Page.navigate(owner, url, { until: "load", maxWait: "10 seconds" })
        assert.strictEqual(yield* attribute(owner, "data-state"), "denied", "Session-local denial survives navigation")
        const fresh = yield* openSessionPage(connection, url)
        assert.strictEqual(yield* attribute(fresh, "data-state"), "prompt")
      }))
      yield* Page.navigate(other, url, { until: "load", maxWait: "10 seconds" })
      assert.strictEqual(yield* attribute(other, "data-state"), "prompt", "another Session stays blank after disposal")
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "prompt", "Session writes do not reach the parent")
      const fresh = yield* openSessionPage(connection, url)
      assert.strictEqual(yield* attribute(fresh, "data-state"), "prompt")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
    }))
})
