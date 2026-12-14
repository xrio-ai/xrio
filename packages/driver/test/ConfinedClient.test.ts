// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Duration, Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as ConfinedClient from "../src/ConfinedClient.ts"
import * as Connection from "../src/Connection.ts"
import { checkedFrom } from "../src/Framing.ts"
import * as Targets from "../src/Targets.ts"
import {
  attachedOf,
  decodeTargetEvent,
  decodeTargets,
  type DevToolsClient,
  makeDevToolsClient,
  refusalOf,
  resultOf
} from "./DevToolsClient.ts"
import { type Answer, makeModelBrowser, type Received } from "./ModelBrowser.ts"

/** How `served` sets a client up beside the answers it gives. */
interface Serving {
  /** How the connection reads the browser's messages. */
  readonly connectionOptions?: Connection.ConnectionOptions
  /** The client `serve` is given, made of the test's own. */
  readonly client?: (client: ConfinedClient.Client) => ConfinedClient.Client
  /** The pages `serve` gives the client as it starts: `P1`, open before it connected, unless the test says. */
  readonly pages?: ReadonlyArray<string>
  /** The Session's own following of `C1`, which sets nothing up unless the test says. */
  readonly follower?: Targets.Follower
}

/**
 * A client served by `serve`, confined to `C1` of a browser in memory whose
 * targets the driver follows as the Engine does, its Session's own following
 * among them, until the test's scope closes.
 */
const served = (answer?: Answer, options: Serving = {}) =>
  Effect.gen(function*() {
    const browser = yield* makeModelBrowser(answer)
    const connection = yield* Connection.make(browser.transport, options.connectionOptions)
    const targets = yield* Targets.make(connection)
    const browserContext = { id: "C1", connection }
    yield* targets.follow(browserContext, options.follower)
    const client = yield* makeDevToolsClient
    const serving = yield* Effect.forkScoped(
      ConfinedClient.serve(
        browserContext,
        (follower) => targets.follow(browserContext, follower),
        options.client?.(client.client) ?? client.client,
        { pages: options.pages ?? ["P1"] }
      )
    )
    // The browser channel of the client's own, which it never names: the first the browser attached.
    const own = yield* Effect.map(
      browser.waitFor((command) => command.method === "Target.attachToBrowserTarget"),
      () => "S1"
    )
    return { browser, connection, client, serving, own }
  })

/**
 * Attaches the client to its page `P1`, open before it connected, which it
 * learns of first, as a client must, and gives the page's channel.
 */
const attachToOwnPage = (client: DevToolsClient) =>
  Effect.gen(function*() {
    yield* client.call("Target.getTargets")
    const attached = yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })
    return String(resultOf(attached)["sessionId"])
  })

/** Waits for `serve` to attach the client to a page the client opened, `N` and a number, and gives the page's id. */
const attachingNewPage = (browser: Effect.Success<ReturnType<typeof makeModelBrowser>>, own: string) =>
  Effect.map(
    browser.waitFor((command) =>
      command.method === "Target.attachToTarget" && command.sessionId === own
      && String(command.params["targetId"]).startsWith("N")
    ),
    (command) => String(command.params["targetId"])
  )

/**
 * Lets every other fiber of the test run on, as far as each goes without
 * waiting on the browser: for a check that something was not sent, whose
 * sending would have taken a few steps of `serve`'s fibers, which 50 turns
 * leave room for many times over.
 */
const settled = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true })

/**
 * A page of `C1` with no URL yet, as the browser first describes a pop-up,
 * opened by the page `openerId` if given, and by its frame `openerFrameId`:
 * the page's own when not given, and none the browser names for `null`.
 */
const blankPage = (openerId?: string, openerFrameId?: string | null) => ({
  type: "page",
  url: "",
  browserContextId: "C1",
  ...(openerId === undefined ? {} : { openerId }),
  ...(openerFrameId === undefined ? {} : { openerFrameId })
})

/** A page of `C1` the page `openerId` opened, first described at a web page's URL. */
const webPopUp = (openerId: string) => ({ type: "page", url: "https://later.test/", browserContextId: "C1", openerId })

/** The commands of `method` the browser received. */
const receivedOf = (received: ReadonlyArray<Received>, method: string) =>
  received.filter((command) => command.method === method)

