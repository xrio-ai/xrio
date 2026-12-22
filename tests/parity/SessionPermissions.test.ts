// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { type Connection, Page } from "@xrio-ai/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { browserEventBound, chromiumTime, closeBrowser, launch, launchWithPreferences } from "./Launch.ts"
import { attributeOf } from "./Report.ts"
import { listen } from "./Server.ts"
import { callSettings } from "./SettingsPage.ts"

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
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const attribute = Effect.fn("SessionPermissions.attribute")(function*(page: Page.Page, name: string) {
  return yield* attributeOf(page, { attribute: name })
})

/** Activates `page` and clicks it at (80, `y`). */
const click = Effect.fn("SessionPermissions.click")(
  function*(connection: Connection.Connection, page: Page.Page, y: number) {
    yield* connection.send("Target.activateTarget", { targetId: page.targetId })
    yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 80, y, button: "left", clickCount: 1 })
    yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 80, y, button: "left", clickCount: 1 })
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
    yield* click(connection, page, 50)
    const { milliseconds, ...answer } = yield* Schema.decodeEffect(Schema.fromJsonString(Request))(
      yield* attribute(page, "data-request")
    )
    assert.deepEqual(answer, { permission: "denied", state: "denied", trusted: true, active: true })
    return milliseconds
  }
)

/**
 * A permission a page queries: the descriptor it asks, the per-site rules its
 * answer reads, by Chromium's preference names, and the embargo it reads, by
 * Chromium's name for the permission. Chromium reports a blocked display
 * capture or top-level storage access as `prompt`, so they have no rule here,
 * and it consults no embargo for a permission whose default allows.
 */
interface Query {
  readonly descriptor: Record<string, unknown>
  readonly rules: ReadonlyArray<string>
  readonly embargo?: string
  /** Asked by the page's frame. */
  readonly frame?: true
}

/** Every permission query a per-site rule or an embargo answers, by a name of the test's own. */
const queries = {
  "geolocation": { descriptor: { name: "geolocation" }, rules: ["geolocation"], embargo: "Geolocation" },
  "notifications": { descriptor: { name: "notifications" }, rules: ["notifications"], embargo: "Notifications" },
  "push": { descriptor: { name: "push", userVisibleOnly: true }, rules: ["notifications"], embargo: "Notifications" },
  // Chromium blocks MIDI by default, so plain MIDI reads SysEx's rule.
  "midi": { descriptor: { name: "midi" }, rules: ["midi_sysex"], embargo: "Midi" },
  "midi-sysex": { descriptor: { name: "midi", sysex: true }, rules: ["midi_sysex"], embargo: "MidiSysEx" },
  "camera": { descriptor: { name: "camera" }, rules: ["media_stream_camera"], embargo: "VideoCapture" },
  "camera-pan-tilt-zoom": {
    descriptor: { name: "camera", panTiltZoom: true },
    rules: ["camera_pan_tilt_zoom"],
    embargo: "CameraPanTiltZoom"
  },
  "microphone": { descriptor: { name: "microphone" }, rules: ["media_stream_mic"], embargo: "AudioCapture" },
  "background-sync": { descriptor: { name: "background-sync" }, rules: ["background_sync"] },
  "persistent-storage": {
    descriptor: { name: "persistent-storage" },
    rules: ["durable_storage"],
    embargo: "DurableStorage"
  },
  "accelerometer": { descriptor: { name: "accelerometer" }, rules: ["sensors"] },
  "gyroscope": { descriptor: { name: "gyroscope" }, rules: ["sensors"] },
  "magnetometer": { descriptor: { name: "magnetometer" }, rules: ["sensors"] },
  "clipboard-read": { descriptor: { name: "clipboard-read" }, rules: ["clipboard"], embargo: "ClipboardReadWrite" },
  "clipboard-write-unsanitized": {
    descriptor: { name: "clipboard-write", allowWithoutSanitization: true },
    rules: ["clipboard"],
    embargo: "ClipboardReadWrite"
  },
  "payment-handler": { descriptor: { name: "payment-handler" }, rules: ["payment_handler"] },
  "idle-detection": { descriptor: { name: "idle-detection" }, rules: ["idle_detection"], embargo: "IdleDetection" },
  "window-management": {
    descriptor: { name: "window-management" },
    rules: ["window_placement"],
    embargo: "WindowManagement"
  },
  "local-fonts": { descriptor: { name: "local-fonts" }, rules: ["local_fonts"], embargo: "LocalFonts" },
  "captured-surface-control": {
    descriptor: { name: "captured-surface-control" },
    rules: ["captured_surface_control"],
    embargo: "CapturedSurfaceControl"
  },
  // Local network access reads the two settings that replaced its own.
  "local-network-access": {
    descriptor: { name: "local-network-access" },
    rules: ["local_network", "loopback_network"],
    embargo: "LocalNetworkAccess"
  },
  "local-network": { descriptor: { name: "local-network" }, rules: ["local_network"], embargo: "LocalNetwork" },
  "loopback-network": {
    descriptor: { name: "loopback-network" },
    rules: ["loopback_network"],
    embargo: "LoopbackNetwork"
  },
  "display-capture": { descriptor: { name: "display-capture" }, rules: [], embargo: "DisplayCapture" },
  // Background fetch reads automatic downloads only in a frame.
  "background-fetch": {
    descriptor: { name: "background-fetch" },
    rules: ["automatic_downloads"],
    embargo: "BackgroundFetch",
    frame: true
  }
} satisfies Record<string, Query>

