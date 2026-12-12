// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { executable, sendExecutable } from "../Executable.ts"
import { until } from "../leaks/Fixtures.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, closeBrowser, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"

/**
 * The hosts of Google's Safe Browsing servers: list updates and full-hash
 * lookups, reports and pings, and the download check.
 */
const safeBrowsingHosts = ["safebrowsing.googleapis.com", "safebrowsing.google.com", "sb-ssl.google.com"]

// This certificate and key belong only to the loopback fixture. The override
// accepts any chain with this exact public key, for whatever host it answers,
// which lets the fixture answer for Safe Browsing's hosts. Other certificates
// are checked as usual. The key protects nothing and is safe to publish.
const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKeyHash = createHash("sha256")
  .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64")

/**
 * A name for the site that Chromium takes for a site on the internet, under a
 * domain reserved for documentation: real-time lookups skip local and
 * private hosts, such as 127.0.0.1.
 */
const publicHost = "page.example.com"

/** The path the page itself fetches on a Safe Browsing host, which shows the host reaches the fixture. */
const controlPath = "/control"

/** A request one of Safe Browsing's hosts received. */
interface Received {
  readonly host: string
  readonly method: string
  readonly path: string
}

/** The site: a page that links to `executable`, which it serves as a file to save. */
const site = (request: IncomingMessage, response: ServerResponse) => {
  if (request.url === "/setup.exe") {
    sendExecutable(response)
    return
  }
  response.writeHead(200, { "content-type": "text/html" })
    .end(`<!doctype html><title>Download</title><a id="get" href="/setup.exe">Get</a>`)
}

/**
 * Serves `site` on the loopback, over HTTP at 127.0.0.1 and over HTTPS as
 * `publicHost`, since Enhanced Protection turns HTTPS-First on, and answers
 * every host in `safeBrowsingHosts` with an empty reply over HTTPS on another
 * port, recording each request. Every other name fails to resolve, so that
 * nothing the browser asks for leaves the machine.
 */
const serve = Effect.fn("SafeBrowsing.serve")(function*() {
  const received: Array<Received> = []
  const safeBrowsing = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
    received.push({ host: request.headers.host ?? "", method: request.method ?? "", path: request.url ?? "" })
    request.resume()
    // A page's no-cors fetch reads an opaque answer whatever it is; the
    // browser's own requests read an empty one as no verdict.
    request.on("end", () => response.writeHead(200, { "access-control-allow-origin": "*" }).end())
  })
  const sitePort = yield* listen(createServer(site))
  const secureSitePort = yield* listen(createHttpsServer({ key: certificate, cert: certificate }, site))
  const safeBrowsingPort = yield* listen(safeBrowsing)
  const mapped = [
    `MAP ${publicHost} 127.0.0.1:${secureSitePort}`,
    ...safeBrowsingHosts.map((host) => `MAP ${host} 127.0.0.1:${safeBrowsingPort}`)
  ]
  return {
    url: `http://127.0.0.1:${sitePort}/`,
    publicUrl: `https://${publicHost}/`,
    switches: [
      `--host-resolver-rules=${[...mapped, "MAP * ~NOTFOUND", "EXCLUDE 127.0.0.1"].join(", ")}`,
      `--ignore-certificate-errors-spki-list=${publicKeyHash}`
    ],
    received
  }
})

/**
 * Has `page` fetch the control path from `host`, and waits until the fixture
 * has the request: the browser's own requests to that host would reach it
 * too.
 */
const fetchControl = Effect.fn("SafeBrowsing.fetchControl")(
  function*(page: Page.Page, received: ReadonlyArray<Received>, host: string) {
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression: `fetch("https://${host}${controlPath}", { mode: "no-cors" }).then(() => "fetched")`,
      awaitPromise: true,
      returnByValue: true
    })
    assert.strictEqual(evaluation.result.value, "fetched", `The page could not fetch from ${host}`)
    yield* until(
      () => received.some((request) => request.host === host && request.path === controlPath),
      `the page's fetch from ${host}`,
      browserEventBound
    )
  }
)

/**
 * Clicks `page`'s link to `executable` and waits until the regular profile
 * has received it whole in `userDataDir`, where the driver's preferences put
 * its downloads, then for `afterDownload`. Elsewhere it is saved as
 * `setup.exe`. On Windows, Chrome holds a `.exe` clicked on a site not visited
 * before today, as every site is to a new profile, in a file of another name
 * until the user keeps it. In Chromium's order, with Safe Browsing on: the URL
 * check's answer gives an .exe the danger type MAYBE_DANGEROUS_CONTENT
 * (CheckDownloadUrlDone in chrome_download_manager_delegate.cc), which holds
 * nothing; once all its data is saved, IsDownloadReadyForCompletion there
 * starts the download check (MaybeCheckClientDownload); and the hold comes
 * after that. What the case observes is a file of the download's size, and
 * then the requests of the next `afterDownload`.
 */
