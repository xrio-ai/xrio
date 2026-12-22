// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, type Connection, Page } from "@xrio-ai/driver"
import { Effect, FileSystem, Option } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { browserEventBound, closeBrowser, launch, launchScreen } from "./Launch.ts"
import { attributeOf } from "./Report.ts"
import { listen } from "./Server.ts"
import { onLinux } from "./Skips.ts"

/**
 * The programs Chromium on Linux runs for an address it hands to the
 * system: `xdg-settings` to ask which program handles the scheme, which an
 * address an administrator's allowlist names skips, then `xdg-email` for
 * `mailto:` and `xdg-open` for any other. Stand-ins of the
 * same names go first on the browser's `PATH`. Each records that it ran;
 * `xdg-settings` answers as a desktop with a handler for every scheme does,
 * so that nothing but the browser's own decision stops the hand-off.
 */
const programs = ["xdg-open", "xdg-email", "xdg-mime", "gio", "gnome-open", "kde-open", "kde-open5", "exo-open"]

const standIns = Effect.fn("ExternalProtocols.standIns")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const calls = `${directory}/calls.log`
  yield* fileSystem.writeFileString(calls, "")
  const record = (name: string) => `echo "${name} $*" >> '${calls}'\n`
  const write = (name: string, body: string) =>
    fileSystem.writeFileString(`${directory}/${name}`, `#!/bin/sh\n${record(name)}${body}exit 0\n`).pipe(
      Effect.andThen(fileSystem.chmod(`${directory}/${name}`, 0o755))
    )
  yield* write("xdg-settings", `case "$1" in check) echo no ;; get) echo mail-reader.desktop ;; esac\n`)
  yield* Effect.forEach(programs, (name) => write(name, ""))
  return { path: `${directory}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, calls }
})

/**
 * A page that sends itself to the address in its query: at once from its
 * own script when the query names `script`, otherwise when its first button
 * is clicked; either way it then marks `#report` with `data-tried`. Its
 * second button opens the address in a new window and, a second later,
 * writes whether that window has closed to `#report`'s `data-closed`. Its
 * third button marks `#report` with `data-clicked`, so a case can tell
 * whether the tab still takes input.
 */
const fixture = Effect.fn("ExternalProtocols.fixture")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
      <button id="go" style="position:fixed;left:20px;top:20px;width:200px;height:80px">Go</button>
      <button id="open" style="position:fixed;left:20px;top:120px;width:200px;height:80px">Open</button>
      <button id="mark" style="position:fixed;left:20px;top:220px;width:200px;height:80px">Mark</button>
      <pre id="report"></pre><script>
        const query = new URLSearchParams(location.search);
        const address = query.get('address');
        const report = document.querySelector('#report');
        const go = () => {
          location.href = address;
          report.setAttribute('data-tried', 'true');
        };
        document.querySelector('#go').onclick = go;
        document.querySelector('#mark').onclick = () => report.setAttribute('data-clicked', 'true');
        document.querySelector('#open').onclick = () => {
          const opened = window.open(address);
          setTimeout(() => {
            report.setAttribute('data-closed', String(opened === null ? null : opened.closed));
          }, 1000);
        };
        if (query.has('script')) addEventListener('load', go);
      </script>`)
  })
  return `http://127.0.0.1:${yield* listen(server)}`
})

/** How many addresses the browser has been asked to hand to the system, as its own count of them has it. */
const requests = Effect.fn("ExternalProtocols.requests")(function*(connection: Connection.Connection) {
  const name = "BrowserDialogs.ExternalProtocol.Scheme"
  const { histograms } = yield* connection.send("Browser.getHistograms", { query: name, delta: false })
  return histograms.find((value) => value.name === name)?.count ?? 0
})

/** Activates `page` and clicks it at (80, `y`): the first button at 60, the second at 160, the third at 260. */
const click = Effect.fn("ExternalProtocols.click")(
  function*(connection: Connection.Connection, page: Page.Page, y: number) {
    yield* connection.send("Target.activateTarget", { targetId: page.targetId })
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      yield* page.send("Input.dispatchMouseEvent", { type, x: 80, y, button: "left", clickCount: 1 })
    }
  }
)

const mail = "mailto:someone@example.com"
const unknown = "example-app:open?item=1"