/**
 * A permission no query reports, which a click asks of a device chooser, a
 * file picker or FedCM: the call, the per-site rules and the embargo it reads,
 * and how it settles in a blank profile and when blocked. The page names how
 * the call settled, or `pending` after a second, as a headless chooser stays.
 */
interface Guard {
  readonly call: string
  readonly rules: ReadonlyArray<string>
  readonly embargo?: string
  /**
   * The fixture's path whose request is the outcome, for a call that delays
   * its errors on purpose, as FedCM does.
   */
  readonly request?: string
  readonly blank: string
  readonly blocked: string
}

const guards = {
  "hid": {
    call: "navigator.hid.requestDevice({ filters: [] }).then(devices => 'devices ' + devices.length)",
    rules: ["hid_guard"],
    blank: "pending",
    blocked: "devices 0"
  },
  "usb": {
    call: "navigator.usb.requestDevice({ filters: [] }).then(() => 'device')",
    rules: ["usb_guard"],
    blank: "pending",
    blocked: "NotFoundError"
  },
  "serial": {
    call: "navigator.serial.requestPort().then(() => 'port')",
    rules: ["serial_guard"],
    blank: "pending",
    blocked: "NotFoundError"
  },
  "open-file": {
    call: "showOpenFilePicker().then(() => 'file')",
    rules: ["file_system_read_guard"],
    blank: "AbortError",
    blocked: "NotAllowedError"
  },
  "save-file": {
    call: "showSaveFilePicker().then(() => 'file')",
    rules: ["file_system_write_guard"],
    blank: "AbortError",
    blocked: "NotAllowedError"
  },
  "edit-directory": {
    call: "showDirectoryPicker({ mode: 'readwrite' }).then(() => 'directory')",
    rules: ["file_system_read_guard", "file_system_write_guard"],
    blank: "AbortError",
    blocked: "NotAllowedError"
  },
  "fedcm": {
    call: "navigator.credentials.get({ identity: { providers: [{ configURL: location.origin + '/fedcm.json', " +
      "clientId: 'fixture' }] }, mediation: 'optional' }).then(() => 'credential')",
    rules: ["webid_api"],
    embargo: "FederatedIdentityApi",
    request: "/fedcm.json",
    blank: "requests /fedcm.json",
    blocked: "requests nothing"
  }
} satisfies Record<string, Guard>