const download = Effect.fn("SafeBrowsing.download")(function*(page: Page.Page, userDataDir: string) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* page.send("Runtime.evaluate", { expression: `document.getElementById("get").click()` })
  const downloads = `${userDataDir}/Downloads`
  const names = process.platform === "win32"
    ? fileSystem.readDirectory(downloads)
    : Effect.succeed(["setup.exe"])
  yield* until(
    names.pipe(
      Effect.flatMap((found) => Effect.forEach(found, (name) => fileSystem.stat(`${downloads}/${name}`))),
      Effect.map((infos) => infos.some((info) => Number(info.size) === executable.length)),
      Effect.orElseSucceed(() => false)
    ),
    "the download, received whole",
    browserEventBound
  )
  yield* Effect.sleep(afterDownload)
})

/** The regular profile's preferences as Chromium keeps them, in a user data directory. */
const Preferences = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/**
 * Turns Enhanced Protection on in the regular profile of `userDataDir`, which
 * the driver has prepared, as a user does in Chrome's settings.
 */
const enhanceProtection = Effect.fn("SafeBrowsing.enhanceProtection")(function*(userDataDir: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = `${userDataDir}/Default/Preferences`
  const preferences = yield* Schema.decodeEffect(Preferences)(yield* fileSystem.readFileString(path))
  yield* fileSystem.writeFileString(
    path,
    yield* Schema.encodeEffect(Preferences)({ ...preferences, safebrowsing: { enabled: true, enhanced: true } })
  )
})

/** The requests in `received` the browser made itself: all but the page's control fetches. */
const browserRequests = (received: ReadonlyArray<Received>) =>
  received.filter((request) => request.path !== controlPath)

/**
 * How long the browser is watched after a download completes. The download
 * check is sent before the download completes, 16 to 18 ms after the click
 * when measured on 2026-12-04, and its answer is waited for: this is far
 * longer than either.
 */
const afterDownload = "5 seconds"

/**
 * How long the browser is watched for the database's first list update.
 * `--safebrowsing-fast-initial-lists-update` schedules it 10 to 20 seconds
 * after the database starts, rather than 60 to 300.
 */
const firstUpdateWindow = "40 seconds"

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Safe Browsing", (it) => {
  // Safe Browsing would send a download's hashes and URLs to Google before the
  // download completes, from the regular profile, which has no proxy, with
  // every switch and setting the Engine uses. A Session's download never
  // reaches the check, since headless Chrome cancels an off-the-record
  // profile's save prompt; the no-phone-home check downloads in both.
  it.effect("a download in the regular profile, received whole, asks Safe Browsing's servers nothing", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-safe-browsing-" })
      yield* Browser.prepareUserDataDir(userDataDir)
      const connection = yield* launch(fixture.switches, userDataDir)
      // On Windows a download from the page over HTTP was not received
      // within 30 seconds, where the same over HTTPS was, as the case below
      // shows; there the page comes over HTTPS.
      const page = yield* openRegularPage(connection, process.platform === "win32" ? fixture.publicUrl : fixture.url)
      yield* fetchControl(page, fixture.received, "sb-ssl.google.com")
      yield* download(page, userDataDir)
      yield* closeBrowser(connection)
      assert.deepStrictEqual(browserRequests(fixture.received), [], "Requests to Safe Browsing's servers")
    }))

  // The database asks Google for its lists on a timer, unless
  // `--disable-background-networking` is given, as the Engine gives it. A
  // user who starts the browser without it must get no update either.
  it.effect(
    "without the driver's switch against background requests, the database asks for no list update",
    () =>
      Effect.gen(function*() {
        const fixture = yield* serve()
        const connection = yield* launch(
          [...fixture.switches, "--safebrowsing-fast-initial-lists-update"],
          undefined,
          {},
          undefined,
          undefined,
          undefined,
          undefined,
          ["--disable-background-networking"]
        )
        yield* Effect.sleep(firstUpdateWindow)
        const page = yield* openRegularPage(connection, fixture.url)
        yield* fetchControl(page, fixture.received, "safebrowsing.googleapis.com")
        yield* closeBrowser(connection)
        assert.deepStrictEqual(browserRequests(fixture.received), [], "Requests to Safe Browsing's servers")
      }),
    { timeout: 180_000 }
  )

  // Enhanced Protection, a setting of Chrome's that is off by default, has
  // Safe Browsing look up each page a user opens with Google's servers as it
  // loads, besides checking downloads and sending reports. A page on its
  // high-confidence allowlist is not looked up, and while the database holds
  // no allowlist, as it never does here, every page counts as on it, so the
  // case skips the allowlist with Chromium's switch for that.
  it.effect("with Enhanced Protection on, a page's loads and download ask Safe Browsing's servers nothing", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-safe-browsing-" })
      yield* Browser.prepareUserDataDir(userDataDir)
      yield* enhanceProtection(userDataDir)
      const connection = yield* launch(
        [...fixture.switches, "--safe-browsing-skip-high-confidence-allowlist"],
        userDataDir
      )
      const page = yield* openRegularPage(connection, fixture.publicUrl)
      yield* Page.navigate(page, `${fixture.publicUrl}again`, { until: "load", maxWait: browserEventBound })
      yield* fetchControl(page, fixture.received, "safebrowsing.google.com")
      yield* download(page, userDataDir)
      yield* closeBrowser(connection)
      assert.deepStrictEqual(browserRequests(fixture.received), [], "Requests to Safe Browsing's servers")
    }))
})