interface Attempt {
  readonly address: string
  readonly how: "script" | "click" | "new window"
  readonly where: "Session" | "regular"
  readonly headless: boolean
  /** For a regular profile: the scheme its person chose to always open from the page's origin. */
  readonly remembered?: string
  /** For a regular profile: the patterns of `URLAllowlist`, which the browser launches without asking. */
  readonly allowlisted?: ReadonlyArray<string>
  /**
   * What shows the try ran: the browser's count of addresses it was asked
   * to hand to the system, by default; or the page's own mark, for a scheme
   * the page itself may refuse before the browser is asked.
   */
  readonly ran?: "browser" | "page"
}

/**
 * Starts the browser with the stand-ins first on its `PATH`, opens the
 * page, tries `attempt.address` the way it names, waits until the try has
 * run, as `attempt.ran` says, and returns the stand-ins' record and the
 * page.
 */
const attempt = Effect.fn("ExternalProtocols.attempt")(function*(options: Attempt) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-protocols-" })
  const { path, calls } = yield* standIns(directory)
  const origin = yield* fixture()
  let userDataDir: string | undefined
  if (options.remembered !== undefined || options.allowlisted !== undefined) {
    userDataDir = `${directory}/user-data`
    yield* fileSystem.makeDirectory(`${userDataDir}/Default`, { recursive: true })
    yield* fileSystem.writeFileString(
      `${userDataDir}/Default/Preferences`,
      JSON.stringify({
        // As Chromium writes it when a person ticks "Always allow" on the
        // prompt for this origin and scheme.
        ...(options.remembered === undefined ? {} : {
          protocol_handler: { allowed_origin_protocol_pairs: { [origin]: { [options.remembered]: true } } }
        }),
        // The preference an administrator's `URLAllowlist` sets, which
        // Chromium on Linux honors from the profile as from the policy.
        ...(options.allowlisted === undefined ? {} : { policy: { url_allowlist: options.allowlisted } })
      })
    )
  }
  const display = options.headless
    ? undefined
    : yield* Browser.virtualDisplay(launchScreen, directory, Browser.environmentFrom(process.env))
  const browser = yield* launch(
    display?.switches ?? [],
    userDataDir,
    { ...display?.environment, PATH: path },
    Browser.requestSettings,
    process.env["XRIO_BROWSER_PATH"],
    options.headless
  )
  const url = `${origin}/?address=${encodeURIComponent(options.address)}${options.how === "script" ? "&script" : ""}`
  const page = options.where === "Session" ? yield* openSessionPage(browser, url) : yield* openRegularPage(browser, url)
  // The try ran: without that, an empty record would show nothing.
  const asked = options.ran === "page"
    ? attributeOf(page, { attribute: "data-tried" }).pipe(Effect.asVoid)
    : Effect.gen(function*() {
      while ((yield* requests(browser)) === 0) yield* Effect.sleep("20 millis")
    })
  if (options.how === "script") {
    yield* asked.pipe(Effect.timeout(browserEventBound))
  } else {
    // A page with a window drops input until its first frame is shown, which
    // its load does not wait for: the click is sent again each second until
    // the try has run.
    yield* Effect.gen(function*() {
      while (true) {
        yield* click(browser, page, options.how === "click" ? 60 : 160)
        if (Option.isSome(yield* asked.pipe(Effect.timeoutOption("1 second")))) return
      }
    }).pipe(Effect.timeout(browserEventBound))
  }
  // Asking the system starts a program within milliseconds; a second leaves room for a loaded runner.
  yield* Effect.sleep("1 second")
  return { browser, page, calls: yield* fileSystem.readFileString(calls), asked: yield* requests(browser) }
})

/**
 * Requires that the tab still takes a click: a prompt left standing would
 * make it ignore every input event, the driver's included.
 */
const takesAClick = Effect.fn("ExternalProtocols.takesAClick")(
  function*(browser: Connection.Connection, page: Page.Page) {
    yield* Effect.gen(function*() {
      while (true) {
        yield* click(browser, page, 260)
        if (
          Option.isSome(yield* attributeOf(page, { attribute: "data-clicked" }).pipe(Effect.timeoutOption("1 second")))
        ) {
          return
        }
      }
    }).pipe(Effect.timeout(browserEventBound))
  }
)