const queryEntries: ReadonlyArray<readonly [string, Query]> = Object.entries(queries)
const guardEntries: ReadonlyArray<readonly [string, Guard]> = Object.entries(guards)
const permissions = [...queryEntries, ...guardEntries].map(([, permission]) => permission)
const rules = [...new Set(permissions.flatMap((permission) => permission.rules))]
/**
 * File System Access's guards' rules. From Chromium 159, Chrome on Windows and
 * macOS resets either one at load when it was written into `Preferences` by
 * hand, without its MAC (upstream commit 884c25aa42e17), so these tests set
 * them as a person or an administrator does: a site's write guard through the
 * settings page, and global blocks through policy. Neither the settings page
 * nor page info sets a site's read guard, which has no name there, so the
 * configured global blocks are the read guard's case, each guard's policy in a
 * browser of its own.
 */
const fileSystemRules = ["file_system_read_guard", "file_system_write_guard"]
/** The rules a test writes into `Preferences`, which Chrome loads as written on every system. */
const preferenceRules = rules.filter((rule) => !fileSystemRules.includes(rule))
const embargoes = [...new Set(permissions.flatMap((permission) => permission.embargo ?? []))]
const blockable = queryEntries.filter(([, query]) => query.rules.length > 0).map(([name]) => name)
const embargoable = queryEntries.filter(([, query]) => query.embargo !== undefined).map(([name]) => name)
const guardOutcomes = (outcome: (guard: Guard) => string) =>
  Object.fromEntries(guardEntries.map(([name, guard]) => [name, outcome(guard)]))
const denied = (names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, "denied"]))

/**
 * The script that asks the queries of the page, or of its frame, and publishes
 * their states as the report's attribute `report`. It asks each again every half
 * second until it is answered: on a busy host, Chromium, Chrome for Testing
 * included, sometimes never answers a query a child frame asks as it starts,
 * though it answers the same question asked later. The stall was only ever seen
 * in the child frame; the page's own queries share this script.
 */
const askQueries = (report: string, frame: boolean) => {
  const descriptors = Object.fromEntries(
    queryEntries.filter(([, query]) => (query.frame ?? false) === frame).map((
      [name, query]
    ) => [name, query.descriptor])
  )
  return `
    const descriptors = ${JSON.stringify(descriptors)};
    const askUntilAnswered = descriptor => {
      let retry;
      return new Promise((resolve, reject) => {
        const ask = () => navigator.permissions.query(descriptor).then(resolve, reject);
        ask();
        retry = setInterval(ask, 500);
      }).finally(() => clearInterval(retry));
    };
    Promise.all(Object.entries(descriptors).map(([name, descriptor]) =>
      askUntilAnswered(descriptor).then(status => [name, status.state])
    )).then(states => parent.document.querySelector('#report')
      .setAttribute('${report}', JSON.stringify(Object.fromEntries(states))));`
}

/**
 * Serves a page that publishes every query's state, its frame's included, and
 * has a button for each guard. Returns its address, and `requested`, which
 * waits up to two seconds for a request for a path of the fixture's since the
 * last call to `forget`. A blank profile's FedCM asks its provider within
 * milliseconds.
 */
const permissionFixture = Effect.fn("SessionPermissions.permissionFixture")(function*() {
  const requests: Array<string> = []
  const forget = Effect.sync(() => requests.splice(0))
  const requested = Effect.fn("SessionPermissions.requested")(
    function*(path: string) {
      while (!requests.includes(path)) yield* Effect.sleep("20 millis")
    },
    Effect.timeout("2 seconds"),
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )
  const server = createServer((request, response) => {
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        .end(`<!doctype html><script>${askQueries("data-frame-states", true)}</script>`)
      return
    }
    if (request.url !== "/") {
      requests.push(request.url ?? "")
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
      <pre id="report"></pre>
      ${
      guardEntries.map(([name], index) =>
        `<button style="position:fixed;left:20px;top:${20 + index * 40}px;width:200px;height:30px" ` +
        `onclick="use('${name}')">${name}</button>`
      ).join("")
    }
      <iframe src="/frame" style="position:fixed;left:300px;top:20px"></iframe>
      <script>
        ${askQueries("data-states", false)}
        const report = document.querySelector('#report');
        const guards = { ${guardEntries.map(([name, guard]) => `"${name}": () => ${guard.call}`).join(", ")} };
        // Each use of a guard settles under its own name, data-<guard>-<use>:
        // a use settles only once, so a later use under the first's name could
        // never be read.
        const uses = {};
        const use = name => {
          uses[name] = (uses[name] ?? 0) + 1;
          const key = 'data-' + name + '-' + uses[name];
          const settle = outcome => {
            if (!report.hasAttribute(key)) report.setAttribute(key, outcome);
          };
          guards[name]().then(settle, error => settle(error.name));
          setTimeout(() => settle('pending'), 1000);
        };
      </script>`)
  })
  return { url: `http://127.0.0.1:${yield* listen(server)}/`, forget, requested }
})

type PermissionFixture = Effect.Success<ReturnType<typeof permissionFixture>>

const States = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Literals(["prompt", "denied", "granted"])))

