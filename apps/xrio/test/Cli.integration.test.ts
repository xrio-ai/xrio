// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { layOut, pdfOf } from "@xrio-ai/content/test/Pdfs"
import { Browser, BrowserContext } from "@xrio-ai/driver"
import { Cost, Playbook, Site, Storage } from "@xrio-ai/engine"
import { macosOnLinux } from "@xrio-ai/engine/test/OsRefusals"
import { listOf, serveReleases } from "@xrio-ai/engine/test/ReleaseServer"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import { createServer } from "node:http"
import { ErrorBody, FetchData, FetchResponse, FetchUrlsResponse } from "xrio-contract"
import { exitCodes } from "../src/ExitCode.ts"
import { refusedPageEnd, refusedPageStart } from "../src/Output.ts"
import { xrio } from "./Xrio.ts"

// The browser to test, usually a build of Xrio Browser,
// and DB-IP Lite City, as packages/engine/tools/fetch-location-database.sh saves it.
const executablePath = process.env["XRIO_BROWSER_PATH"]
const locationDatabase = process.env["XRIO_LOCATION_DATABASE"]

// Whether a headed browser's windows stay out of sight here, as the Engine reads it: on Linux, with Xvfb on the PATH.
const headedOutOfSight = await Effect.runPromise(
  Browser.virtualDisplayAvailable(Browser.environmentFrom(process.env)).pipe(Effect.provide(NodeServices.layer))
)

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

// A PDF of one line, which the browser would save as a file under this type.
const savedPdf = Buffer.from(pdfOf({ title: "Rivers", pages: layOut([{ heading: 1, text: "Rivers of Europe" }]) }))

const pages: Readonly<Record<string, readonly [status: number, type: string, body: string | Buffer]>> = {
  "/trace": [200, "text/plain", "ip=93.184.216.34\nloc=de\n"],
  "/article": [200, "text/html", `<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>${paragraph}</p>`],
  "/refused": [403, "text/html", "<!DOCTYPE html><h1>Access denied</h1>"],
  "/saved.pdf": [200, "application/octet-stream", savedPdf],
  "/refused.pdf": [403, "application/octet-stream", savedPdf],
  "/tall": [
    200,
    "text/html",
    `<!DOCTYPE html><title>Tall</title><style>body { margin: 0 } h1 { position: absolute; top: 0; margin: 0 }</style>`
    + `<h1>Tall</h1><div style="height: 3000px"><p style="position: absolute; top: 40px">${paragraph}</p></div>`
  ],
  // A button a click on its button adds, and a paragraph a click on that one adds, written in parts so that its HTML
  // holds it only then: the second click needs the first.
  "/acting": [
    200,
    "text/html",
    `<!DOCTYPE html><title>Acting</title><h1>Acting</h1><p>${paragraph}</p><button id="show" onclick="const more = document.createElement('button'); more.id = 'more'; more.textContent = 'More'; more.onclick = () => { const shown = document.createElement('p'); shown.textContent = 'Shown after ' + 'two clicks'; document.body.append(shown) }; document.body.append(more)">Show</button>`
  ],
  // Room to scroll, and a paragraph that says how far the wheel has turned down in all, once it has turned.
  "/wheel": [
    200,
    "text/html",
    `<!DOCTYPE html><title>Wheel</title><h1>Wheel</h1><p>${paragraph}</p><p id="turned"></p><div style="height: 5000px"></div><script>let turned = 0; addEventListener("wheel", (event) => { turned += event.deltaY; document.getElementById("turned").textContent = "Wheel turned: " + turned + " px" }, true)</script>`
  ],
  // A paragraph its script adds well after the page's default wait, written in parts so that its HTML holds it only then.
  "/late": [
    200,
    "text/html",
    `<!DOCTYPE html><title>Late</title><h1>Waiting</h1><p>${paragraph}</p><script>addEventListener("load", () => setTimeout(() => { const late = document.createElement("p"); late.textContent = "Late " + "paragraph"; document.body.append(late) }, 1500))</script>`
  ]
}

/**
 * A local site serving `pages`; `/arrival`, which says what referer its
 * request sent; and `/never`, which never answers, until the scope closes.
 */