layer(NodeServices.layer, { excludeTestServices: true })("Addresses for another program", (it) => {
  // A page's address of a scheme the browser does not load itself, and does
  // not refuse outright, would go to a program of the system, unless the
  // system named the browser itself as the scheme's program: with no prompt
  // when the scheme is allowed, by default as `mailto:` is, by policy or by a
  // remembered choice, or when an administrator's allowlist names the
  // address; otherwise after a prompt that no person is there to answer and
  // that keeps the tab from taking input while it stands. The browser now
  // starts no program and shows no prompt, whatever started the request.
  for (const headless of [true, false]) {
    for (const where of ["Session", "regular"] as const) {
      for (const [address, what] of [[mail, "a mail address"], [unknown, "an unknown scheme's address"]] as const) {
        for (const how of ["script", "click"] as const) {
          const from = how === "script" ? "the page's own script" : "a click"
          it.effect.skipIf(!onLinux)(
            `${what} from ${from} reaches no program and leaves the tab taking clicks, in a ${where} page, ${
              headless ? "headless" : "with a window"
            }`,
            () =>
              Effect.gen(function*() {
                const { browser, page, calls } = yield* attempt({ address, how, where, headless })
                assert.strictEqual(calls, "")
                yield* takesAClick(browser, page)
                yield* closeBrowser(browser)
              }).pipe(Effect.scoped)
          )
        }
      }
    }
  }

  // The schemes a build of Chromium opens itself, by its brand: one the page
  // refuses before the browser is asked, and one it hands to the browser. Neither
  // reaches a program whichever this build registers.
  for (const scheme of ["google-chrome", "chromium"] as const) {
    for (const how of ["script", "click"] as const) {
      it.effect.skipIf(!onLinux)(
        `a ${scheme}: address from ${
          how === "script" ? "the page's own script" : "a click"
        } reaches no program and leaves the tab taking clicks, in a Session page`,
        () =>
          Effect.gen(function*() {
            const { browser, page, calls } = yield* attempt({
              address: `${scheme}://example.com/`,
              how,
              where: "Session",
              headless: true,
              ran: "page"
            })
            assert.strictEqual(calls, "")
            yield* takesAClick(browser, page)
            yield* closeBrowser(browser)
          }).pipe(Effect.scoped)
      )
    }
  }

  // An address the administrator's `URLAllowlist` names goes straight to the
  // launch, without the browser's decision, so the browser's count of
  // requests stays at none, and the page's own mark shows the try ran.
  for (const how of ["script", "click"] as const) {
    it.effect.skipIf(!onLinux)(
      `an address the administrator's allowlist names, from ${
        how === "script" ? "the page's own script" : "a click"
      }, reaches no program and leaves the tab taking clicks`,
      () =>
        Effect.gen(function*() {
          const { browser, page, calls, asked } = yield* attempt({
            address: unknown,
            how,
            where: "regular",
            headless: true,
            allowlisted: ["example-app:*"],
            ran: "page"
          })
          assert.strictEqual(asked, 0)
          assert.strictEqual(calls, "")
          yield* takesAClick(browser, page)
          yield* closeBrowser(browser)
        }).pipe(Effect.scoped)
    )
  }

  // A choice a person made to always open the scheme from the page's origin
  // is refused as well: nobody is there to have made it for this page.
  for (const how of ["script", "click"] as const) {
    it.effect.skipIf(!onLinux)(
      `an address the profile always opens from the page's origin, from ${
        how === "script" ? "the page's own script" : "a click"
      }, reaches no program`,
      () =>
        Effect.gen(function*() {
          const { browser, calls } = yield* attempt({
            address: unknown,
            how,
            where: "regular",
            headless: true,
            remembered: "example-app"
          })
          assert.strictEqual(calls, "")
          yield* closeBrowser(browser)
        }).pipe(Effect.scoped)
    )
  }

  // A new window opened for the address ends as it did before: closed after
  // a mail address, as after a launch, and open after an unknown scheme's.
  // The cases read it a second after the window opened.
  for (const [address, closed] of [[mail, "true"], [unknown, "false"]] as const) {
    it.effect.skipIf(!onLinux)(
      `a new window opened for ${address === mail ? "a mail address" : "an unknown scheme's address"} reads ${
        closed === "true" ? "closed" : "open"
      }, and no program starts`,
      () =>
        Effect.gen(function*() {
          const { browser, page, calls } = yield* attempt({
            address,
            how: "new window",
            where: "Session",
            headless: true
          })
          assert.strictEqual(yield* attributeOf(page, { attribute: "data-closed" }), closed)
          assert.strictEqual(calls, "")
          yield* closeBrowser(browser)
        }).pipe(Effect.scoped)
    )
  }
})