/** Reads every query's state in `page`, its frame's included. */
const readQueries = Effect.fn("SessionPermissions.readQueries")(function*(page: Page.Page) {
  return {
    ...yield* Schema.decodeEffect(States)(yield* attribute(page, "data-states")),
    ...yield* Schema.decodeEffect(States)(yield* attribute(page, "data-frame-states"))
  }
})

/**
 * Clicks each guard's button in `page`, again for a guard whose first use was
 * refused, and returns how its last use settled.
 */
const useGuards = Effect.fn("SessionPermissions.useGuards")(
  function*(connection: Connection.Connection, page: Page.Page, served: PermissionFixture) {
    yield* served.forget
    const outcomes: Record<string, string> = {}
    for (const [index, [name, guard]] of guardEntries.entries()) {
      const y = 35 + index * 40
      yield* click(connection, page, y)
      if (guard.request === undefined) {
        const first = yield* attribute(page, `data-${name}-1`)
        // On a busy host, a blank page's chooser was, rarely, refused at once
        // without opening, as a block refuses it, though the page was shown
        // and had focus and no other chooser was open. A file picker was
        // refused a few times too. Both happened on regular pages and on
        // Sessions'. A block refuses every use, so a refusal counts only if
        // the next use is refused too.
        if (first !== guard.blocked) {
          outcomes[name] = first
          continue
        }
        yield* click(connection, page, y)
        outcomes[name] = yield* attribute(page, `data-${name}-2`)
      } else {
        const requested = yield* served.requested(guard.request)
        outcomes[name] = requested ? `requests ${guard.request}` : "requests nothing"
      }
    }
    return outcomes
  }
)

/**
 * A `Local State` that gives the browser `policies`, by name, as an
 * administrator's mandatory machine policies, for its next start only: the
 * policy test page's own way, which Chromium reads before any profile loads
 * and then clears. Chromium honours it only in debug builds and in builds of
 * the canary, dev and default channels; an unbranded build such as Xrio
 * Browser reports the default channel.
 */
const testPolicies = (policies: Readonly<Record<string, unknown>>) => ({
  local_test_policies_for_next_startup: JSON.stringify(
    // Chromium's numbers: level 1 is mandatory, scope 1 the machine, source 5
    // the platform's policy store.
    Object.entries(policies).map(([name, value]) => ({ level: 1, scope: 1, source: 5, name, value }))
  )
})

/**
 * Blocks File System Access's write guard for `origin` in the regular profile,
 * as a person does on the site's page of the browser's settings, through the
 * same handler, and returns the setting that page then reads for it.
 */
const blockWriteGuard = Effect.fn("SessionPermissions.blockWriteGuard")(
  function*(connection: Connection.Connection, origin: string) {
    const site = JSON.stringify(origin)
    return yield* callSettings(
      connection,
      `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`,
      "send",
      `(async () => {
        // The browser answers a request by calling cr.webUIResponse with the
        // request's id, and handles the page's requests in the order sent, so
        // the answer to the read comes after the change.
        while (window.cr?.webUIResponse === undefined) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const respond = cr.webUIResponse;
        const read = new Promise(resolve => {
          cr.webUIResponse = (id, success, response) =>
            id === "xrio-read" ? resolve(response) : respond(id, success, response);
        });
        chrome.send("setOriginPermissions", [${site}, "file-system-write", "block"]);
        chrome.send("getOriginPermissions", ["xrio-read", ${site}, ["file-system-write"]]);
        const [exception] = await read;
        cr.webUIResponse = respond;
        return exception.setting;
      })()`
    )
  }
)