const site = Effect.acquireRelease(
  Effect.callback<{ readonly origin: string; readonly close: () => void }>((resume) => {
    const server = createServer((req, res) => {
      // Never answered, so that a fetch of it runs out of time.
      if (req.url === "/never") return
      if (req.url === "/arrival") {
        const sent = req.headers.referer === undefined ? "no referer" : `the referer ${req.headers.referer}`
        res.writeHead(200, { "content-type": "text/html" })
        res.end(`<!DOCTYPE html><title>Arrival</title><h1>Arrival</h1><p>Its request sent ${sent}.</p>`)
        return
      }
      const [status, type, body] = pages[req.url ?? ""] ?? [404, "text/plain", "not found"]
      res.writeHead(status, { "content-type": type })
      res.end(body)
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = address !== null && typeof address === "object" ? address.port : 0
      resume(Effect.succeed({
        origin: `http://127.0.0.1:${port}`,
        close: () => {
          server.closeAllConnections()
          server.close()
        }
      }))
    })
  }),
  ({ close }) => Effect.sync(close)
)

/**
 * The flags that point `xrio` at the browser, the location database and the
 * local site, in `mode`, headless unless given: a request in auto may probe
 * http, which the command offers no way to turn off, and these tests are not
 * about auto.
 */
const settings = (origin: string, mode = "headless") => [
  "--mode",
  mode,
  "--browser",
  executablePath ?? "",
  "--location-database",
  locationDatabase ?? "",
  "--allow",
  "127.0.0.1",
  "--echo-endpoint",
  `${origin}/trace`
]

/**
 * Whether the browser at `path` is Xrio Browser, asked in a launch of its own
 * rather than by the code under test, as the driver's tests ask it, whose
 * helper this cannot import across packages: a new BrowserContext acts on
 * Early Hints, so telling it to go on doing so changes nothing in Xrio
 * Browser, and any other Chrome answers that it does not know the command,
 * JSON-RPC's -32601. Any other refusal fails the test rather than skip its
 * Xrio Browser half. Should the command be renamed, Xrio Browser would read
 * as another Chrome, and this probe changes with the driver's.
 */
const isXrioBrowserAt = (path: string) =>
  Effect.scoped(Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath: path,
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    const context = yield* BrowserContext.make(connection)
    return yield* BrowserContext.setEarlyHintsIgnored(context, false).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error._tag === "CdpProtocolError" && error.code === -32601,
        () => Effect.succeed(false)
      )
    )
  }))

