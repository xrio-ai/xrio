// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-ai/driver"
import { Effect } from "effect"
import { launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"

/** The features of the omnibox's two WebUI popups, which the driver turns off. */
const popupFeatures = new Set(["WebUIOmniboxPopup", "WebUIOmniboxAimPopup"])

/** The driver's request settings with the omnibox's WebUI popups on, as in Chrome. */
const withPopups: Browser.RequestSettings = {
  ...Browser.requestSettings,
  disabledFeatures: Browser.requestSettings.disabledFeatures.filter((feature) => !popupFeatures.has(feature))
}

/**
 * Whether the browser is an ASan build. With the popups on, a browser closed
 * soon after launch, as the control's is, can have the popups' renderer stop
 * on an assertion while it still reads their resources, and ASan slows their
 * load enough for that to happen; one such stop fails the whole ASan run.
 * Every browser of earlier DCHECK runs, whose stderr CI checks for fatal
 * lines, loaded the popups, and none stopped on it.
 */
const asan = process.env["XRIO_BROWSER_VARIANT"] === "asan"

/**
 * The pages of Chrome's own UI that the browser's windows have loaded, with
 * the BrowserContext of each: DevTools lists them as `browser_ui` targets.
 */
const browserUi = Effect.fn("OmniboxPopup.browserUi")(function*(connection: Connection.Connection) {
  const { targetInfos } = yield* connection.send("Target.getTargets", { filter: [{ type: "browser_ui" }] })
  return targetInfos.map(({ browserContextId, url }) => ({ browserContextId, url }))
})

/**
 * Starts a browser with `settings`, opens a page in a BrowserContext of its
 * own, in a window of its own as a Session's page is, and lists the pages of
 * Chrome's UI then loaded, with that BrowserContext's id. A window creates
 * its omnibox popups as it opens, before `Target.createTarget` answers.
 */
const windowsOpened = Effect.fn("OmniboxPopup.windowsOpened")(function*(settings: Browser.RequestSettings) {
  const connection = yield* launch([], undefined, {}, settings)
  const browserContext = yield* BrowserContext.make(connection)
  yield* Page.open(browserContext)
  return { browserContextId: browserContext.id, loaded: yield* browserUi(connection) }
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Omnibox popups", (it) => {
  it.effect("with the driver's settings, no window loads a page of Chrome's UI", () =>
    Effect.gen(function*() {
      const { loaded } = yield* windowsOpened(Browser.requestSettings)
      assert.deepStrictEqual(loaded, [])
    }).pipe(Effect.scoped))

  it.effect.skipIf(asan)(
    "with the popups on, as in Chrome, the regular window and a BrowserContext's each load them",
    () =>
      Effect.gen(function*() {
        const { browserContextId, loaded } = yield* windowsOpened(withPopups)
        const popups = (inBrowserContext: boolean) =>
          loaded
            .filter((target) => (target.browserContextId === browserContextId) === inBrowserContext)
            .map(({ url }) => url)
            .toSorted()
        // The suggestion popup alone: Chrome loads its AI Mode popup only once
        // the profile is eligible for AI Mode, which a new profile is not.
        const expected = ["chrome://omnibox-popup.top-chrome/"]
        assert.deepStrictEqual(popups(false), expected, "the regular window")
        assert.deepStrictEqual(popups(true), expected, "the BrowserContext's window")
      }).pipe(Effect.scoped)
  )
})