describe("ConfinedClient.serve", () => {
  it.effect("sends what the client sends without a channel on a browser channel of its own, never on the driver's", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const answer = yield* client.call("Browser.getVersion")
      assert.strictEqual(resultOf(answer)["product"], "Chrome/156.0.0.0")
      assert.isUndefined(answer.sessionId)
      const sent = receivedOf(browser.received(), "Browser.getVersion")
      assert.deepStrictEqual(sent.map((command) => command.sessionId), [own])
    }))

  it.effect("refuses what reaches past its browser context, and sends none of it to the browser", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const refusedOnBrowser = [
        ["Browser.close", {}],
        ["Browser.crash", {}],
        ["Browser.getBrowserCommandLine", {}],
        ["Browser.executeBrowserCommand", { commandId: "openTabSearch" }],
        ["Xrio.createSessionContext", {}],
        ["Target.createBrowserContext", {}],
        ["Target.disposeBrowserContext", { browserContextId: "C1" }],
        ["Target.attachToBrowserTarget", {}],
        ["Target.exposeDevToolsProtocol", { targetId: "P1" }],
        ["Target.setRemoteLocations", { locations: [{ host: "127.0.0.1", port: 9222 }] }],
        ["Tethering.bind", { port: 9222 }],
        ["Tracing.start", {}],
        ["SystemInfo.getProcessInfo", {}],
        ["Runtime.evaluate", { expression: "1" }],
        ["Storage.clearDataForOrigin", { origin: "https://a.test", storageTypes: "all" }]
      ] as const
      for (const [method, params] of refusedOnBrowser) {
        const answer = yield* client.call(method, params)
        assert.strictEqual(refusalOf(answer).code, -32000, method)
      }
      const sentByClient = browser.receivedWhere((command) => command.sessionId === own)
      assert.deepStrictEqual(sentByClient, [], "nothing the client sent reached the browser")
    }))

  it.effect("refuses on its targets' channels the domains and commands that reach the whole browser or the machine", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      for (
        const [method, params] of [
          ["Xrio.setEarlyHintsIgnored", { browserContextId: "C1", ignored: true }],
          ["Browser.close", {}],
          ["Tracing.start", {}],
          ["Tethering.bind", { port: 9222 }],
          ["SystemInfo.getInfo", {}],
          ["Memory.simulatePressureNotification", { level: "critical" }],
          ["Extensions.loadUnpacked", { path: "/tmp" }],
          ["DeviceAccess.enable", {}],
          ["Target.attachToBrowserTarget", {}],
          ["Target.exposeDevToolsProtocol", { targetId: "P1" }],
          ["Target.createBrowserContext", {}],
          ["IO.read", { handle: "1" }],
          ["Unknown.command", {}]
        ] as const
      ) {
        const answer = yield* client.call(method, params, page)
        assert.strictEqual(refusalOf(answer).code, -32000, method)
        assert.strictEqual(answer.sessionId, page, method)
      }
      assert.deepStrictEqual(browser.receivedWhere((command) => command.sessionId === page), [])
      // A command of a domain that acts on the page goes on.
      const evaluated = yield* client.call("Runtime.evaluate", { expression: "1" }, page)
      assert.deepStrictEqual(resultOf(evaluated), {})
      assert.deepStrictEqual(receivedOf(browser.received(), "Runtime.evaluate").map((command) => command.sessionId), [
        page
      ])
    }))

  it.effect("opens its pages in its own browser context, and refuses another", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      assert.strictEqual(receivedOf(browser.received(), "Target.createTarget")[0]?.params["browserContextId"], "C1")
      const refused = yield* client.call("Target.createTarget", { url: "about:blank", browserContextId: "C2" })
      assert.include(refusalOf(refused).message, "another browser context")
      assert.lengthOf(receivedOf(browser.received(), "Target.createTarget"), 1)
      // Its own page is its own to close.
      const closed = yield* client.call("Target.closeTarget", { targetId })
      assert.deepStrictEqual(resultOf(closed), { success: true })
    }))

  it.effect("acts on its own browser context's cookies, downloads and permissions when a command names none", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Storage.getCookies")
      yield* client.call("Browser.setDownloadBehavior", { behavior: "deny" })
      yield* client.call("Browser.grantPermissions", { permissions: ["durableStorage"] })
      const named = browser.receivedWhere((command) =>
        ["Storage.getCookies", "Browser.setDownloadBehavior", "Browser.grantPermissions"].includes(command.method)
      )
      assert.deepStrictEqual(named.map((command) => command.params["browserContextId"]), ["C1", "C1", "C1"])
      const refused = yield* client.call("Storage.getCookies", { browserContextId: "C2" })
      assert.include(refusalOf(refused).message, "another browser context")
    }))

  it.effect("grants its browser context only the permissions of its own storage and of the web", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      for (
        const permissions of [
          ["loopbackNetwork"],
          ["localNetworkAccess"],
          ["localNetwork"],
          ["windowManagement"],
          ["idleDetection"],
          ["midiSysex"],
          ["geolocation"],
          ["videoCapture"],
          ["durableStorage", "sensors"],
          ["aPermissionALaterBrowserAdds"]
        ]
      ) {
        const refusal = refusalOf(yield* client.call("Browser.grantPermissions", { permissions }))
        assert.include(refusal.message, "none that reaches the machine", permissions.join())
      }
      const granted = { permission: { name: "local-network-access" }, setting: "granted" }
      assert.include(refusalOf(yield* client.call("Browser.setPermission", granted)).message, "reaches the machine")
      // A setting of another type than the protocol's, as any such parameter.
      const mistyped = { permission: { name: "local-network-access" }, setting: "Granted" }
      assert.strictEqual(refusalOf(yield* client.call("Browser.setPermission", mistyped)).code, -32602)
      // Each command takes its own names alone.
      const otherNames = { permission: { name: "durableStorage" }, setting: "granted" }
      assert.include(refusalOf(yield* client.call("Browser.setPermission", otherNames)).message, "reaches the machine")
      const otherGrant = { permissions: ["persistent-storage"] }
      assert.include(
        refusalOf(yield* client.call("Browser.grantPermissions", otherGrant)).message,
        "reaches the machine"
      )
      assert.lengthOf(
        browser.receivedWhere((command) =>
          command.method.endsWith("Permissions") || command.method.endsWith("Permission")
        ),
        0
      )
      // Those of its own storage and the web, and any taken away.
      for (
        const [method, params] of [
          ["Browser.grantPermissions", { permissions: ["durableStorage", "storageAccess", "backgroundSync"] }],
          ["Browser.setPermission", { permission: { name: "persistent-storage" }, setting: "granted" }],
          ["Browser.setPermission", { permission: { name: "local-network-access" }, setting: "denied" }]
        ] as const
      ) {
        assert.notProperty(yield* client.call(method, params), "error", method)
      }
    }))

  it.effect("lists, describes and attaches to its own targets alone", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const listed = yield* client.call("Target.getTargets")
      const { targetInfos } = decodeTargets(resultOf(listed))
      assert.deepStrictEqual(targetInfos.map((info) => info.targetId), ["P1"])
      for (
        const [method, params] of [
          ["Target.attachToTarget", { targetId: "P2", flatten: true }],
          ["Target.getTargetInfo", { targetId: "P2" }],
          ["Target.closeTarget", { targetId: "P2" }],
          ["Target.activateTarget", { targetId: "P2" }],
          ["Browser.getWindowForTarget", { targetId: "P2" }]
        ] as const
      ) {
        const answer = yield* client.call(method, params)
        assert.include(refusalOf(answer).message, "a target this connection was not given", method)
      }
      assert.lengthOf(browser.receivedWhere((command) => command.params["targetId"] === "P2"), 0)
      // Its own page, attached only as a channel `serve` reads every command of.
      const unflattened = yield* client.call("Target.attachToTarget", { targetId: "P1" })
      assert.include(refusalOf(unflattened).message, "flatten: true")
      const attached = yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })
      const page = resultOf(attached)["sessionId"]
      const told = client.events("Target.attachedToTarget")
      assert.deepStrictEqual(told.map((event) => [event.sessionId, attachedOf(event).sessionId]), [[undefined, page]])
    }))

  it.effect("tells it of its own targets alone, through the browser's discovery", () =>
    Effect.gen(function*() {
      const { client } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      const created = client.events("Target.targetCreated").map((event) =>
        decodeTargetEvent(event.params).targetInfo.targetId
      )
      assert.deepStrictEqual(created, ["P1"])
    }))

  it.effect("refuses a channel it did not open, as the browser refuses one it no longer has", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      for (const sessionId of [own, "S0", "../S1", ""]) {
        const answer = yield* client.call("Runtime.evaluate", { expression: "1" }, sessionId)
        assert.deepStrictEqual(refusalOf(answer), { code: -32001, message: "Session with given id not found." })
      }
      const closing = yield* client.call("Target.detachFromTarget", { sessionId: own })
      assert.strictEqual(refusalOf(closing).code, -32001)
      assert.lengthOf(receivedOf(browser.received(), "Runtime.evaluate"), 0)
      assert.lengthOf(browser.receivedWhere((command) => command.params["sessionId"] === own), 0)
    }))

  it.effect("holds each new page for the client until it lets it run, when its auto-attach asks to wait", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const turnedOn = yield* client.call("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true
      })
      assert.deepStrictEqual(resultOf(turnedOn), {})
      // The page open already is attached unheld, before the answer, as the browser attaches those.
      const open = attachedOf(client.events("Target.attachedToTarget")[0])
      assert.strictEqual(open.targetInfo.targetId, "P1")
      assert.isFalse(open.waitingForDebugger)
      // Never the browser's own auto-attach, which would hold every browser context's pages.
      assert.lengthOf(
        browser.receivedWhere((command) => command.method === "Target.setAutoAttach" && command.sessionId === own),
        0
      )

      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      assert.isTrue(attached.waitingForDebugger)
      // The driver's own channel to the page, which lets it run once every set-up has ended.
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === targetId && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      const resumed = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === driverChannel
      // A round trip, after which a resume sent without the hold would have reached the browser.
      yield* client.call("Browser.getVersion")
      assert.lengthOf(browser.receivedWhere(resumed), 0, "held while the client sets the page up")
      yield* client.call("Runtime.runIfWaitingForDebugger", undefined, attached.sessionId)
      yield* browser.waitFor(resumed)
    }))

  it.effect("answers the command that opened a page once it has told the client of the page's attachment", () =>
    Effect.gen(function*() {
      const { client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      const order = client.seen().filter((message) =>
        message.id === made.id
        || (message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId)
      ).map((message) => message.method ?? "answer")
      assert.deepStrictEqual(order, ["Target.attachedToTarget", "answer"])
    }))

  it.effect("answers the command that opened a page the browser will not attach for the client", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served((command) =>
        command.method === "Target.attachToTarget" && command.sessionId === "S1"
          ? { refusal: "No target with given id found" }
          : undefined
      )
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      // Answered as the attachment `serve` began for the client ends, well within the bound, which the test's clock
      // never reaches.
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      assert.lengthOf(
        browser.receivedWhere((command) =>
          command.method === "Target.attachToTarget" && command.sessionId === own
          && command.params["targetId"] === targetId
        ),
        1
      )
      assert.lengthOf(client.events("Target.attachedToTarget"), 0)
    }))

  it.effect("answers the command that opened a page the browser never attaches once a command's usual time has passed", () =>
    Effect.gen(function*() {
      // A page the browser never reports attached, whose set-up never begins.
      const { client } = yield* served((command) =>
        command.method === "Target.createTarget" ? { targetId: "N99" } : undefined
      )
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const opening = yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      yield* settled
      assert.isUndefined(opening.pollUnsafe(), "held for the page's attachment")
      yield* TestClock.adjust(Connection.defaultTimeout)
      assert.strictEqual(resultOf(yield* Fiber.join(opening))["targetId"], "N99")
    }))

  it.effect("answers the command that opened a page once it has told the client of the attachment, though another set-up of the page holds it past a command's usual time", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      // The Session's own set-up of each page the client opens, held as a page's renderer can hold it.
      const { browser, client } = yield* served(undefined, {
        follower: { setUp: (target) => target.targetId.startsWith("N") ? Deferred.await(gate) : Effect.void }
      })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      const order = client.seen().filter((message) =>
        message.id === made.id
        || (message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId)
      ).map((message) => message.method ?? "answer")
      assert.deepStrictEqual(order, ["Target.attachedToTarget", "answer"])
      const attached = attachedOf(client.events("Target.attachedToTarget").at(-1))
      // The driver's own channel to the page, which lets it run once every set-up has ended.
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === targetId && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      const resumed = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === driverChannel
      yield* client.call("Runtime.runIfWaitingForDebugger", undefined, attached.sessionId)
      yield* TestClock.adjust(Duration.sum(Connection.defaultTimeout, Duration.minutes(10)))
      yield* client.call("Browser.getVersion")
      // Neither closed nor let run while the Session's set-up holds it.
      assert.lengthOf(browser.receivedWhere(resumed), 0)
      assert.lengthOf(browser.receivedWhere((command) => command.method === "Target.closeTarget"), 0)
      yield* Deferred.succeed(gate, undefined)
      yield* browser.waitFor(resumed)
    }))

  it.effect("refuses to open a tab, which holds a page, since it is served pages", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const refusal = refusalOf(yield* client.call("Target.createTarget", { url: "about:blank", forTab: true }))
      assert.include(refusal.message, "forTab")
      // One of another type than the protocol's, as any such parameter.
      for (const forTab of ["false", 0]) {
        const mistyped = refusalOf(yield* client.call("Target.createTarget", { url: "about:blank", forTab }))
        assert.strictEqual(mistyped.code, -32602, String(forTab))
      }
      assert.lengthOf(receivedOf(browser.received(), "Target.createTarget"), 0)
      // A page, as most clients open one, is opened.
      const made = yield* client.call("Target.createTarget", { url: "about:blank", forTab: false })
      assert.isString(resultOf(made)["targetId"])
    }))

  it.effect("records a page, never the browser's window around it", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      const window = yield* client.call("Page.startScreenRecording", { captureArea: "browserWindow" }, page)
      assert.include(refusalOf(window).message, "browser's window")
      // One of another type or value than the protocol's, as any such parameter.
      for (const captureArea of [true, "screen"]) {
        const mistyped = refusalOf(yield* client.call("Page.startScreenRecording", { captureArea }, page))
        assert.strictEqual(mistyped.code, -32602, String(captureArea))
      }
      assert.lengthOf(receivedOf(browser.received(), "Page.startScreenRecording"), 0)
      // The target alone, as by default, is recorded.
      assert.notProperty(yield* client.call("Page.startScreenRecording", { captureArea: "target" }, page), "error")
      assert.lengthOf(receivedOf(browser.received(), "Page.startScreenRecording"), 1)
    }))

  it.effect("attaches no page unless its auto-attach's filter takes pages", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page", exclude: true }, {}]
      })
      // Neither the page open before nor one opened since, which runs unheld.
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.targetId === targetId
      )
      yield* client.call("Browser.getVersion")
      assert.lengthOf(client.events("Target.attachedToTarget"), 0)
    }))

  it.effect("gives it its answers and events in the order the browser sent them", () =>
    Effect.gen(function*() {
      const { client } = yield* served()
      const listed = yield* client.call("Target.getTargets")
      const attached = yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })
      // The attachment, an event, came before the answer that gives its channel.
      const order = client.seen().map((message) => message.method ?? `answer ${message.id}`)
      assert.deepStrictEqual(order, [`answer ${listed.id}`, "Target.attachedToTarget", `answer ${attached.id}`])
    }))

  it.effect("takes only the streams and windows the browser gave it", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served((command) =>
        command.method === "Page.printToPDF"
          ? { data: "", stream: "7" }
          : command.method === "Browser.getWindowForTarget"
          ? { windowId: 3, bounds: {} }
          : undefined
      )
      const page = yield* attachToOwnPage(client)
      assert.include(refusalOf(yield* client.call("IO.read", { handle: "7" })).message, "a stream")
      assert.include(refusalOf(yield* client.call("Browser.getWindowBounds", { windowId: 3 })).message, "a window")
      yield* client.call("Page.printToPDF", { transferMode: "ReturnAsStream" }, page)
      yield* client.call("Browser.getWindowForTarget", { targetId: "P1" })
      assert.notProperty(yield* client.call("IO.read", { handle: "7" }), "error")
      assert.notProperty(yield* client.call("Browser.getWindowBounds", { windowId: 3 }), "error")
      yield* client.call("IO.close", { handle: "7" })
      assert.include(refusalOf(yield* client.call("IO.read", { handle: "7" })).message, "a stream")
      assert.lengthOf(receivedOf(browser.received(), "IO.read"), 1)
    }))

  it.effect("opens or loads no file, nor any page of the browser's own", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      for (
        const url of [
          "chrome://inspect",
          "about:inspect",
          "devtools://devtools/bundled/inspector.html",
          "chrome-untrusted://x",
          "view-source:https://a.test",
          "javascript:alert(1)",
          "about:version",
          "inspect",
          "file:///etc/passwd"
        ]
      ) {
        assert.include(refusalOf(yield* client.call("Target.createTarget", { url })).message, "only web pages", url)
        for (
          const [method, params] of [
            ["Page.navigate", { url }],
            ["Network.loadNetworkResource", { frameId: "P1", url, options: {} }],
            ["Fetch.continueRequest", { requestId: "1", url }]
          ] as const
        ) {
          assert.include(refusalOf(yield* client.call(method, params, page)).message, "only web pages", url)
        }
      }
      for (const method of ["Page.navigate", "Network.loadNetworkResource", "Fetch.continueRequest"]) {
        assert.lengthOf(receivedOf(browser.received(), method), 0, method)
      }
      for (const url of ["https://a.test/", "http://a.test/", "about:blank", "", "data:text/html,a"]) {
        assert.notProperty(yield* client.call("Page.navigate", { url }, page), "error", url)
      }
    }))

  it.effect("lets go of a target of another browser context attached below its channel, which it never sees", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      const foreign = yield* browser.attach("P2", page, true)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === foreign
      )
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === foreign
      )
      yield* client.call("Browser.getVersion")
      assert.lengthOf(client.events("Target.attachedToTarget"), 1)
      // Nor a command on its channel, which is not the client's.
      const refused = yield* client.call("Runtime.evaluate", { expression: "1" }, foreign)
      assert.strictEqual(refusalOf(refused).code, -32001)
    }))

  it.effect("is given no page or frame of the browser's own, though the browser opens it in its browser context", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const page = yield* attachToOwnPage(client)
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      // Print preview's dialog, and a page of the browser's own settings, through discovery.
      for (
        const [targetId, type, url] of [
          ["U1", "other", "chrome://print/"],
          ["U2", "page", "chrome://settings/"]
        ] as const
      ) {
        yield* browser.emit("Target.targetCreated", {
          targetInfo: {
            targetId,
            type,
            url,
            title: "",
            attached: false,
            canAccessOpener: false,
            browserContextId: "C1"
          }
        }, own)
        const refused = yield* client.call("Target.attachToTarget", { targetId, flatten: true })
        assert.include(refusalOf(refused).message, "not given", targetId)
      }
      const told = client.events("Target.targetCreated").map((event) =>
        decodeTargetEvent(event.params).targetInfo.targetId
      )
      assert.deepStrictEqual(told, ["P1"])
      // The PDF viewer's frame, attached below the client's page, is let go unseen.
      const viewer = { type: "iframe", url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html" }
      const below = yield* browser.attach("X1", page, true, { ...viewer, browserContextId: "C1" })
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === below
      )
      // The same, attached below the driver's own channel to a page the client opened, is set up without being
      // given to the client.
      const opened = resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"]
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === opened && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      const followed = yield* browser.attach("X2", driverChannel, true, { ...viewer, browserContextId: "C1" })
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "X2", flatten: true })).message,
        "not given"
      )
      // The frame the viewer's holds at the PDF's own web URL, which the viewer drives: set up below the driver's own
      // channel to the viewer's frame, described through discovery and listed, and given by none of them.
      const plugin = { type: "iframe", url: "https://one.test/small.pdf", browserContextId: "C1" }
      const pluginFollowed = yield* browser.attach("X4", followed, true, plugin)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === pluginFollowed
      )
      yield* browser.emit("Target.targetCreated", {
        targetInfo: { ...plugin, targetId: "X4", title: "", attached: true, canAccessOpener: false, parentId: "X2" }
      }, own)
      yield* client.call("Browser.getVersion")
      assert.notInclude(
        client.events("Target.targetCreated").map((event) => decodeTargetEvent(event.params).targetInfo.targetId),
        "X4"
      )
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "X4")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "X4", flatten: true })).message,
        "not given"
      )
      // A frame of a web page is given, and a page it was given stays its own at an error page's URL.
      yield* browser.attach("X3", page, true, { type: "iframe", url: "https://example.com/", browserContextId: "C1" })
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: {
          targetId: "P1",
          type: "page",
          url: "chrome-error://chromewebdata/",
          title: "",
          attached: true,
          canAccessOpener: false,
          browserContextId: "C1"
        }
      }, own)
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(attached, ["P1", "X3"])
      assert.lengthOf(client.events("Target.targetInfoChanged"), 1)
    }))

  it.effect("attaches no page of the browser's own open in its browser context as its auto-attach turns on", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      // A page of the browser's own settings in the client's BrowserContext, which the driver follows.
      const settings = { type: "page", url: "chrome://settings/", browserContextId: "C1" }
      const followed = yield* browser.attach("U9", undefined, true, settings)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(attached, ["P1"])
      // Never attached for the client.
      assert.lengthOf(
        browser.receivedWhere((command) =>
          command.method === "Target.attachToTarget" && command.params["targetId"] === "U9"
        ),
        0
      )
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "U9")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "U9", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("gives it a frame attached with no URL yet once the browser names one it may have, and no other", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      const named = (targetId: string, url: string) =>
        browser.emit("Target.targetInfoChanged", {
          targetInfo: {
            targetId,
            type: "iframe",
            url,
            title: url,
            attached: true,
            canAccessOpener: false,
            parentId: "P1",
            browserContextId: "C1"
          }
        }, page)
      const unnamedFrame = { type: "iframe", url: "", browserContextId: "C1" }
      // Run at once, since the client is told of it only once named, and the browser holds it until it runs.
      const web = yield* browser.attach("X4", page, true, unnamedFrame)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === web
      )
      yield* client.call("Browser.getVersion")
      assert.lengthOf(client.events("Target.attachedToTarget"), 1)
      yield* named("X4", "https://example.org/")
      const told = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === "X4"
        )
      )
      assert.strictEqual(told.sessionId, web)
      assert.isFalse(told.waitingForDebugger)
      assert.notProperty(yield* client.call("Runtime.evaluate", { expression: "1" }, web), "error")
      // The PDF viewer's frame, named only once it runs, is let go unseen.
      const viewer = yield* browser.attach("X5", page, true, unnamedFrame)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === viewer
      )
      yield* named("X5", "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html")
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === viewer
      )
      yield* client.call("Browser.getVersion")
      assert.deepStrictEqual(
        client.seen().filter((message) => JSON.stringify(message.params ?? {}).includes("X5")),
        []
      )
      assert.strictEqual(refusalOf(yield* client.call("Runtime.evaluate", { expression: "1" }, viewer)).code, -32001)
      // A sandboxed frame whose document its parent wrote, named as such, is given.
      const written = yield* browser.attach("X7", page, false, unnamedFrame)
      yield* named("X7", "about:srcdoc")
      yield* client.call("Browser.getVersion")
      const srcdoc = client.events("Target.attachedToTarget").find((event) =>
        attachedOf(event).targetInfo.targetId === "X7"
      )
      assert.strictEqual(attachedOf(srcdoc).sessionId, written)
    }))

  it.effect("is given a frame at about:srcdoc only below a target of its own", () =>
    Effect.gen(function*() {
      const { client, browser, own } = yield* served()
      yield* attachToOwnPage(client)
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      // One written by the client's own page, and one written by a page the client was never given.
      for (const [targetId, parentId] of [["S1", "P1"], ["S2", "U5"]] as const) {
        yield* browser.emit("Target.targetCreated", {
          targetInfo: {
            targetId,
            type: "iframe",
            url: "about:srcdoc",
            title: "",
            attached: false,
            canAccessOpener: false,
            parentId,
            browserContextId: "C1"
          }
        }, own)
      }
      yield* client.call("Browser.getVersion")
      const told = client.events("Target.targetCreated").map((event) =>
        decodeTargetEvent(event.params).targetInfo.targetId
      )
      assert.deepStrictEqual(told, ["P1", "S1"])
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "S2", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("gives it a page at the empty page only when it opened it or a page of its own did, and never another", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const attached = () =>
        client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      // Opened by the client itself, which the browser reports attached before it answers: the page's set-up waits for
      // the answer to learn who opened it.
      const releaseAnswer = yield* browser.holdAnswers("Target.createTarget")
      const opening = yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      // The driver setting the page up, beside which `serve`'s set-up runs, given its turns to reach its wait.
      yield* browser.waitFor((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.parent === undefined
        && String(browser.channels().get(command.sessionId)?.targetId).startsWith("N")
      )
      yield* settled
      yield* releaseAnswer
      yield* settled
      yield* client.call("Browser.getVersion")
      assert.isTrue(attached().some((targetId) => targetId.startsWith("N")), "the page the client opened is given")
      const opened = resultOf(yield* Fiber.join(opening))["targetId"]
      // A pop-up of its own page, and one of a page it was never given, each with no URL yet, and one opened by none.
      const run = (sessionId: string) =>
        browser.waitFor((command) =>
          command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === sessionId
        )
      // A page of the browser's own in the client's BrowserContext, the opener of the second.
      yield* run(
        yield* browser.attach("U7", undefined, true, {
          type: "page",
          url: "chrome://settings/",
          browserContextId: "C1"
        })
      )
      yield* run(yield* browser.attach("Q1", undefined, true, blankPage("P1")))
      yield* run(yield* browser.attach("Q2", undefined, true, blankPage("U7")))
      yield* run(yield* browser.attach("Q3", undefined, true, blankPage()))
      yield* client.call("Browser.getVersion")
      assert.deepStrictEqual(attached(), ["P1", opened, "Q1"])
      for (const targetId of ["Q2", "Q3"]) {
        const refused = yield* client.call("Target.attachToTarget", { targetId, flatten: true })
        assert.include(refusalOf(refused).message, "not given", targetId)
      }
      // Nor once they commit to a web page's URL: whoever opened them is not shown to be the client, then or later.
      yield* browser.commit("Q2", "https://later.test/")
      yield* browser.commit("Q3", "https://later.test/")
      yield* settled
      yield* client.call("Browser.getVersion")
      assert.deepStrictEqual(attached(), ["P1", opened, "Q1"])
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      for (const targetId of ["Q2", "Q3"]) assert.notInclude(listed.map((info) => info.targetId), targetId)
    }))

  it.effect("gives it a page it opens at a web page's URL, which the browser reports attached before it answers", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      // As for a page at the empty page, the page's set-up waits for the answer to learn who opened it: its URL
      // shows nothing of whose it is.
      const releaseAnswer = yield* browser.holdAnswers("Target.createTarget")
      const opening = yield* Effect.forkChild(client.call("Target.createTarget", { url: "https://opened.test/" }))
      yield* browser.waitFor((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.parent === undefined
        && String(browser.channels().get(command.sessionId)?.targetId).startsWith("N")
      )
      yield* settled
      yield* releaseAnswer
      yield* settled
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map(attachedOf)
        .find(({ targetInfo }) => targetInfo.targetId.startsWith("N"))
      assert.isDefined(attached, "the page the client opened is given, attached for it")
      // Held for the client to set up, as the browser's own auto-attach holds it.
      assert.isTrue(attached?.waitingForDebugger)
      assert.strictEqual(resultOf(yield* Fiber.join(opening))["targetId"], attached?.targetInfo.targetId)
    }))

  it.effect("gives a pop-up by the frame that opened it, the opener page's own or a frame target of its own", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      // A frame of the client's page in a process of its own, given to the client as named.
      yield* browser.attach("F7", page, false, { type: "iframe", url: "https://frame.test/", browserContextId: "C1" })
      const run = (sessionId: string) =>
        browser.waitFor((command) =>
          command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === sessionId
        )
      // Opened by that frame, and by a frame of the page that is no target, as one in the page's own process.
      yield* run(yield* browser.attach("Q4", undefined, true, blankPage("P1", "F7")))
      yield* run(yield* browser.attach("Q5", undefined, true, blankPage("P1", "F8")))
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      // `P1` twice: the client's own attachment, and its auto-attach's, as a browser's attaches a page open already.
      assert.deepStrictEqual(attached, ["P1", "P1", "F7", "Q4"])
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "Q5", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("keeps a page of its own at the empty page, and takes one from it once it goes where it may not", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      // To the empty page, as a client's own navigation there ends: its own still, listed and attached to again.
      yield* browser.commit("P1", "about:blank")
      const listed = () =>
        Effect.map(
          client.call("Target.getTargets"),
          (answer) => decodeTargets(resultOf(answer)).targetInfos.map((info) => info.targetId)
        )
      assert.include(yield* listed(), "P1")
      const again = yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })
      const second = String(resultOf(again)["sessionId"])
      yield* client.call("Browser.getVersion")
      assert.include(
        client.events("Target.attachedToTarget").map((event) => attachedOf(event).sessionId),
        second
      )
      // To a page of the browser's own, as its history could take it: taken from the client, each channel closed.
      yield* browser.commit("P1", "chrome://settings/")
      yield* client.call("Browser.getVersion")
      const closed = client.events("Target.detachedFromTarget").map((event) => String(event.params?.["sessionId"]))
      assert.includeMembers(closed, [page, second])
      assert.strictEqual(refusalOf(yield* client.call("Runtime.evaluate", { expression: "1" }, page)).code, -32001)
      assert.notInclude(yield* listed(), "P1")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })).message,
        "not given"
      )
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === page
      )
    }))

  it.effect("gives a frame the driver sets up at a web page's URL below a page of its own, by its parent", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const opened = resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === opened && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      // Attached below the driver's own channel already named, as a frame that moves into a process of its own may
      // be, with no description before it: the set-up's description of it names its parent.
      const followed = yield* browser.attach("F11", driverChannel, true, {
        type: "iframe",
        url: "https://frame.test/",
        browserContextId: "C1"
      })
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      assert.notProperty(yield* client.call("Target.attachToTarget", { targetId: "F11", flatten: true }), "error")
    }))

  it.effect("keeps a frame given through discovery once the driver sets it up with no URL yet", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      const opened = resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === opened && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      // Named through discovery first, then attached below the driver's own channel as the browser first describes it.
      yield* browser.emit("Target.targetCreated", {
        targetInfo: {
          targetId: "F9",
          type: "iframe",
          url: "https://frame.test/",
          title: "",
          attached: false,
          canAccessOpener: false,
          parentId: opened,
          browserContextId: "C1"
        }
      }, own)
      const followed = yield* browser.attach("F9", driverChannel, true, {
        type: "iframe",
        url: "",
        browserContextId: "C1"
      })
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      assert.notProperty(yield* client.call("Target.attachToTarget", { targetId: "F9", flatten: true }), "error")
    }))

  it.effect("judges a pop-up first described at a web page's URL by who opened it too, and by where it goes", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const run = (sessionId: string) =>
        browser.waitFor((command) =>
          command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === sessionId
        )
      const settingsPage = { type: "page", url: "chrome://settings/", browserContextId: "C1" }
      yield* run(yield* browser.attach("U9", undefined, true, settingsPage))
      // Each first described at a web page's URL: one a page of the browser's own opened, one the client's page did.
      yield* run(yield* browser.attach("Q20", undefined, true, webPopUp("U9")))
      yield* run(yield* browser.attach("Q21", undefined, true, webPopUp("P1")))
      yield* client.call("Browser.getVersion")
      const attachments = client.events("Target.attachedToTarget").map((event) => attachedOf(event))
      assert.deepStrictEqual(attachments.map(({ targetInfo }) => targetInfo.targetId), ["P1", "Q21"])
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "Q20", flatten: true })).message,
        "not given"
      )
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "Q20")
      // The client's, sent to a page of the browser's own: taken from it, as any of its pages.
      yield* browser.commit("Q21", "chrome://settings/")
      yield* client.call("Browser.getVersion")
      const closed = client.events("Target.detachedFromTarget").map((event) => String(event.params?.["sessionId"]))
      assert.include(closed, attachments.find(({ targetInfo }) => targetInfo.targetId === "Q21")?.sessionId)
    }))

  it.effect("gives it a page it opens at the empty page while it discovers targets, which the browser tells of it first", () =>
    Effect.gen(function*() {
      const { client } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      // The browser tells the client's discovery of the page before it answers, so before the client is known to
      // have opened it: refused then, and given as it is set up, once the answer shows the client opened it.
      const opened = String(resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"])
      // Its own as soon as it has the answer, whatever order the set-up's turn comes in.
      assert.notProperty(yield* client.call("Target.attachToTarget", { targetId: opened, flatten: true }), "error")
    }))

  it.effect("never gives a page no one is shown to have opened, though at a web page's URL", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      // Opened after the client connected, not by it, and with no opener named: described through discovery, then
      // set up by the driver, at a web page's URL each time.
      const page = { type: "page", url: "https://later.test/", browserContextId: "C1" }
      yield* browser.emit("Target.targetCreated", {
        targetInfo: { ...page, targetId: "Q40", title: "", attached: false, canAccessOpener: false }
      }, own)
      const followed = yield* browser.attach("Q40", undefined, true, page)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      yield* client.call("Browser.getVersion")
      assert.notInclude(
        client.events("Target.targetCreated").map((event) => decodeTargetEvent(event.params).targetInfo.targetId),
        "Q40"
      )
      assert.notInclude(
        client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId),
        "Q40"
      )
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "Q40")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "Q40", flatten: true })).message,
        "not given"
      )
      // The page it was given as it connected is its own, though a Client Session's BrowserContext holds none.
      assert.include(listed.map((info) => info.targetId), "P1")
    }))

  it.effect("gives no page open as it starts but those it is given, and none of another browser context", () =>
    Effect.gen(function*() {
      // `P1`, open in the client's BrowserContext at a web page's URL, is not given; `P2`, which is, is another's.
      const { client } = yield* served(undefined, { pages: ["P2"] })
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      yield* client.call("Browser.getVersion")
      const told = [
        ...client.events("Target.targetCreated").map((event) => decodeTargetEvent(event.params).targetInfo.targetId),
        ...client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      ]
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      for (const targetId of ["P1", "P2"]) {
        assert.notInclude(told, targetId)
        assert.notInclude(listed.map((info) => info.targetId), targetId)
        assert.include(
          refusalOf(yield* client.call("Target.attachToTarget", { targetId, flatten: true })).message,
          "not given",
          targetId
        )
      }
    }))

  it.effect("reads none of the browser's targets as it starts when it is given no page", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served(undefined, { pages: [] })
      yield* client.call("Browser.getVersion")
      // Its client's own listing is asked on its browser channel: none is asked on the driver's.
      assert.isFalse(
        browser.received().some((command) => command.method === "Target.getTargets" && command.sessionId === undefined)
      )
    }))

  it.effect("gives no page it is given as it starts that is at a page of the browser's own", () =>
    Effect.gen(function*() {
      // The browser lists `P1`, given to the client, at a page of its own as `serve` starts.
      let listed = false
      const { client } = yield* served((command) => {
        if (command.method !== "Target.getTargets" || listed) return undefined
        listed = true
        return {
          targetInfos: [{
            targetId: "P1",
            type: "page",
            title: "",
            url: "chrome://settings/",
            attached: false,
            canAccessOpener: false,
            browserContextId: "C1"
          }]
        }
      })
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "P1", flatten: true })).message,
        "not given"
      )
      const targets = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(targets.map((info) => info.targetId), "P1")
    }))

  it.effect("never gives a page first seen at a page of the browser's own, though its opener is the client's", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      // Named through discovery first at a page of the browser's own, its opener the client's page, then set up by
      // the driver at a web page's URL.
      yield* browser.emit("Target.targetCreated", {
        targetInfo: {
          targetId: "Q30",
          type: "page",
          url: "chrome://settings/",
          title: "",
          attached: false,
          canAccessOpener: true,
          openerId: "P1",
          openerFrameId: "P1",
          browserContextId: "C1"
        }
      }, own)
      yield* client.call("Browser.getVersion")
      const followed = yield* browser.attach("Q30", undefined, true, webPopUp("P1"))
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.notInclude(attached, "Q30")
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "Q30")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "Q30", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("never gives a pop-up described at a page of the browser's own while it waits to be shown the client's", () =>
    Effect.gen(function*() {
      // The frame tree of a page of the client's, its own frame and one more, and the storage key of each document.
      const { browser, client, own } = yield* served((command): ReturnType<Answer> => {
        if (command.sessionId === undefined) return undefined
        if (command.method === "Storage.getStorageKey") return { storageKey: "https://one.test/" }
        if (command.method !== "Page.getFrameTree") return undefined
        const targetId = String(browser.channels().get(command.sessionId)?.targetId)
        return { frameTree: { frame: { id: targetId }, childFrames: [{ frame: { id: "SF3" } }] } }
      })
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const opened = String(
        resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      )
      // Described through discovery at the empty page, its opener frame not yet shown, then at a page of the
      // browser's own, before the driver sets it up at the empty page, where its opener frame would show it.
      const described = (url: string) => ({
        targetInfo: {
          targetId: "Q31",
          type: "page",
          url,
          title: "",
          attached: false,
          canAccessOpener: true,
          openerId: opened,
          openerFrameId: "SF3",
          browserContextId: "C1"
        }
      })
      yield* browser.emit("Target.targetCreated", described(""), own)
      yield* browser.emit("Target.targetInfoChanged", described("chrome://settings/"), own)
      yield* client.call("Browser.getVersion")
      const followed = yield* browser.attach("Q31", undefined, true, blankPage(opened, "SF3"))
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.notInclude(attached, "Q31")
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "Q31")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "Q31", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("never gives a frame first seen at a page of the browser's own, though the driver sets it up at a web URL", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      const opened = resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === opened && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      // Named through discovery first at a page of the browser's own, then attached below the driver's own channel at
      // a web page's URL.
      yield* browser.emit("Target.targetCreated", {
        targetInfo: {
          targetId: "F10",
          type: "iframe",
          url: "chrome://settings/",
          title: "",
          attached: false,
          canAccessOpener: false,
          parentId: opened,
          browserContextId: "C1"
        }
      }, own)
      yield* client.call("Browser.getVersion")
      const followed = yield* browser.attach("F10", driverChannel, true, {
        type: "iframe",
        url: "https://frame.test/",
        browserContextId: "C1"
      })
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === followed
      )
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "F10", flatten: true })).message,
        "not given"
      )
    }))

  it.effect("never gives a page first seen at a page of the browser's own, nor a pop-up whose opener frame is not named", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const run = (sessionId: string) =>
        browser.waitFor((command) =>
          command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === sessionId
        )
      const settingsPage = { type: "page", url: "chrome://settings/", browserContextId: "C1" }
      yield* run(yield* browser.attach("U8", undefined, true, settingsPage))
      yield* run(yield* browser.attach("Q6", undefined, true, blankPage("P1", null)))
      // The first commits to a web page's URL, its history holding the browser's page.
      yield* browser.commit("U8", "https://later.test/")
      yield* settled
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(attached, ["P1"])
      // Nor listed, which would judge it again at its web page's URL.
      const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(listed.map((info) => info.targetId), "U8")
      for (const targetId of ["U8", "Q6"]) {
        const refused = yield* client.call("Target.attachToTarget", { targetId, flatten: true })
        assert.include(refusalOf(refused).message, "not given", targetId)
      }
      // Nor the second once it commits: whose frame opened it is not shown, then or later. Not listed either, which
      // would judge it again at its web page's URL.
      yield* browser.commit("Q6", "https://later.test/")
      yield* settled
      yield* client.call("Browser.getVersion")
      const now = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(now, ["P1"])
      const after = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
      assert.notInclude(after.map((info) => info.targetId), "Q6")
    }))

  it.effect("gives a pop-up a frame of its opener page's own process opened, as the page's frame tree shows", () =>
    Effect.gen(function*() {
      // As the driver's own channel reads them: the frame tree of a page of the client's, its own frame and two more,
      // and the storage key of each frame's document, a pop-up's the one it took from the frame that opened it.
      const keys = new Map([
        ["SF1", "https://one.test/"],
        ["SF2", "chrome-extension://abc/"],
        ["Q12", "https://one.test/"],
        ["Q13", "https://one.test/"],
        ["Q14", "chrome-extension://abc/"],
        ["Q15", "chrome-extension://abc/"]
      ])
      const { browser, client, own } = yield* served((command): ReturnType<Answer> => {
        if (command.sessionId === undefined) return undefined
        const targetId = String(browser.channels().get(command.sessionId)?.targetId)
        if (command.method === "Storage.getStorageKey") {
          return { storageKey: keys.get(String(command.params["frameId"])) ?? "https://one.test/" }
        }
        if (command.method !== "Page.getFrameTree") return undefined
        const frame = { id: targetId }
        return {
          frameTree: keys.has(targetId)
            ? { frame }
            : { frame, childFrames: [{ frame: { id: "SF1" } }, { frame: { id: "SF2" } }] }
        }
      })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const opened = String(
        resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      )
      const run = (sessionId: string) =>
        browser.waitFor((command) =>
          command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === sessionId
        )
      // Opened by a frame in that tree, by one that is not, neither a target, by the first again though the pop-up's
      // own document took another storage key, as it would from a frame that has since changed document, and by a
      // frame of the tree whose key is the pop-up's but no web page's. The first is described first by discovery,
      // which cannot read the frame tree, and is judged again as it opens.
      yield* browser.emit("Target.targetCreated", {
        targetInfo: {
          targetId: "Q12",
          type: "page",
          url: "",
          title: "",
          attached: false,
          canAccessOpener: true,
          openerId: opened,
          openerFrameId: "SF1",
          browserContextId: "C1"
        }
      }, own)
      yield* client.call("Browser.getVersion")
      yield* run(yield* browser.attach("Q12", undefined, true, blankPage(opened, "SF1")))
      yield* run(yield* browser.attach("Q13", undefined, true, blankPage(opened, "SF9")))
      yield* run(yield* browser.attach("Q14", undefined, true, blankPage(opened, "SF1")))
      yield* run(yield* browser.attach("Q15", undefined, true, blankPage(opened, "SF2")))
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(attached, ["P1", opened, "Q12"])
    }))

  it.effect("lets a pop-up run once the client disconnects, though the read of its opener's frame tree is held still", () =>
    Effect.gen(function*() {
      const { browser, client, serving } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const opened = String(
        resultOf(yield* client.call("Target.createTarget", { url: "https://one.test/" }))["targetId"]
      )
      // The opener's renderer, busy, holds the read that decides whether the pop-up is the client's.
      const release = yield* browser.hold("Page.getFrameTree")
      const popUp = yield* browser.attach("Q12", undefined, true, blankPage(opened, "SF1"))
      yield* browser.waitFor((command) => command.method === "Page.getFrameTree")
      const runs = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === popUp
      yield* TestClock.adjust(Duration.sum(Connection.defaultTimeout, Duration.minutes(10)))
      yield* client.call("Browser.getVersion")
      assert.lengthOf(browser.receivedWhere(runs), 0, "held while the read waits")
      yield* client.disconnect
      yield* Fiber.join(serving)
      yield* browser.waitFor(runs)
      yield* release
    }))

  it.effect("holds a page for the client past a command's usual time, until the client lets it run", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      const driverChannel = [...browser.channels()].find(([, channel]) =>
        channel.targetId === targetId && channel.parent === undefined
      )?.[0]
      assert.isDefined(driverChannel)
      const resumed = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === driverChannel
      yield* TestClock.adjust(Duration.sum(Connection.defaultTimeout, Duration.minutes(10)))
      yield* client.call("Browser.getVersion")
      assert.lengthOf(browser.receivedWhere(resumed), 0, "held while the client sets the page up")
      assert.lengthOf(browser.receivedWhere((command) => command.method === "Target.closeTarget"), 0)
      yield* client.call("Runtime.runIfWaitingForDebugger", undefined, attached.sessionId)
      yield* browser.waitFor(resumed)
    }))

  it.effect("keeps a channel taken from the client observed until the browser closes it, so a long event ends nothing", () =>
    Effect.gen(function*() {
      const { browser, client, connection, serving } = yield* served(undefined, {
        connectionOptions: { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) }
      })
      const page = yield* attachToOwnPage(client)
      const release = yield* browser.hold("Target.detachFromTarget")
      yield* browser.commit("P1", "chrome://settings/")
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === page
      )
      // An event of it, and one too long to read, both on their way before the browser closes it.
      yield* browser.emit("Runtime.consoleAPICalled", { text: "short" }, page)
      yield* browser.emit("Runtime.consoleAPICalled", { text: "a".repeat(2 * checkedFrom) }, page)
      const answer = yield* connection.send("Target.getTargetInfo", { targetId: "P2" })
      assert.strictEqual(answer.targetInfo.targetId, "P2")
      // The client is still served, and told of neither.
      yield* settled
      assert.isUndefined(serving.pollUnsafe(), "the client is still served")
      assert.notProperty(yield* client.call("Browser.getVersion"), "error")
      assert.notInclude(
        client.seen().map((message) => message.method),
        "Runtime.consoleAPICalled"
      )
      // The browser closes it, which ends its observing.
      yield* release
    }))

  it.effect("is given a blob by the origin it carries, and no frame first seen at the empty page", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* attachToOwnPage(client)
      yield* client.call("Target.setDiscoverTargets", { discover: true })
      for (
        const [targetId, type, url, parentId] of [
          ["W1", "worker", "blob:https://one.test/1", "P1"],
          ["W2", "worker", "blob:chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/2", "P1"],
          ["W3", "page", "blob:null/3", undefined],
          ["F1", "iframe", "about:blank", "P1"],
          ["F2", "iframe", "about:blank", "U5"]
        ] as const
      ) {
        yield* browser.emit("Target.targetCreated", {
          targetInfo: {
            targetId,
            type,
            url,
            title: "",
            attached: false,
            canAccessOpener: false,
            ...(parentId === undefined ? {} : { parentId }),
            browserContextId: "C1"
          }
        }, own)
      }
      yield* client.call("Browser.getVersion")
      const told = client.events("Target.targetCreated").map((event) =>
        decodeTargetEvent(event.params).targetInfo.targetId
      )
      // Not `F1` either, though below the client's page: another frame may have navigated it to the empty page.
      assert.deepStrictEqual(told, ["P1", "W1"])
      // A frame at `about:srcdoc` below a page not the client's yet, given once that page is: a pop-up of the
      // client's page, first described before its opener is named.
      const described = (targetId: string, type: string, url: string, parentId?: string, openerId?: string) =>
        browser.emit("Target.targetInfoChanged", {
          targetInfo: {
            targetId,
            type,
            url,
            title: "",
            attached: false,
            canAccessOpener: false,
            ...(parentId === undefined ? {} : { parentId }),
            ...(openerId === undefined ? {} : { openerId, openerFrameId: openerId }),
            browserContextId: "C1"
          }
        }, own)
      yield* described("S3", "iframe", "about:srcdoc", "P9")
      yield* described("P9", "page", "https://nine.test/", undefined, "P1")
      yield* described("S3", "iframe", "about:srcdoc", "P9")
      // A frame the client has already stays its own at the empty page, as one navigating itself there.
      for (const url of ["https://frame.test/", "about:blank"]) {
        yield* browser.emit("Target.targetInfoChanged", {
          targetInfo: {
            targetId: "F3",
            type: "iframe",
            url,
            title: "",
            attached: false,
            canAccessOpener: false,
            parentId: "P1",
            browserContextId: "C1"
          }
        }, own)
      }
      yield* client.call("Browser.getVersion")
      const changed = client.events("Target.targetInfoChanged").map((event) =>
        decodeTargetEvent(event.params).targetInfo.targetId
      )
      assert.deepStrictEqual(changed, ["P9", "S3", "F3", "F3"])
    }))

  it.effect("tells it of no frame named after the channel it was attached below has closed", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const page = yield* attachToOwnPage(client)
      yield* browser.attach("X6", page, false, { type: "iframe", url: "", browserContextId: "C1" })
      // The page's channel reported closed before the frame's own.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: page }, own)
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: {
          targetId: "X6",
          type: "iframe",
          url: "https://example.org/",
          title: "",
          attached: true,
          canAccessOpener: false,
          browserContextId: "C1"
        }
      }, own)
      yield* client.call("Browser.getVersion")
      const attached = client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId)
      assert.deepStrictEqual(attached, ["P1"])
    }))

  it.effect("answers a message that is no command with the browser's codes", () =>
    Effect.gen(function*() {
      const { client } = yield* served()
      yield* client.write("not json")
      const unreadable = yield* client.until((message) => "error" in message)
      assert.strictEqual(refusalOf(unreadable).code, -32700)
      yield* client.write(JSON.stringify({ id: 9, params: [] }))
      const invalid = yield* client.until((message) => message.id === 9)
      assert.strictEqual(refusalOf(invalid).code, -32600)
      const unknown = yield* client.call("getVersion")
      assert.strictEqual(refusalOf(unknown).code, -32601)
    }))

  it.effect("closes its browser channel, and every channel below it, once the client disconnects", () =>
    Effect.gen(function*() {
      const { browser, client, own, serving } = yield* served()
      const page = yield* attachToOwnPage(client)
      yield* client.disconnect
      yield* Fiber.join(serving)
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.sessionId === undefined
        && command.params["sessionId"] === own
      )
      assert.isFalse(browser.channels().has(own))
      assert.isFalse(browser.channels().has(page))
    }))

  it.effect("ends once the browser connection does", () =>
    Effect.gen(function*() {
      const { browser, serving } = yield* served()
      yield* browser.close
      const ended = yield* Fiber.await(serving)
      assert.isTrue(ended._tag === "Failure")
    }))

  it.effect("gives a page no file by its path, lets no download choose where it goes, nor tells of one on its browser channel", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      const page = yield* attachToOwnPage(client)
      const files = yield* client.call("DOM.setFileInputFiles", { files: ["/etc/passwd"], nodeId: 1 }, page)
      assert.include(refusalOf(files).message, "no file of the machine by its path")
      const drop = { type: "drop", x: 1, y: 1, data: { items: [], files: ["/etc/passwd"], dragOperationsMask: 1 } }
      assert.include(refusalOf(yield* client.call("Input.dispatchDragEvent", drop, page)).message, "by its path")
      for (const method of ["DOM.setFileInputFiles", "Input.dispatchDragEvent"]) {
        assert.lengthOf(receivedOf(browser.received(), method), 0, method)
      }
      // One whose files are not a list, as the protocol has them, is refused too.
      const unread = { type: "drop", x: 1, y: 1, data: { items: [], files: "/etc/passwd", dragOperationsMask: 1 } }
      assert.strictEqual(refusalOf(yield* client.call("Input.dispatchDragEvent", unread, page)).code, -32602)
      // A drag that drops no file goes on.
      const dragged = { type: "dragEnter", x: 1, y: 1, data: { items: [], files: [], dragOperationsMask: 1 } }
      assert.notProperty(yield* client.call("Input.dispatchDragEvent", dragged, page), "error")
      yield* client.call("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: "/home/user/.ssh",
        eventsEnabled: true
      })
      yield* client.call("Page.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp" }, page)
      yield* client.call("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true })
      const set = browser.receivedWhere((command) => command.method.endsWith(".setDownloadBehavior"))
      // With the browser's events of downloads off, which would tell of every BrowserContext's.
      assert.deepStrictEqual(set.map((command) => command.params), [
        { behavior: "deny", eventsEnabled: false, browserContextId: "C1" },
        { behavior: "deny" },
        { behavior: "default", eventsEnabled: false, browserContextId: "C1" }
      ])
      // Nor is it told of one should the browser send it.
      yield* browser.emit("Browser.downloadWillBegin", {
        frameId: "P2",
        guid: "g",
        url: "https://example.com/a.csv",
        suggestedFilename: "a.csv"
      }, own)
      yield* browser.emit("Browser.downloadProgress", {
        guid: "g",
        totalBytes: 1,
        receivedBytes: 1,
        state: "completed"
      }, own)
      yield* client.call("Browser.getVersion")
      assert.deepStrictEqual(client.seen().filter((message) => message.method?.startsWith("Browser.download")), [])
    }))

  it.effect("refuses the commands of the screens every browser context shares", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      for (
        const [method, params] of [
          ["Emulation.getScreenInfos", {}],
          ["Emulation.addScreen", { left: 0, top: 0, width: 800, height: 600 }],
          ["Emulation.updateScreen", { screenId: "1", width: 1 }],
          ["Emulation.removeScreen", { screenId: "1" }],
          ["Emulation.setPrimaryScreen", { screenId: "1" }]
        ] as const
      ) {
        assert.strictEqual(refusalOf(yield* client.call(method, params, page)).code, -32000, method)
      }
      assert.lengthOf(browser.receivedWhere((command) => command.method.includes("Screen")), 0)
      // The page's own emulation goes on.
      assert.notProperty(
        yield* client.call("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" }, page),
        "error"
      )
    }))

  it.effect("reads a channel's id only where the Target domain takes one, as a screencast's frames are numbered", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      assert.notProperty(yield* client.call("Page.screencastFrameAck", { sessionId: 3 }, page), "error")
      assert.lengthOf(receivedOf(browser.received(), "Page.screencastFrameAck"), 1)
    }))

  it.effect("takes the stream of a resource it loaded, and refuses a stream named as anything but text", () =>
    Effect.gen(function*() {
      const { browser, client, serving } = yield* served((command) =>
        command.method === "Network.loadNetworkResource"
          ? { resource: { success: true, stream: "9" } }
          : undefined
      )
      const page = yield* attachToOwnPage(client)
      yield* client.call("Network.loadNetworkResource", { frameId: "P1", url: "https://a.test/", options: {} }, page)
      assert.notProperty(yield* client.call("IO.read", { handle: "9" }), "error")
      for (const handle of [9, { toString: 1 }, ["9"], null]) {
        assert.strictEqual(refusalOf(yield* client.call("IO.read", { handle })).code, -32602, JSON.stringify(handle))
      }
      assert.lengthOf(receivedOf(browser.received(), "IO.read"), 1)
      assert.isUndefined(serving.pollUnsafe())
    }))

  it.effect("describes the browser target as Playwright asks it to, which gives no target the client may reach", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const described = yield* client.call("Target.getTargetInfo")
      const { targetInfo } = decodeTargetEvent(resultOf(described))
      assert.strictEqual(targetInfo.targetId, "B")
      assert.include(
        refusalOf(yield* client.call("Target.attachToTarget", { targetId: "B", flatten: true })).message,
        "not given"
      )
      assert.lengthOf(browser.receivedWhere((command) => command.method === "Target.attachToTarget"), 0)
    }))

  it.effect("lets a page it holds run, and closes its channel, when the client turns auto-attach off as it attaches", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const release = yield* browser.hold("Target.attachToTarget")
      // Its answer waits for the client to be told of the page's attachment, which the browser holds.
      const opening = yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      const targetId = yield* attachingNewPage(browser, own)
      yield* client.call("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
      const driverChannel = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.targetId === targetId
        && browser.channels().get(command.sessionId)?.parent === undefined
      // The page runs though the client never let it, and the answer that opened it waits for no attachment.
      yield* browser.waitFor(driverChannel)
      assert.strictEqual(resultOf(yield* Fiber.join(opening))["targetId"], targetId)
      yield* release
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      assert.isFalse(attached.waitingForDebugger)
      yield* client.until((message) =>
        message.method === "Target.detachedFromTarget" && message.params?.["sessionId"] === attached.sessionId
      )
      assert.isFalse(browser.channels().has(attached.sessionId))
    }))

  it.effect("ends the client's connection alone once the browser sends it an event too long to read", () =>
    Effect.gen(function*() {
      const { browser, client, connection, serving } = yield* served(undefined, {
        connectionOptions: { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) }
      })
      const page = yield* attachToOwnPage(client)
      yield* browser.emit("Runtime.consoleAPICalled", { text: "a".repeat(2 * checkedFrom) }, page)
      const ended = yield* Effect.flip(Fiber.join(serving))
      assert.strictEqual(ended._tag, "ClientConnectionEnded")
      assert.include(ended._tag === "ClientConnectionEnded" ? ended.reason : "", "Runtime.consoleAPICalled")
      // The driver's connection goes on, for every other browser context.
      const { targetInfo } = yield* connection.send("Target.getTargetInfo", { targetId: "P2" })
      assert.strictEqual(targetInfo.browserContextId, "C2")
    }))

  it.effect("keeps an event too long to read on a channel of a client that went its own, until the browser closes the channel", () =>
    Effect.gen(function*() {
      const { browser, client, connection, own, serving } = yield* served(undefined, {
        connectionOptions: { maxMessageBytes: Connection.MessageBytes.make(checkedFrom) }
      })
      const page = yield* attachToOwnPage(client)
      // The browser has not closed the client's browser channel yet as the client goes.
      const release = yield* browser.hold("Target.detachFromTarget")
      yield* client.disconnect
      yield* Fiber.join(serving)
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === own
      )
      yield* browser.emit("Runtime.consoleAPICalled", { text: "a".repeat(2 * checkedFrom) }, page)
      const { targetInfo } = yield* connection.send("Target.getTargetInfo", { targetId: "P2" })
      assert.strictEqual(targetInfo.browserContextId, "C2")
      yield* release
    }))

  it.effect("ends the client's connection alone once its send throws, and the driver's connection goes on", () =>
    Effect.gen(function*() {
      const { client, connection, serving } = yield* served(undefined, {
        client: (given) => ({
          messages: given.messages,
          send: () => {
            throw new Error("the socket is gone")
          }
        })
      })
      yield* client.write(JSON.stringify({ id: 1, method: "Browser.getVersion" }))
      const ended = yield* Effect.flip(Fiber.join(serving))
      assert.strictEqual(ended._tag, "ClientConnectionEnded")
      assert.include(ended._tag === "ClientConnectionEnded" ? ended.reason : "", "could not take a message")
      const version = yield* connection.send("Browser.getVersion")
      assert.strictEqual(version.product, "Chrome/156.0.0.0")
    }))

  it.effect("reads nothing of the clipboard, which every browser context shares", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      const page = yield* attachToOwnPage(client)
      for (
        const [method, params, channel] of [
          ["Browser.grantPermissions", { permissions: ["geolocation", "clipboardReadWrite"] }, undefined],
          ["Browser.grantPermissions", { permissions: ["clipboardSanitizedWrite"] }, page],
          ["Browser.setPermission", { permission: { name: "clipboard-read" }, setting: "granted" }, undefined],
          ["Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 2, key: "v", code: "KeyV" }, page],
          ["Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 4, windowsVirtualKeyCode: 86 }, page],
          ["Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 8, key: "Insert" }, page],
          ["Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Paste", code: "Paste" }, page],
          ["Input.dispatchKeyEvent", { type: "keyDown", key: "a", commands: ["selectAll", "paste"] }, page],
          ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "middle", clickCount: 1 }, page],
          ["Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "middle", clickCount: 1 }, page],
          ["Input.emulateTouchFromMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "middle" }, page]
        ] as const
      ) {
        const refusal = refusalOf(yield* client.call(method, params, channel))
        assert.include(refusal.message, "clipboard", method)
      }
      // Control and V, and Shift and Insert, as one code with the modifiers above the key's byte: no key code.
      for (const code of [(2 << 16) | 86, (1 << 16) | 45]) {
        const refusal = refusalOf(
          yield* client.call("Input.dispatchKeyEvent", { type: "rawKeyDown", windowsVirtualKeyCode: code }, page)
        )
        assert.strictEqual(refusal.code, -32602)
        assert.include(refusal.message, "one byte")
      }
      assert.lengthOf(
        browser.receivedWhere((command) =>
          [
            "Browser.grantPermissions",
            "Browser.setPermission",
            "Input.dispatchKeyEvent",
            "Input.dispatchMouseEvent",
            "Input.emulateTouchFromMouseEvent"
          ].includes(command.method)
        ),
        0
      )
      // Typing, a copy and other permissions go on.
      for (
        const [method, params, channel] of [
          ["Browser.grantPermissions", { permissions: ["durableStorage"] }, undefined],
          ["Input.dispatchKeyEvent", { type: "keyDown", key: "v", text: "v" }, page],
          ["Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 2, key: "c", code: "KeyC" }, page],
          ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 }, page],
          ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2, button: "middle" }, page]
        ] as const
      ) {
        assert.notProperty(yield* client.call(method, params, channel), "error", method)
      }
    }))

  it.effect("attaches a page again when the client turns auto-attach back on before its last attachment has ended", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      // The client's one page, which auto-attach then lists alone.
      yield* client.call("Target.getTargets")
      yield* client.call("Target.closeTarget", { targetId: "P1" })
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const release = yield* browser.hold("Target.attachToTarget")
      // Its answer waits for the client to be told of the page's attachment, which the browser holds.
      yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      const targetId = yield* attachingNewPage(browser, own)
      yield* client.call("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
      // Turned on again before the browser has attached the page for the first time, and listing it meanwhile.
      const listed = browser.receivedWhere((command) => command.method === "Target.getTargets").length
      const turningOn = yield* Effect.forkChild(
        client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      )
      yield* browser.waitFor(() =>
        browser.receivedWhere((command) => command.method === "Target.getTargets").length > listed
      )
      yield* settled
      yield* release
      yield* Fiber.join(turningOn)
      // The first attachment's channel is closed, since auto-attach was off as it opened.
      const first = attachedOf(client.events("Target.attachedToTarget")[0])
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === first.sessionId
      )
      yield* client.call("Browser.getVersion")
      // And the page is attached again, once.
      const toPage = [...browser.channels()].filter(([, channel]) =>
        channel.targetId === targetId && channel.parent === own
      )
      assert.lengthOf(toPage, 1)
      assert.notStrictEqual(toPage[0]?.[0], first.sessionId)
    }))

  it.effect("closes only the channel its auto-attach opened as it turns off, not one the client opened itself", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      // The client's one page, so that the auto-attach it turns on attaches that page first.
      yield* client.call("Target.getTargets")
      yield* client.call("Target.closeTarget", { targetId: "P1" })
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = String(resultOf(made)["targetId"])
      const release = yield* browser.hold("Target.attachToTarget")
      // The client attaches to the page itself, then turns auto-attach on, which attaches the page once that ends.
      const attachingItself = yield* Effect.forkChild(client.call("Target.attachToTarget", { targetId, flatten: true }))
      yield* browser.waitFor((command) =>
        command.method === "Target.attachToTarget" && command.sessionId === own &&
        command.params["targetId"] === targetId
      )
      const turningOn = yield* Effect.forkChild(
        client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      )
      // Auto-attach lists the page, and attaches it only once the client's own attachment has ended.
      yield* browser.waitFor((command) => command.method === "Target.getTargets" && command.sessionId === own)
      yield* settled
      const attachments = browser.receivedWhere((command) =>
        command.method === "Target.attachToTarget" && command.params["targetId"] === targetId
      )
      assert.lengthOf(attachments, 1, "auto-attach waits for the client's own attachment to end")
      yield* release
      const itself = String(resultOf(yield* Fiber.join(attachingItself))["sessionId"])
      yield* Fiber.join(turningOn)
      yield* client.call("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
      const toPage = [...browser.channels()].filter(([, channel]) =>
        channel.targetId === targetId && channel.parent === own
      ).map(([sessionId]) => sessionId)
      assert.deepStrictEqual(toPage, [itself])
    }))

  it.effect("lets a page it is setting up for the client run, rather than close it, once the client goes", () =>
    Effect.gen(function*() {
      const { browser, client, own, serving } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const release = yield* browser.hold("Target.attachToTarget")
      // Its answer waits for the client to be told of the page's attachment, which the browser holds.
      yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      const targetId = yield* attachingNewPage(browser, own)
      // The client goes while the browser has not attached the page for it yet.
      yield* client.disconnect
      yield* Fiber.join(serving)
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.targetId === targetId
        && browser.channels().get(command.sessionId)?.parent === undefined
      )
      assert.lengthOf(browser.receivedWhere((command) => command.method === "Target.closeTarget"), 0)
      yield* release
    }))

  it.effect("ends the client's connection alone when its send throws what throws as it is read", () =>
    Effect.gen(function*() {
      const { client, connection, serving } = yield* served(undefined, {
        client: (given) => ({
          messages: given.messages,
          send: () => {
            throw Object.defineProperty(new Error(), "message", {
              get: () => {
                throw new Error("unreadable")
              }
            })
          }
        })
      })
      yield* client.write(JSON.stringify({ id: 1, method: "Browser.getVersion" }))
      const ended = yield* Effect.flip(Fiber.join(serving))
      assert.strictEqual(ended._tag, "ClientConnectionEnded")
      const { targetInfo } = yield* connection.send("Target.getTargetInfo", { targetId: "P2" })
      assert.strictEqual(targetInfo.browserContextId, "C2")
    }))

  it.effect("sends the client nothing more once it is served no more, though its channels are not yet closed", () =>
    Effect.gen(function*() {
      const { browser, client, connection, own, serving } = yield* served()
      const page = yield* attachToOwnPage(client)
      const release = yield* browser.hold("Target.detachFromTarget")
      yield* client.disconnect
      yield* Fiber.join(serving)
      yield* browser.waitFor((command) =>
        command.method === "Target.detachFromTarget" && command.params["sessionId"] === own
      )
      yield* browser.emit("Page.loadEventFired", { timestamp: 0 }, page)
      // Read once the driver has read the event, which comes before this answer.
      yield* connection.send("Browser.getVersion")
      assert.lengthOf(client.events("Page.loadEventFired"), 0)
      yield* release
    }))

  it.effect("lets a page it holds run, unheld for the client, once the client's auto-attach no longer takes pages", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const release = yield* browser.hold("Target.attachToTarget")
      // Its answer waits for the client to be told of the page's attachment, which the browser holds.
      yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      const targetId = yield* attachingNewPage(browser, own)
      yield* client.call("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page", exclude: true }, {}]
      })
      // The page runs without the client.
      yield* browser.waitFor((command) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.targetId === targetId
        && browser.channels().get(command.sessionId)?.parent === undefined
      )
      yield* release
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      assert.isFalse(attached.waitingForDebugger)
      yield* client.until((message) =>
        message.method === "Target.detachedFromTarget" && message.params?.["sessionId"] === attached.sessionId
      )
      assert.isFalse(browser.channels().has(attached.sessionId))
    }))

  it.effect("tells the client a page it no longer waits for runs, once its auto-attach stops waiting as it attaches", () =>
    Effect.gen(function*() {
      const { browser, client, own } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const release = yield* browser.hold("Target.attachToTarget")
      // Its answer waits for the client to be told of the page's attachment, which the browser holds.
      yield* Effect.forkChild(client.call("Target.createTarget", { url: "about:blank" }))
      const targetId = yield* attachingNewPage(browser, own)
      // It attaches the pages open meanwhile too, which the browser holds still, so the answer comes after; it has
      // taken the change once it lists them.
      const listed = browser.receivedWhere((command) => command.method === "Target.getTargets").length
      const stopsWaiting = yield* Effect.forkChild(
        client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      )
      yield* browser.waitFor(() =>
        browser.receivedWhere((command) => command.method === "Target.getTargets").length > listed
      )
      yield* release
      yield* Fiber.join(stopsWaiting)
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      assert.isFalse(attached.waitingForDebugger)
      // Its channel stays: auto-attach still takes pages.
      assert.isTrue(browser.channels().has(attached.sessionId))
    }))

  it.effect("keeps a page it told the client waits held when the client stops waiting, until the client lets it run", () =>
    Effect.gen(function*() {
      const { browser, client } = yield* served()
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      const made = yield* client.call("Target.createTarget", { url: "about:blank" })
      const targetId = resultOf(made)["targetId"]
      const attached = attachedOf(
        yield* client.until((message) =>
          message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
        )
      )
      assert.isTrue(attached.waitingForDebugger)
      yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
      const resumed = (command: Received) =>
        command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined
        && browser.channels().get(command.sessionId)?.targetId === targetId
        && browser.channels().get(command.sessionId)?.parent === undefined
      yield* client.call("Browser.getVersion")
      assert.lengthOf(browser.receivedWhere(resumed), 0, "held still, as the client was told")
      yield* client.call("Runtime.runIfWaitingForDebugger", undefined, attached.sessionId)
      yield* browser.waitFor(resumed)
    }))

  // The fragments ids are made of: those that would reach a file or another folder if an id were used in a path,
  // and the ids the browser gave, which an id must be the whole of to be taken.
  const Fragment = Schema.Union([
    Schema.Literals(["..", "%2e%2e", "%2E%2E", "/", "\\", "\u0000", "%00", "%2f", ".", "P1", "C1", "S1", "C2", "P2"]),
    Schema.String
  ])
  const Id = Schema.Array(Fragment).check(Schema.isMinLength(1), Schema.isMaxLength(6))

  it.effect.prop(
    "refuses every id it was not given, a target's, a browser context's or a channel's, and sends nothing of it on",
    [Id, Schema.Literals(["targetId", "browserContextId", "sessionId"])],
    ([fragments, field]) =>
      Effect.gen(function*() {
        const id = fragments.join("")
        const given = { targetId: "P1", browserContextId: "C1", sessionId: undefined }[field]
        if (id === given) return
        const { browser, client } = yield* served()
        const method = field === "sessionId" ? "Target.detachFromTarget" : "Target.getTargetInfo"
        const answer = yield* client.call(method, { [field]: id })
        assert.property(answer, "error")
        const onChannel = yield* client.call("Runtime.evaluate", { expression: "1" }, id)
        assert.strictEqual(refusalOf(onChannel).code, -32001)
        assert.lengthOf(browser.receivedWhere((command) => Object.values(command.params).includes(id)), 0)
        assert.lengthOf(browser.receivedWhere((command) => command.sessionId === id), 0)
      }).pipe(Effect.scoped),
    { timeout: 30_000, arbitrary: { runs: 60 } }
  )
})

describe("ConfinedClient.opensAllowed", () => {
  it("takes web pages, data, a web page's blobs and the empty page, and no file nor page of the browser's own", () => {
    for (
      const url of [
        "https://a.test/",
        "HTTP://A.TEST",
        "data:,a",
        "blob:https://a.test/x",
        "about:blank",
        "about:blank#a",
        ""
      ]
    ) {
      assert.isTrue(ConfinedClient.opensAllowed(url), url)
    }
    for (
      const url of [
        "file:///etc/passwd",
        "FILE:///etc/passwd",
        "chrome://settings",
        " chrome://settings",
        "CHROME://settings",
        "about:settings",
        "about:srcdoc",
        "devtools://devtools",
        "chrome-extension://abc/",
        "view-source:https://a.test/",
        "filesystem:https://a.test/temporary/a",
        "javascript:1",
        "a.test",
        "blob:chrome-extension://abc/x",
        "blob:null/x"
      ]
    ) {
      assert.isFalse(ConfinedClient.opensAllowed(url), url)
    }
  })
})