describe.skipIf(executablePath === undefined || locationDatabase === undefined)("xrio fetch with a browser", () => {
  it.effect("writes a page's Markdown to standard output, and exits 0", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio(["fetch", `${origin}/article`, ...settings(origin)])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.match(ran.stdout, /^# Rivers of Europe\n\nThe river runs/)
    }))

  it.effect("teaches the Site's Playbook in the state directory, private to this user", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/xrio`
      const ran = yield* xrio(["fetch", `${origin}/article`, "--state-directory", stateDirectory, ...settings(origin)])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual((yield* fileSystem.stat(stateDirectory)).mode & 0o777, 0o700)
      const playbooks = yield* Playbook.layer().pipe(
        Layer.provide(Storage.layer(stateDirectory)),
        Layer.build,
        Effect.map(Context.get(Playbook.Playbooks))
      )
      assert.deepStrictEqual((yield* playbooks.show(Site.Site.make("127.0.0.1"))).modes, {
        headless: { attempts: 1, succeeded: 1, successRate: 1 }
      })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("writes nothing at all for a page without links", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio(["fetch", `${origin}/article`, "-f", "links", ...settings(origin)])
      assert.deepStrictEqual([ran.code, ran.stdout], [0, ""])
    }))

  it.effect("writes the whole response as JSON with --json, its cost priced by the rates given", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/article`,
        "--json",
        "-f",
        "text",
        "-f",
        "metadata",
        "--price-per-gigabyte",
        "8",
        "--price-per-browser-hour",
        "0.09",
        ...settings(origin)
      ])
      const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
      assert.deepStrictEqual(
        [response.data.url, response.data.metadata?.title, response.meta.status, response.meta.verdict],
        [`${origin}/article`, "Rivers", 200, "ok"]
      )
      assert.include(response.data.text ?? "", "old stone bridges")
      const { price, ...counts } = response.meta.cost
      assert.isAbove(counts.bytes, 0)
      assert.isAbove(counts.browserMs, 0)
      // Direct, so its traffic went through no Proxy Source, and only its browser time is priced.
      assert.strictEqual(price, Cost.priced(counts, { perGigabyte: 8, perBrowserHour: 0.09 }, { direct: true }).price)
    }))

  it.effect.skipIf(!headedOutOfSight)(
    "fetches in a headed browser with --mode headed, and says so",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const ran = yield* xrio(["fetch", `${origin}/article`, "--json", ...settings(origin, "headed")])
        assert.strictEqual(ran.code, 0, ran.stderr)
        const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
        assert.deepStrictEqual([response.meta.mode, response.meta.verdict], ["headed", "ok"])
        assert.include(response.data.markdown ?? "", "old stone bridges")
      })
  )

  it.effect("exits with the code of a block when the site refuses the page, and says so", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      // A block is waited for until its time is up, so the Fetch has less than
      // the default, but enough for a loaded machine: the tenth of it that
      // reading and rendering keep after the wait was 0.3 s at 3 s, which a
      // busy machine used up in the Engine's own refusal case.
      const ran = yield* xrio(["fetch", `${origin}/refused`, "--timeout", "6", ...settings(origin)])
      assert.strictEqual(ran.code, exitCodes.blocked)
      assert.strictEqual(ran.stdout, "")
      assert.match(ran.stderr, /^xrio: blocked: The site refused .* \(trying again may work\)\n$/m)
    }))

  it.effect("writes the page's Screenshot to the file --screenshot names, of the viewport or the whole page", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      const sizes: Array<readonly [number, number]> = []
      for (const flags of [[], ["--screenshot-area", "page"]]) {
        const file = `${directory}/page${flags.length}.png`
        const ran = yield* xrio(["fetch", `${origin}/tall`, "--screenshot", file, ...flags, ...settings(origin)])
        assert.strictEqual(ran.code, 0, ran.stderr)
        // The Markdown is written as without it.
        assert.match(ran.stdout, /^# Tall/)
        const image = Buffer.from(yield* fileSystem.readFile(file))
        assert.strictEqual(image.toString("latin1", 1, 4), "PNG")
        sizes.push([image.readUInt32BE(16), image.readUInt32BE(20)])
      }
      const [viewport, whole] = sizes
      // The page is 3,000 CSS pixels tall, more than any viewport, and an
      // image is at least as many pixels as CSS pixels, at any device pixel ratio.
      assert.isBelow(viewport?.[1] ?? Infinity, whole?.[1] ?? 0)
      assert.isAtLeast(whole?.[1] ?? 0, 3_000)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("writes a refused page and its Screenshot to standard output and the file only with --blocked-page, by default to standard error between its marks, then exits as blocked", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/refused.png`
      // A block is waited for until its time is up, so the Fetch has less than the default, but enough for a
      // Session under load.
      const refused = ["fetch", `${origin}/refused`, "--timeout", "6", "--screenshot", file, ...settings(origin)]
      // By default, standard output and the file stay as for any other failure, and the page is on standard error,
      // between the lines that say it is what the site answered in place of the page, before the block's line.
      const unasked = yield* xrio(refused)
      assert.strictEqual(unasked.code, exitCodes.blocked)
      assert.strictEqual(unasked.stdout, "")
      assert.isFalse(yield* fileSystem.exists(file))
      assert.isTrue(unasked.stderr.startsWith(`${refusedPageStart}\n| # Access denied`), unasked.stderr)
      assert.match(unasked.stderr, new RegExp(`\n${refusedPageEnd}\nxrio: blocked: [^\n]*\n$`))
      // With --no-blocked-page, the block alone.
      const negated = yield* xrio([...refused, "--no-blocked-page"])
      assert.deepStrictEqual([negated.code, negated.stdout], [exitCodes.blocked, ""])
      assert.match(negated.stderr, /^xrio: blocked: [^\n]*\n$/)
      assert.isFalse(yield* fileSystem.exists(file))
      const asked = yield* xrio([...refused, "--blocked-page"])
      assert.strictEqual(asked.code, exitCodes.blocked)
      assert.match(asked.stdout, /^# Access denied/)
      assert.match(asked.stderr, /^xrio: blocked: /m)
      assert.strictEqual(Buffer.from(yield* fileSystem.readFile(file)).toString("latin1", 1, 4), "PNG")
      // As JSON, the error carries the page, once, and its Screenshot is written to the file too.
      yield* fileSystem.remove(file)
      const json = yield* xrio([...refused, "--blocked-page", "--json"])
      assert.strictEqual(json.code, exitCodes.blocked)
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
      const details = body.error.details ?? {}
      assert.strictEqual(details["status"], 403)
      // How the Fetch ran and what it cost, beside the error.
      assert.isAtLeast(body.meta?.attempts ?? 0, 1)
      assert.isAbove(body.meta?.cost.browserMs ?? 0, 0)
      assert.notProperty(details, "meta")
      const refusedPage = yield* Schema.decodeUnknownEffect(FetchData)(details["page"])
      assert.match(refusedPage.markdown ?? "", /^# Access denied/)
      assert.strictEqual(refusedPage.screenshot?.mediaType, "image/png")
      assert.strictEqual(Buffer.from(yield* fileSystem.readFile(file)).toString("latin1", 1, 4), "PNG")
      // A Screenshot that cannot be written is told, and the page and the block are written all the same.
      const missing = `${file}.missing/refused.png`
      const unwritten = yield* xrio([
        "fetch",
        `${origin}/refused`,
        "--timeout",
        "6",
        "--screenshot",
        missing,
        "--blocked-page",
        ...settings(origin)
      ])
      assert.strictEqual(unwritten.code, exitCodes.blocked)
      assert.match(unwritten.stdout, /^# Access denied/)
      assert.include(unwritten.stderr, `xrio: Cannot write the Screenshot to ${missing}`)
      assert.match(unwritten.stderr, /^xrio: blocked: /m)
      // And when standard error cannot take that line either, the block is still written, as JSON here.
      const untold = yield* xrio([
        "fetch",
        `${origin}/refused`,
        "--timeout",
        "6",
        "--screenshot",
        missing,
        "--blocked-page",
        "--json",
        ...settings(origin)
      ], { failingStderr: true })
      assert.strictEqual(untold.code, exitCodes.blocked)
      const untoldBody = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(untold.stdout.trim())
      assert.strictEqual(untoldBody.error.type, "blocked")
      const untoldPage = yield* Schema.decodeUnknownEffect(FetchData)(untoldBody.error.details?.["page"])
      assert.match(untoldPage.markdown ?? "", /^# Access denied/)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("writes the content and no Screenshot of a response that shows no page, and says so", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/saved.png`
      // An earlier run's file, which a fetch that writes no image leaves as it was.
      yield* fileSystem.writeFileString(file, "earlier")
      const ran = yield* xrio(["fetch", `${origin}/saved.pdf`, "--screenshot", file, ...settings(origin)])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, "Rivers of Europe")
      assert.include(ran.stderr, `xrio: no Screenshot written to ${file}: the response showed no page`)
      assert.strictEqual(yield* fileSystem.readFileString(file), "earlier")
      // A refusal that shows no page has none to write, even when asked.
      const refused = yield* xrio([
        "fetch",
        `${origin}/refused.pdf`,
        // A block is waited for until its time is up; enough of it for a Session under load.
        "--timeout",
        "6",
        "--screenshot",
        file,
        "--blocked-page",
        ...settings(origin)
      ])
      assert.strictEqual(refused.code, exitCodes.blocked, refused.stderr)
      assert.include(refused.stderr, `xrio: no Screenshot written to ${file}: none was drawn of the refused page`)
      assert.match(refused.stderr, /^xrio: blocked: /m)
      assert.strictEqual(yield* fileSystem.readFileString(file), "earlier")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("exits as for an internal failure, with the Fetch's meta, when it cannot write the Screenshot or say none was", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/missing/page.png`
      const ran = yield* xrio(["fetch", `${origin}/article`, "--screenshot", file, ...settings(origin)])
      assert.strictEqual(ran.code, exitCodes.internal)
      assert.strictEqual(ran.stdout, "")
      assert.include(ran.stderr, `xrio: internal: Cannot write the Screenshot to ${file}`)
      // The Fetch ran, so its error reports how it ran and what it cost, as one the Fetch ended with does.
      const json = yield* xrio(["fetch", `${origin}/article`, "--screenshot", file, "--json", ...settings(origin)])
      assert.strictEqual(json.code, exitCodes.internal)
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
      assert.strictEqual(body.error.type, "internal")
      assert.include(body.error.message, `Cannot write the Screenshot to ${file}`)
      assert.strictEqual(body.meta?.mode, "headless")
      assert.isAtLeast(body.meta?.attempts ?? 0, 1)
      assert.isAbove(body.meta?.cost.browserMs ?? 0, 0)
      // A response that shows no page writes no Screenshot and says so on standard error; when standard error
      // cannot take that, the error body, with the Fetch's meta, still goes to standard output.
      const untold = yield* xrio(
        ["fetch", `${origin}/saved.pdf`, "--screenshot", file, "--json", ...settings(origin)],
        { failingStderr: true }
      )
      assert.strictEqual(untold.code, exitCodes.internal)
      const untoldBody = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(untold.stdout.trim())
      assert.include(untoldBody.error.message, `no Screenshot was written to ${file}`)
      assert.isAtLeast(untoldBody.meta?.attempts ?? 0, 1)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("arrives from no page with --no-referer, in any browser", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      // Without the flag, Xrio Browser would arrive from Google's results.
      const ran = yield* xrio(["fetch", `${origin}/arrival`, "--no-referer", "-f", "text", ...settings(origin)])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, "Its request sent no referer.")
    }))

  it.effect("sends the actions' input at once with --no-humanize, and at a person's pace without it", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      // A scroll of 250 pixels, which no notch, of 40, 100 or 120, divides.
      const turned = (flags: ReadonlyArray<string>) =>
        Effect.gen(function*() {
          const ran = yield* xrio([
            "fetch",
            `${origin}/wheel`,
            "--action",
            JSON.stringify({ type: "scroll", y: 250 }),
            ...flags,
            "--full-page",
            "-f",
            "text",
            ...settings(origin)
          ])
          assert.strictEqual(ran.code, 0, ran.stderr)
          assert.match(ran.stdout, /Wheel turned: \d+ px/, ran.stdout)
          return Number(/Wheel turned: (\d+) px/.exec(ran.stdout)?.[1])
        })
      // At once, the last notch cut short: the distance asked.
      assert.strictEqual(yield* turned(["--no-humanize"]), 250)
      // At a person's pace, whole notches: never the distance asked.
      assert.notStrictEqual(yield* turned([]), 250)
    }))

  it.effect("reads the page once the wait condition it names holds", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/late`,
        "--wait-for-text",
        "Late paragraph",
        "--full-page",
        "-f",
        "text",
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, "Late paragraph")
    }))

  it.effect("runs the actions it names, in order, before reading the page", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/acting`,
        "--action",
        JSON.stringify({ type: "click", selector: "#show" }),
        "--action",
        JSON.stringify({ type: "click", selector: "#more" }),
        "--full-page",
        "-f",
        "text",
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, "Shown after two clicks")
    }))

  it.effect("runs a script action in the page, and writes its value with --json", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/acting`,
        "--action",
        JSON.stringify({ type: "click", selector: "#show" }),
        "--action",
        JSON.stringify({
          type: "script",
          code: "return [...document.querySelectorAll(\"button\")].map((button) => button.id)"
        }),
        "--json",
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
      assert.deepStrictEqual(response.data.scripts, [{ index: 1, value: ["show", "more"] }])
    }))

  it.effect("writes what a script threw on the lines after its error, its control characters shown, not sent", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/acting`,
        "--action",
        // What it throws can hold the page's text, a terminal's control characters included.
        JSON.stringify({ type: "script", code: "throw new RangeError(\"out of range\\u001b[2K\\rhidden\")" }),
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, exitCodes.action_failed, ran.stderr)
      assert.match(
        ran.stderr,
        /^xrio: action_failed: actions\[0\], the script: it threw, or its promise rejected; scriptError says how\nRangeError: out of range\\u001b\[2K\\u000dhidden\n {4}at /m
      )
      assert.notInclude(ran.stderr, "\u001b")
    }))

  it.effect("exits with the code of a failed action when an action's element is not there, and says which", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio([
        "fetch",
        `${origin}/acting`,
        "--action",
        JSON.stringify({ type: "click", selector: "#absent" }),
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, exitCodes.action_failed, ran.stderr)
      // A `word:` before a `#` reads as a URL's scheme and its fragment, so the line is cut from the second `#absent`
      // on, with the mark: the selector is still named once.
      assert.include(
        ran.stderr,
        "action_failed: actions[0], a click on #absent: No element matches [cut: what may hold a URL's secrets left out]"
      )
    }))

  it.effect("exits with the code of a timeout when the page does not answer in time, and says so", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio(["fetch", `${origin}/never`, "--timeout", "1", ...settings(origin)])
      assert.strictEqual(ran.code, exitCodes.timeout, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.match(ran.stderr, /^xrio: timeout: /m)
    }))

  it.effect("writes the pages of several URLs as JSON, in order, and exits with the first failed page's code", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      // Nothing listens there.
      const nowhere = "http://127.0.0.1:2/"
      const ran = yield* xrio([
        "fetch",
        `${origin}/article`,
        nowhere,
        `${origin}/never`,
        "--json",
        "--timeout",
        "10",
        ...settings(origin)
      ])
      assert.strictEqual(ran.code, exitCodes.navigation_failed, ran.stderr)
      const { data: { pages: fetched } } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchUrlsResponse))(
        ran.stdout.trim()
      )
      assert.deepStrictEqual(fetched.map((page) => page.url), [`${origin}/article`, nowhere, `${origin}/never`])
      const [article, unreachable, never] = fetched
      assert.include(article?.status === "succeeded" ? article.data.markdown : "", "Rivers of Europe")
      assert.strictEqual(unreachable?.status === "failed" ? unreachable.error.type : "", "navigation_failed")
      assert.strictEqual(never?.status === "failed" ? never.error.type : "", "timeout")
      // Each failed page's attempts began, so each gives how its Fetch ran beside its error.
      for (const failed of [unreachable, never]) {
        assert.isAtLeast(failed?.status === "failed" ? failed.meta?.attempts ?? 0 : 0, 1)
      }
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "refuses several URLs whose pages share an OS no Session here can present as a whole, as the REST API does",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // Two URLs the Guard refuses each on its own page: the request's refusal comes first. On Linux, the checks
        // before the browser starts refuse macOS, which no browser here presents.
        const ran = yield* xrio([
          "fetch",
          "http://10.0.0.1/",
          "http://10.0.0.2/",
          "--json",
          "--os",
          "macos",
          ...settings(origin)
        ])
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
        assert.strictEqual(body.error.type, "invalid_request")
        assert.strictEqual(body.error.message, `Cannot present macos: ${macosOnLinux}`)
      })
  )

  it.effect("exits 0 when every page of several URLs was fetched", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const ran = yield* xrio(["fetch", `${origin}/article`, `${origin}/arrival`, "--json", ...settings(origin)])
      assert.strictEqual(ran.code, 0, ran.stderr)
      const { data: { pages: fetched }, meta } = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(FetchUrlsResponse)
      )(ran.stdout.trim())
      assert.deepStrictEqual(fetched.map((page) => page.status), ["succeeded", "succeeded"])
      // The request's own id, apart from each page's.
      assert.notInclude(fetched.map((page) => page.status === "succeeded" ? page.meta.requestId : ""), meta.requestId)
      assert.notStrictEqual(
        fetched[0]?.status === "succeeded" ? fetched[0].meta.session.id : "",
        fetched[1]?.status === "succeeded" ? fetched[1].meta.session.id : ""
      )
    }))

  it.effect("reads the release list by default, not with the release check off, and in Xrio Browser warns of a newer build", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      // A newer security build of every major version for this platform, whatever the browser's version.
      const versions = Array.from({ length: 1_000 }, (_, major) => `${major}.999.999.999`)
      const releases = yield* serveReleases(() => [200, {}, listOf(versions, `${process.platform}-${process.arch}`)])
      const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "").pipe(Effect.provide(NodeServices.layer))
      // A page that takes over a second and a half, so that the check, which starts with the Engine, ends before it.
      const fetch = (extra: ReadonlyArray<string>, env: Record<string, string | undefined> = {}) =>
        xrio([
          "fetch",
          `${origin}/late`,
          "--wait-for-text",
          "Late paragraph",
          ...settings(origin),
          "--release-list",
          `${releases.origin}/releases.json`,
          ...extra
        ], { env })
      // Off with --release-check false, whatever the variable says, and with the variable alone.
      for (
        const ran of [
          yield* fetch(["--release-check", "false"], { XRIO_RELEASE_CHECK: "true" }),
          yield* fetch([], { XRIO_RELEASE_CHECK: "false" })
        ]
      ) {
        assert.strictEqual(ran.code, 0, ran.stderr)
      }
      assert.deepStrictEqual(releases.received, [])
      // On by default, without the false the tests run with.
      const on = yield* fetch([], { XRIO_RELEASE_CHECK: undefined })
      assert.strictEqual(on.code, 0, on.stderr)
      if (xrioBrowser) {
        assert.deepStrictEqual(releases.received.map(({ line }) => line), ["GET /releases.json HTTP/1.1"])
        assert.match(on.stderr, /A newer security build of Xrio Browser, \d+\.999\.999\.999, is available/)
      } else {
        assert.deepStrictEqual(releases.received, [])
      }
    }).pipe(Effect.scoped))
})