/** How a test sets the browser's profile before any page of the fixture's opens. */
interface Profile {
  /** The regular profile's `Preferences`, for the fixture's origin. */
  readonly preferences: (origin: string) => unknown
  /** The browser's own preferences, `Local State`. */
  readonly localState?: unknown
  /** Blocks the fixture's write guard in the regular profile through the settings page. */
  readonly writeGuardBlocked?: true
}

/**
 * Starts a browser with `profile`, and returns what a regular page and a
 * Session's page read there, and what their guards do.
 */
const readBrowser = Effect.fn("SessionPermissions.readBrowser")(
  function*(profile: Profile) {
    const served = yield* permissionFixture()
    const origin = new URL(served.url).origin
    const connection = yield* launchWithPreferences(
      profile.preferences(origin),
      [],
      process.env["XRIO_BROWSER_PATH"],
      profile.localState
    )
    if (profile.writeGuardBlocked) {
      assert.strictEqual(yield* blockWriteGuard(connection, origin), "block", "the settings page reads the block")
    }
    const regularPage = yield* openRegularPage(connection, served.url)
    const regular = {
      states: yield* readQueries(regularPage),
      guards: yield* useGuards(connection, regularPage, served)
    }
    const sessionPage = yield* openSessionPage(connection, served.url)
    const session = {
      states: yield* readQueries(sessionPage),
      guards: yield* useGuards(connection, sessionPage, served)
    }
    yield* closeBrowser(connection)
    return { regular, session }
  },
  Effect.scoped
)

/** A blank profile's readings beside those of `profile`. */
const readBlankAndSeeded = (profile: Profile) =>
  Effect.all([readBrowser({ preferences: () => ({}) }), readBrowser(profile)], { concurrency: "unbounded" })

/** A browser whose regular profile blocks every rule but File System Access's for every site, started with `policies` as an administrator's. */
const globallyBlocked = (policies: Readonly<Record<string, unknown>>) =>
  readBrowser({
    preferences: () => ({
      profile: { default_content_setting_values: Object.fromEntries(preferenceRules.map((rule) => [rule, 2])) }
    }),
    localState: testPolicies(policies)
  })

const pick = (states: Record<string, string>, names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, states[name]]))

/** Per-site entries for `origin`, keyed as Chromium keys an entry for one origin. */
const siteRules = (origin: string, preferences: ReadonlyArray<string>, setting: unknown) =>
  Object.fromEntries(preferences.map((preference) => [preference, { [`${origin},*`]: { setting } }]))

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
      yield* closeBrowser(connection)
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
      yield* Page.navigate(regular, url, { until: "load", maxWait: browserEventBound })
      assert.strictEqual(yield* attribute(regular, "data-state"), "denied", "regular denial is stored")
      const fresh = yield* openSessionPage(connection, url)
      const freshState = yield* attribute(fresh, "data-state")
      yield* Page.navigate(live, url, { until: "load", maxWait: browserEventBound })
      const liveState = yield* attribute(live, "data-state")
      yield* closeBrowser(connection)
      assert.deepEqual({ freshState, liveState }, { freshState: "prompt", liveState: "prompt" })
    }))

  it.effect("a manually configured per-site notification block stays in the regular profile", () =>
    Effect.gen(function*() {
      const url = yield* fixture()
      const connection = yield* launchWithPreferences({
        profile: {
          content_settings: {
            exceptions: { notifications: { [`${new URL(url).origin},*`]: { setting: 2 } } }
          }
        }
      })
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "denied", "native preferences load the site block")
      const session = yield* openSessionPage(connection, url)
      const state = yield* attribute(session, "data-state")
      yield* closeBrowser(connection)
      assert.strictEqual(state, "prompt")
    }))

  it.effect("a regular profile's per-site permission blocks, guards included, stay out of Sessions", () =>
    Effect.gen(function*() {
      const [blank, blocked] = yield* readBlankAndSeeded({
        preferences: (origin) => ({
          profile: { content_settings: { exceptions: siteRules(origin, preferenceRules, 2) } }
        }),
        writeGuardBlocked: true
      })
      // The regular profile reads every block, where a blank one reads none.
      for (const reading of [blank.regular, blank.session]) {
        assert.notInclude(Object.values(pick(reading.states, blockable)), "denied")
        assert.deepEqual(reading.guards, guardOutcomes((guard) => guard.blank))
      }
      assert.deepEqual(pick(blocked.regular.states, blockable), denied(blockable))
      // Opening a file reads the read guard alone, which no person can block
      // for one site.
      assert.deepEqual(blocked.regular.guards, {
        ...guardOutcomes((guard) => guard.blocked),
        "open-file": guards["open-file"].blank
      })
      assert.deepEqual(blocked.session, blank.session)
    }))

  it.effect("a regular profile's permission embargoes stay out of Sessions", () =>
    Effect.gen(function*() {
      const embargo = { dismiss_count: 3, dismissal_embargo_days: chromiumTime() }
      const [blank, embargoed] = yield* readBlankAndSeeded({
        preferences: (origin) => ({
          profile: {
            content_settings: {
              exceptions: siteRules(
                origin,
                ["permission_autoblocking_data"],
                Object.fromEntries(embargoes.map((name) => [name, embargo]))
              )
            }
          }
        })
      })
      for (const reading of [blank.regular, blank.session]) {
        assert.notInclude(Object.values(pick(reading.states, embargoable)), "denied")
        assert.strictEqual(reading.guards["fedcm"], guards.fedcm.blank)
      }
      assert.deepEqual(pick(embargoed.regular.states, embargoable), denied(embargoable))
      assert.strictEqual(embargoed.regular.guards["fedcm"], guards.fedcm.blocked, "FedCM's embargo")
      assert.deepEqual(embargoed.session, blank.session)
    }))

  it.effect("configured global permission blocks still apply to Sessions", () =>
    Effect.gen(function*() {
      // Chromium refuses every file picker, the save picker included, while
      // the read guard is blocked, so each File System Access policy has a
      // browser of its own: with both in one, the write guard's block could
      // stop reaching Sessions and every picker would still be refused.
      const [readBlocked, writeBlocked] = yield* Effect.all([
        globallyBlocked({ DefaultFileSystemReadGuardSetting: 2 }),
        globallyBlocked({ DefaultFileSystemWriteGuardSetting: 2 })
      ], { concurrency: "unbounded" })
      for (const blocked of [readBlocked, writeBlocked]) {
        assert.deepEqual(pick(blocked.session.states, blockable), denied(blockable))
      }
      assert.deepEqual(readBlocked.session.guards, guardOutcomes((guard) => guard.blocked))
      // Opening a file reads the read guard alone. Its outcome then is the
      // blank profile's `AbortError`: the page's chooser was asked for and
      // the headless browser cancelled it, so no file was picked and no
      // dialog is left open.
      assert.deepEqual(writeBlocked.session.guards, {
        ...guardOutcomes((guard) => guard.blocked),
        "open-file": guards["open-file"].blank
      })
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
        yield* Page.navigate(owner, url, { until: "load", maxWait: browserEventBound })
        assert.strictEqual(yield* attribute(owner, "data-state"), "denied", "Session-local denial survives navigation")
        const fresh = yield* openSessionPage(connection, url)
        assert.strictEqual(yield* attribute(fresh, "data-state"), "prompt")
      }))
      yield* Page.navigate(other, url, { until: "load", maxWait: browserEventBound })
      assert.strictEqual(yield* attribute(other, "data-state"), "prompt", "another Session stays blank after disposal")
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(yield* attribute(regular, "data-state"), "prompt", "Session writes do not reach the parent")
      const fresh = yield* openSessionPage(connection, url)
      assert.strictEqual(yield* attribute(fresh, "data-state"), "prompt")
      yield* closeBrowser(connection)
    }))
})
