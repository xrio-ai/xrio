// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-ai/driver"
import { Guard, Relay, SessionPool } from "@xrio-ai/engine"
import { ByteSize, Duration, Effect, Exit, FileSystem, Layer, Option, Schema, Scope, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { createServer } from "node:net"
import { NetLog } from "../parity/NetLog.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { answerWithin } from "../reference/Probe.ts"
import { serveProxy } from "../reference/UpstreamProxy.ts"
import { openBlankRegularPage, openRegularPage } from "../RegularPage.ts"
import * as Destinations from "./Destinations.ts"
import {
  addresses,
  type EchoRequest,
  evaluate,
  exitBound,
  listenOn,
  nameservers,
  readUntil,
  searchDomains,
  serveEcho,
  startAsTheEngine,
  type Started,
  typed,
  until,
  withoutSearchDomains
} from "./Fixtures.ts"
import { type Machine, machineHere, machineRunsHere, webRtcControlsRunHere, withoutHostWebRtc } from "./Machine.ts"
import { asFindings, poll, type Readings } from "./Poll.ts"

/**
 * The page's name in a Session, which only the exit resolves, from its table.
 * It is under a public suffix, so that Chromium classes the page as public and
 * unique (`net::IsHostnameNonUnique`), as it does a site on the internet: some
 * of its work is done only for such pages, password protection's reputation
 * lookups among them. A name under `.test` is public to Safe Browsing's other
 * lookups but not unique. And it is under a domain reserved for
 * documentation, so that it names no one's host.
 */
const pageName = "page.example.com"

/**
 * A name the exit also resolves, which a control's Session fetches and then
 * navigates to: under `.test`, so Chromium classes it as non-unique.
 */
const otherName = "echo.leak.test"

/**
 * A name that neither the exit nor the machine resolves, which the regular
 * profile's browser fails to load, looking it up at the machine's resolvers.
 * Chromium probes DNS after a page's name fails to resolve, with resolvers of
 * its own choosing.
 */
const missingName = "missing.example.com"

/**
 * A name the exit does not resolve, which the Session's browser fails to
 * load. A name of its own, so that the resolvers still fail the check if the
 * Session looks it up on the machine.
 */
const absentName = "absent.example.com"

/** The name the test itself looks up, which the machine's lookup witness must see, so that it can fail. */
const controlName = "control.leak.test"

/**
 * The update server a control names to the component updater, which neither
 * the exit nor the machine resolves.
 */
const updateServerName = "update.leak.test"

/** Chromium's Autofill server, which a control lets the browser ask about the page's forms. */
const autofillHost = "content-autofill.googleapis.com"

/**
 * How long each browser is watched after its last action. Chromium schedules
 * some of its own work for a minute after it starts, the component updater's
 * first check among them, which the driver's switches turn off: this outlasts
 * delays of that kind, should a switch or patch miss such work.
 */
const watchedFor = Duration.seconds(90)

/** What the test types into each of the page's forms, by field. */
const forms = {
  address: { name: "Jane Doe", email: "jane@example.com", street: "1 Main Street", city: "Springfield", zip: "12345" },
  password: { username: "jane", password: "correct-horse-battery-staple" }
}

/**
 * The check's page, for `session`: an address form and a password form, which
 * the test types into and submits, for Autofill and the password manager; a
 * spell-checked field, which it types into; `discover`, which asks for
 * Presentation API and Remote Playback availability, either of which in
 * Chromium starts the Media Router's discovery of devices on the local
 * network, and holds a peer connection open with the ICE servers it is given;
 * `prompted`, which, with user activation, reads how Remote Playback's prompt
 * answers; `started`, which, with user activation, starts a presentation,
 * whose device picker in Chromium starts discovery too; a link to an
 * executable, which the test clicks, and whose download Chromium's Safe
 * Browsing would check with Google's servers; and an embedded PDF whose page
 * holds only an image, for which Chromium's viewer asks for its text
 * recognition library as it loads the document, with `readPdf`, which waits
 * for the viewer's reply to a scripting message, a reply the viewer gives only
 * once it has loaded the document.
 */
const formsPage = (_port: number, session: string) =>
  `<!doctype html><title>Forms</title>
<form id="address" method="post" action="/submitted?session=${session}&via=address">
<input name="name" autocomplete="name"><input name="email" type="email" autocomplete="email">
<input name="street" autocomplete="street-address"><input name="city" autocomplete="address-level2">
<input name="zip" autocomplete="postal-code"><button>Send</button></form>
<form id="password" method="post" action="/submitted?session=${session}&via=password">
<input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password">
<button>Sign in</button></form>
<textarea id="typed" spellcheck="true"></textarea>
<a id="download" href="/setup.exe?session=${session}">Download</a>
<video id="media" src="/silence.wav" preload="auto"></video>
<embed id="pdf" src="/image.pdf?session=${session}" type="application/pdf" width="400" height="300">
<script>
const media = document.getElementById("media")
// The viewer holds a scripting message until the document has loaded. Its
// bound is shorter than the call's, so that a viewer that never replies is
// named as such.
window.readPdf = () => new Promise((resolve) => {
  addEventListener("message", (message) => {
    if (message.data?.type === "getSelectedTextReply") resolve(message.data.selectedText)
  })
  document.getElementById("pdf").postMessage({ type: "getSelectedText" })
  setTimeout(() => resolve("no reply"), 25000)
})
window.discover = async (iceServers) => {
  const read = async (ask) => { try { return await ask() } catch (error) { return error.name } }
  const presentation = await read(async () => (await new PresentationRequest("/receiver").getAvailability()).value)
  const remotePlayback = await read(async () => {
    if (media.readyState < 1) {
      await new Promise((resolve, reject) => {
        media.addEventListener("loadedmetadata", resolve, { once: true })
        media.addEventListener("error", () => reject(new Error("The media did not load")), { once: true })
      })
    }
    // Chromium asks the browser about a source only on a change after the
    // element knows its duration: turning remote playback off and on is one.
    media.disableRemotePlayback = true
    media.disableRemotePlayback = false
    return typeof await media.remote.watchAvailability(() => {})
  })
  const peer = new RTCPeerConnection({ iceServers })
  peer.createDataChannel("check")
  const gathered = new Promise((resolve) => peer.addEventListener("icegatheringstatechange", () => {
    if (peer.iceGatheringState === "complete") resolve()
  }))
  await peer.setLocalDescription(await peer.createOffer())
  await Promise.race([gathered, new Promise((resolve) => setTimeout(resolve, 10000))])
  // Held open while the browser is watched.
  window.peer = peer
  return { presentation, remotePlayback, gathering: peer.iceGatheringState }
}
// Remote Playback's prompt rejects with a NotFoundError only once the
// browser has answered that no device can play the source.
window.prompted = async () => {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const timedOut = new Promise((resolve) => setTimeout(() => resolve("pending"), 3000))
  return Promise.race([media.remote.prompt().then(() => "resolved", (error) => error.name), timedOut])
}
// A presentation's promise waits for its device picker, which a headless
// browser never shows; it is left waiting while the browser is watched.
window.started = async () => {
  let outcome = "pending"
  new PresentationRequest("/receiver").start().then(() => { outcome = "resolved" }, (error) => { outcome = error.name })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  return outcome
}
</script>`

/**
 * What `discover` must read: an answer to the Presentation API's request,
 * which a page that asked nothing would not have, a Remote Playback watch,
 * and gathering complete.
 */
const Discovered = Schema.Struct({
  presentation: Schema.Boolean,
  remotePlayback: Schema.Literal("number"),
  gathering: Schema.Literal("complete")
})

/** What `prompted` must read after `discover`: the browser's answer to the Remote Playback watch. */
const Prompted = Schema.Literal("NotFoundError")

/**
 * What `started` must read: the presentation still waiting for its device
 * picker, as Chrome's does. A browser that answers it at once, as one with
 * the Media Router off does, fails.
 */
const Started = Schema.Literal("pending")

/** Puts `text` into the field `selector` finds, as typed text. */
const typeInto = Effect.fn("PhoneHome.typeInto")(
  function*(connection: Connection.Connection, page: Page.Page, selector: string, text: string) {
    yield* connection.send("Target.activateTarget", { targetId: page.targetId })
    yield* evaluate(page, `document.querySelector(${JSON.stringify(selector)}).focus()`)
    yield* page.send("Input.insertText", { text })
  }
)

/** Whether the echo server has received `session`'s submission of `form`. */
const submitted = (requests: ReadonlyArray<EchoRequest>, session: string) => (form: string) =>
  requests.some((request) => request.session === session && request.path === "/submitted" && request.via === form)

/**
 * What `readPdf` must read: the viewer's reply, which it gives only once it
 * has loaded the document, with the selected text, empty, as nothing is
 * selected.
 */
const PdfText = Schema.Literal("")

/**
 * Runs `trigger`, which starts a download on `page`, and gives how the
 * browser reports that download ended: `completed` or `canceled`. The
 * download events need only the Page domain, not a download behavior: one
 * set through `Browser.setDownloadBehavior` puts DevTools' download handling
 * in place of Chrome's, which then completes a download without download
 * protection.
 */
const downloadEnd = Effect.fn("PhoneHome.downloadEnd")(
  function*(page: Page.Page, trigger: Effect.Effect<unknown, unknown>) {
    const beginning = yield* page.listen("Page.downloadWillBegin")
    const progress = yield* page.listen("Page.downloadProgress")
    yield* trigger
    const started = yield* Stream.runHead(beginning)
    if (Option.isNone(started)) return yield* Effect.die("The download did not start")
    const ended = yield* progress.pipe(
      Stream.filter((event) => event.guid === started.value.guid && event.state !== "inProgress"),
      Stream.runHead
    )
    if (Option.isNone(ended)) return yield* Effect.die("The download did not end")
    return ended.value.state
  },
  Effect.timeout(Duration.seconds(30))
)

/**
 * A page's calls that the component updater answers: each asks it for a
 * component on demand, the on-device model's manifest, local speech
 * recognition's language pack and a translation model, which Chrome
 * downloads from Google's update server. `answer` is how each call ends as
 * the Engine starts the browser, as `askComponent` reads it: the model
 * unavailable, as its On-Device AI setting, off by default since Chromium 159
 * in every build but Google Chrome Stable, has it; and the language pack and
 * the translator still waiting, since the Engine's switch against component
 * updates, since Chromium 159, fails each on-demand update before any
 * request, and the language pack's installer, which learns of a failure only
 * from the updater's events, is told of none.
 */
const componentCalls = [
  {
    name: "LanguageModel.availability",
    expression: "LanguageModel.availability()",
    userGesture: false,
    answer: "unavailable"
  },
  {
    name: "SpeechRecognition.install",
    expression: "SpeechRecognition.install({ langs: ['en-US'], processLocally: true })",
    userGesture: true,
    answer: "pending"
  },
  {
    name: "Translator.create",
    expression: "Translator.create({ sourceLanguage: 'en', targetLanguage: 'es' })",
    userGesture: true,
    answer: "pending"
  }
] as const

/** One of `componentCalls`. */
type ComponentCall = (typeof componentCalls)[number]

/**
 * How long `askComponent` waits for a call's answer, after which it reads
 * `pending`: Chrome asks the update server at once, and a translator waits
 * for its model for good when the server cannot be reached.
 */
const componentAnswerBound = Duration.seconds(10)

/**
 * How `call` ends in `page`, with user activation where it needs it: its
 * answer as a string, `created` for an object, the name and message of its
 * error, or `pending` after `componentAnswerBound`.
 */
const askComponent = Effect.fn("PhoneHome.askComponent")(function*(page: Page.Page, call: ComponentCall) {
  const asked = `(${answerWithin})(() => ${call.expression}, ${Duration.toMillis(componentAnswerBound)})`
  return yield* Schema.decodeUnknownEffect(Schema.String)(yield* evaluate(page, asked, call.userGesture))
})

/** Each of `componentCalls`, made in turn in `page`, by name, with how it ended. */
const askComponents = Effect.fn("PhoneHome.askComponents")(function*(page: Page.Page) {
  const answers: Record<string, string> = {}
  for (const call of componentCalls) answers[call.name] = yield* askComponent(page, call)
  return answers
})

/**
 * A file shared through `navigator.share()`, as source text: an HTML file,
 * a type Web Share permits and Safe Browsing's file type policies mark for a
 * full check, so that Chromium checks the sharing page's URL with Safe
 * Browsing before it hands the file to the system's share picker.
 */
const shareFile =
  `navigator.share({ files: [new File(["<!doctype html><title>Shared</title>"], "shared.html", { type: "text/html" })] })`

/**
 * How long the share is waited for, after which it reads `pending`: longer
 * than the two seconds Chromium gives its Safe Browsing check, so that the
 * check has ended either way.
 */
const shareAnswerBound = Duration.seconds(5)

/** The histogram in which Chromium counts Web Share's Safe Browsing checks, by result. */
const webShareChecks = "WebShare.SafeBrowsingCheck.Result"

/**
 * The buckets of the histogram `name`, as the browser has counted them.
 * `Browser.getHistograms` gives every histogram whose name holds its query,
 * so the one asked for is picked by its whole name.
 */
const histogramBuckets = Effect.fn("PhoneHome.histogramBuckets")(
  function*(connection: Connection.Connection, name: string) {
    const { histograms } = yield* connection.send("Browser.getHistograms", { query: name })
    return histograms.find((histogram) => histogram.name === name)?.buckets ?? []
  }
)

/**
 * Shares `shareFile` from `page`, made the active page first and with user
 * activation, as the browser requires, and gives how the share ended, as
 * `answerWithin` reads it, and the browser's count of Web Share's Safe
 * Browsing checks, by result, once it has.
 */
const share = Effect.fn("PhoneHome.share")(function*(connection: Connection.Connection, page: Page.Page) {
  yield* connection.send("Target.activateTarget", { targetId: page.targetId })
  const asked = `(${answerWithin})(() => ${shareFile}, ${Duration.toMillis(shareAnswerBound)})`
  const answer = yield* Schema.decodeUnknownEffect(Schema.String)(yield* evaluate(page, asked, true))
  const checks = (yield* histogramBuckets(connection, webShareChecks)).map(({ low, count }) => ({ result: low, count }))
  return { answer, checks }
})

/**
 * What `share` must give. Where Chromium offers Web Share, as on macOS, it
 * checks the page's URL with Safe Browsing once, against Safe Browsing's
 * database, which this browser keeps empty, so the check answers safe, `0`
 * in Chromium's enumeration of its results, where a check that waited for an
 * answer and timed out would count as `2`. The share then still waits after
 * `shareAnswerBound`: in Chromium's source, the browser stores the file and
 * hands it to the system's share picker, which a headless browser shows no
 * one. On Linux, Chromium offers no Web Share: the call fails, and nothing
 * is checked.
 */
const sharedAsExpected = process.platform === "linux"
  ? { answer: "threw TypeError: navigator.share is not a function", checks: [] }
  : { answer: "pending", checks: [{ result: 0, count: 1 }] }

/** The folder in which Chromium stores the files a page shares, in its profile's or Session's directory. */
const webShareFolder = "WebShare"

/** The folder of the user data directory that holds each Session's own directory. */
const sessionsFolder = "Xrio Sessions"

/** The regular profile's directory in the user data directory. */
const regularProfile = "Default"

/**
 * The entries of `directory`, at any depth when `recursive`, by their path in
 * it; none for a directory that is gone or that is a file, as a closed
 * Session leaves in place of its directory.
 */
const entriesOf = Effect.fn("PhoneHome.entriesOf")(function*(directory: string, recursive: boolean = false) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readDirectory(directory, { recursive }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" || error.reason._tag === "BadResource",
      () => Effect.succeed([])
    )
  )
})

/**
 * What the entry at `path` is: `empty file`, as a closed Session leaves in
 * place of its directory; any other entry's type, as `FileSystem.stat` gives
 * it; or `missing`, as a Session's entry briefly is between the browser
 * moving its directory aside and putting the empty file in its place.
 */
const kindOf = Effect.fn("PhoneHome.kindOf")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.stat(path).pipe(
    Effect.map((info) => info.type === "File" && ByteSize.toBigInt(info.size) === 0n ? "empty file" : info.type),
    Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed("missing"))
  )
})

/**
 * Everything Chromium has stored for shares, at any depth of the share
 * folder in the regular profile's directory and in each entry of
 * `sessionsFolder`, but for directories, by its path in `userDataDir`. A
 * share's own folder, where Chromium puts each share's files, is named
 * `<share>`, so that anything put straight into the share folder shows as
 * itself. The directory of the Session whose BrowserContext id is
 * `ownSession`, when given, is named `<Session>`; any other keeps its name, a
 * directory a closed Session's was moved aside to, `<id>.<n>`, among them. A
 * Session's directory that is gone, or that a closed Session left an empty
 * file in place of, holds none.
 */
const storedShares = Effect.fn("PhoneHome.storedShares")(function*(userDataDir: string, ownSession?: string) {
  const storedIn = Effect.fn("PhoneHome.storedIn")(function*(directory: string, named: string) {
    const folder = `${directory}/${webShareFolder}`
    const entries = yield* entriesOf(folder, true)
    const kinds = yield* Effect.forEach(entries, (entry) => kindOf(`${folder}/${entry}`))
    return entries.filter((_, index) => kinds[index] !== "Directory").map((entry) => {
      // Windows names a nested entry with its own separator.
      const [first, ...rest] = entry.split(/[\\/]/)
      return `${named}/${webShareFolder}/${rest.length === 0 ? first : ["<share>", ...rest].join("/")}`
    })
  })
  const inSessions = yield* Effect.forEach(
    yield* entriesOf(`${userDataDir}/${sessionsFolder}`),
    (entry) =>
      storedIn(
        `${userDataDir}/${sessionsFolder}/${entry}`,
        `${sessionsFolder}/${entry === ownSession ? "<Session>" : entry}`
      )
  )
  return [...(yield* storedIn(`${userDataDir}/${regularProfile}`, regularProfile)), ...inSessions.flat()].toSorted()
})

/**
 * Waits until each of `sessions`, the BrowserContext ids of the Sessions just
 * closed, has the empty file a closed Session leaves as its entry in
 * `sessionsFolder`, then until nothing any Session's share stored is left in
 * that folder, and fails naming what did not happen within `until`'s bound.
 * Waited for in that order, since the browser, after it answers the close,
 * moves a closed Session's directory aside, as `<id>.<n>`, until the empty
 * file is in place of it, and only then removes what it moved: once every
 * such file is there, nothing is moved again, and what is left is what is
 * still to go.
 */
const sessionsRemoved = Effect.fn("PhoneHome.sessionsRemoved")(
  function*(userDataDir: string, sessions: ReadonlyArray<string>) {
    const folder = `${userDataDir}/${sessionsFolder}`
    yield* until(
      Effect.map(
        Effect.forEach(sessions, (session) => kindOf(`${folder}/${session}`)),
        (kinds) => kinds.every((kind) => kind === "empty file")
      ),
      `the empty file of each closed Session, ${JSON.stringify(sessions)}, in place of its directory`
    )
    yield* until(
      Effect.map(storedShares(userDataDir), (stored) => !stored.some((path) => path.startsWith(`${sessionsFolder}/`))),
      "the removal of what the closed Sessions' shares stored"
    )
  }
)

/**
 * Where `storedShares` must find the shared file, in each browser. On
 * macOS, the share stores it while the share waits: a Session's, in that
 * Session's own directory and nowhere in the regular profile's, and the
 * regular profile's in its own. Once the Session has closed, nothing of its
 * share is left, since a Session's directory is removed with it; the
 * regular profile's stays while its profile is open. On Linux, which offers
 * no Web Share, nothing is stored. Nor on Windows, where Chromium hands each
 * file to the system as a streamed file, written from the page's data only
 * when a share target reads it (`CreateStreamedFileAsync`, in
 * `chrome/browser/webshare/win/share_operation.cc`), and a headless browser
 * shows no target.
 */
const storedAsExpected = process.platform !== "darwin"
  ? { session: { whileOpen: [], afterClosing: [] }, regular: { whileOpen: [], afterClosing: [] } }
  : {
    session: { whileOpen: [`${sessionsFolder}/<Session>/${webShareFolder}/<share>/shared.html`], afterClosing: [] },
    regular: {
      whileOpen: [`${regularProfile}/${webShareFolder}/<share>/shared.html`],
      afterClosing: [`${regularProfile}/${webShareFolder}/<share>/shared.html`]
    }
  }

/** Whether the echo server has served `session` the executable to download. */
const downloaded = (requests: ReadonlyArray<EchoRequest>, session: string) => () =>
  requests.some((request) => request.session === session && request.path === "/setup.exe")

/**
 * Uses the page at `url`, which the echo server serves `session`, as a person
 * would: fills in the address form and submits it, then the password form,
 * each on a fresh load of the page, then types into the spell-checked field
 * and runs `discover`, which leaves the page open with its peer connection,
 * `prompted` and `started`, waits for the embedded PDF's viewer to reply,
 * makes `componentCalls`, shares a file, and downloads the executable,
 * returning how each call, the share and the download ended, and what the
 * share stored in the browser's `userDataDir`, as `storedShares` reads it,
 * with the directory of `ownSession`, the BrowserContext id of the Session
 * `page` is in, if any.
 * In the regular profile the download completes, through Chrome's download
 * protection, which checks it as it completes, or on Windows is held for
 * the user after that check has started, and ends canceled; in a Session, Chromium's
 * headless browser cancels the save prompt it shows every off-the-record
 * profile, so the download ends canceled before it.
 */
const usePage = Effect.fn("PhoneHome.usePage")(function*(
  connection: Connection.Connection,
  page: Page.Page,
  url: string,
  requests: ReadonlyArray<EchoRequest>,
  session: string,
  userDataDir: string,
  ownSession?: string
) {
  const isSubmitted = submitted(requests, session)
  for (const [form, fields] of Object.entries(forms)) {
    yield* Page.navigate(page, url, { maxWait: Duration.seconds(30), until: "load" })
    for (const [name, value] of Object.entries(fields)) {
      yield* typeInto(connection, page, `#${form} [name=${name}]`, value)
    }
    assert.deepStrictEqual(
      yield* evaluate(page, `Object.fromEntries(new FormData(document.querySelector("#${form}")))`),
      fields,
      `The typing did not reach the ${form} form`
    )
    yield* evaluate(page, `document.querySelector("#${form}").requestSubmit()`)
    yield* until(() => isSubmitted(form), `the ${form} form's submission`)
    // The page's own load of the answer too, or it can land after the next
    // navigation starts, which then reports the answer, not the form.
    yield* until(
      page.send("Runtime.evaluate", { expression: "location.pathname", returnByValue: true }).pipe(
        Effect.map(({ result }) => result.value === "/submitted"),
        Effect.orElseSucceed(() => false)
      ),
      `the ${form} form's answer loaded in the page`
    )
  }
  yield* Page.navigate(page, url, { maxWait: Duration.seconds(30), until: "load" })
  yield* typeInto(connection, page, "#typed", typed)
  const discovered = yield* Schema.decodeUnknownEffect(Discovered)(yield* evaluate(page, "window.discover([])"))
  const prompted = yield* Schema.decodeUnknownEffect(Prompted)(yield* evaluate(page, "window.prompted()", true))
  const started = yield* Schema.decodeUnknownEffect(Started)(yield* evaluate(page, "window.started()", true))
  const pdfText = yield* Schema.decodeUnknownEffect(PdfText)(yield* evaluate(page, "window.readPdf()"))
  const components = yield* askComponents(page)
  const shared = yield* share(connection, page)
  const stored = yield* storedShares(userDataDir, ownSession)
  const download = yield* downloadEnd(page, evaluate(page, `document.getElementById("download").click()`))
  yield* until(downloaded(requests, session), "the executable's download")
  return { ...discovered, prompted, started, pdfText, components, shared, stored, download }
})

/**
 * Serves, on the echo server's address, a port whose TLS always fails: it
 * answers a browser's first message with plain HTTP, as a network that
 * intercepts a connection would, which Chromium reads as
 * `net::ERR_SSL_PROTOCOL_ERROR`, and gives the port. That error is among
 * what makes Chromium check for a captive portal, with a certificate error,
 * a timeout and a load that takes over 30 seconds.
 */
const serveFailingTls = Effect.fn("PhoneHome.serveFailingTls")(function*() {
  const server = createServer((socket) => {
    // The browser resets the connection once it reads the plain HTTP; a
    // socket's error with no listener would end the test's process.
    socket.on("error", () => {})
    socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"))
  })
  return yield* listenOn(server, addresses.echo.v4, "the failing TLS server")
})

/** How long each of `failLoads`'s loads may take to fail. */
const failingLoadWait = Duration.seconds(30)

/**
 * Loads each of `urls` in a new page that `open` makes, as a person would
 * after using the first page, and gives how each ended, as one of: the
 * network error it failed with; the tag of any other failure, such as
 * `PageCrashed`; `loaded`; or `not loaded`, for one still loading after
 * `failingLoadWait`. A failed load of the page itself is what starts some of
 * Chromium's requests of its own: they then run while the browser is
 * watched.
 */
const failLoads = Effect.fn("PhoneHome.failLoads")(function*<E, R>(
  open: Effect.Effect<Page.Page, E, R>,
  urls: ReadonlyArray<string>
) {
  const reasons: Array<string> = []
  for (const url of urls) {
    const page = yield* open
    reasons.push(
      yield* Page.navigate(page, url, { maxWait: failingLoadWait, until: "load" }).pipe(
        Effect.match({
          onFailure: (error) => error._tag === "NavigationError" ? error.reason : error._tag,
          onSuccess: (navigation) => navigation.loaded ? "loaded" : "not loaded"
        })
      )
    )
  }
  return reasons
})

/** The histogram in which Chromium counts main-frame navigations to another page, by scheme. */
const navigationsByScheme = "Navigation.MainFrameSchemeDifferentPage2"

/** HTTPS, in Chromium's enumeration of schemes for `navigationsByScheme`. */
const httpsScheme = 2

/**
 * How many main-frame navigations to another HTTPS page the browser counted,
 * and how many of them went to a host that `net::IsHostnameNonUnique` calls
 * non-unique: an address that is not publicly routable, or a name under no
 * public suffix, such as one under `.test`. Chromium keeps these histograms
 * in memory whether or not it reports them.
 */
const httpsNavigations = Effect.fn("PhoneHome.httpsNavigations")(function*(connection: Connection.Connection) {
  const counted = Effect.fn("PhoneHome.counted")(function*(name: string) {
    return (yield* histogramBuckets(connection, name))
      .filter((bucket) => bucket.low <= httpsScheme && httpsScheme < bucket.high)
      .reduce((sum, bucket) => sum + bucket.count, 0)
  })
  return {
    all: yield* counted(navigationsByScheme),
    nonUnique: yield* counted(`${navigationsByScheme}NonUniqueHostname`)
  }
})

/** The readings so far of a browser's sockets, as `Machine` reads them. */
interface SocketReadings {
  /** Those that listen off the loopback. */
  readonly listening: Effect.Effect<Readings>
  /** Those connected to a host off the loopback, which only macOS reads. */
  readonly connected: Effect.Effect<Readings>
}

/** How a control's browser differs from the Engine's, and how long it is watched or what for. */
interface Control {
  readonly settings?: Browser.RequestSettings
  readonly webRtcPolicy?: Browser.WebRtcPolicy
  /** Switches beside the Engine's. */
  readonly switches?: ReadonlyArray<string>
  /** The Engine's switches to leave out. */
  readonly droppedSwitches?: ReadonlyArray<string>
  /**
   * How long to watch the browser after `use`, `watchedFor` by default, or
   * what to watch for, given the readings so far of its sockets: waited for
   * within a bound, after which the control's checks say what is missing.
   */
  readonly watch?:
    | Duration.Input
    | ((
      sockets: SocketReadings
    ) => Effect.Effect<boolean, unknown, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>)
}

/**
 * Starts a browser as the Engine starts it, or as `control` says, with its
 * NetLog, trusting the echo server's certificate by `pin`. Runs `use` in a
 * scope of its own, watches the browser, then closes that scope, and with it
 * any Session `use` made, as the Engine closes a Session before its browser,
 * waits for `sessionsRemoved` of the Sessions the browser lists then, then
 * closes the browser and reads its NetLog, which Chromium completes as it
 * exits. Returns what `use` returned, what the NetLog names, the readings of
 * its processes' sockets, as `machine` reads them (what they found and why
 * any failed): those that listen off the loopback, and on macOS those
 * connected to a host off it, each taken every 250 milliseconds from when it
 * first answers until its Sessions have closed and been removed, right
 * before it is asked to close, or until the case fails should either wait
 * of `sessionsRemoved` miss its bound of 10 seconds; what Chromium
 * still stores for shares then, as `storedShares` reads it; its HTTPS
 * navigations as `httpsNavigations` counts them; and its exit code.
 * With `XRIO_NETLOG_DIR`, the NetLog is written there, as `<name>.json`, so
 * that it is kept whatever happens.
 */
const runBrowser = Effect.fn("PhoneHome.runBrowser")(
  function*<A, E, R>(
    machine: Machine,
    name: string,
    pin: string,
    use: (started: Started) => Effect.Effect<A, E, R>,
    control: Control = {}
  ) {
    const fileSystem = yield* FileSystem.FileSystem
    const kept = process.env["XRIO_NETLOG_DIR"]
    if (kept !== undefined) yield* fileSystem.makeDirectory(kept, { recursive: true })
    const directory = kept ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-phone-home-" }))
    const netLog = `${directory}/${name}.json`
    const browser = yield* startAsTheEngine({
      pin,
      ...(control.webRtcPolicy === undefined ? {} : { webRtcPolicy: control.webRtcPolicy }),
      ...(control.settings === undefined ? {} : { settings: control.settings }),
      ...(control.droppedSwitches === undefined ? {} : { droppedSwitches: control.droppedSwitches }),
      switches: [...(control.switches ?? []), `--log-net-log=${netLog}`]
    })
    const listening = yield* poll(machine.listening(browser.pid))
    const connecting = yield* poll(machine.connected(browser.pid))
    const useScope = yield* Effect.acquireRelease(Scope.make(), (scope, exit) => Scope.close(scope, exit))
    const used = yield* use(browser).pipe(Scope.provide(useScope))
    if (typeof control.watch === "function") {
      yield* readUntil(control.watch({ listening: listening.seen, connected: connecting.seen }))
    } else yield* Effect.sleep(control.watch ?? watchedFor)
    const { browserContextIds } = yield* browser.connection.send("Target.getBrowserContexts")
    yield* Scope.close(useScope, Exit.void)
    yield* sessionsRemoved(browser.userDataDir, browserContextIds)
    const sharesLeft = yield* storedShares(browser.userDataDir)
    const listened = yield* listening.stop
    const connected = yield* connecting.stop
    const navigated = yield* httpsNavigations(browser.connection)
    yield* browser.connection.send("Browser.close").pipe(Effect.ignore)
    const closed = Date.now()
    const exitCode = yield* browser.exitCode.pipe(
      Effect.timeoutOrElse({
        duration: exitBound,
        orElse: () =>
          Effect.die(`The ${name} browser did not exit within ${Duration.format(exitBound)} of Browser.close`)
      }),
      Effect.tap(() => Effect.logInfo(`The ${name} browser exited ${Date.now() - closed} ms after Browser.close`))
    )
    const reading = Destinations.read(yield* Schema.decodeEffect(NetLog)(yield* fileSystem.readFileString(netLog)))
    return { name, used, netLog: reading, listened, connected, sharesLeft, navigated, exitCode }
  },
  Effect.scoped
)

/** The exit, resolving the page's name and the other name to the echo server, which records each target asked for. */
const serveExit = Effect.fn("PhoneHome.serveExit")(function*() {
  const targets: Array<string> = []
  const { port } = yield* serveProxy((request) => targets.push(request.target), {
    names: new Map([[pageName, addresses.echo.v4], [otherName, addresses.echo.v4]]),
    sourceV4: addresses.exit.v4,
    sourceV6: addresses.exit.v6
  })
  return { port, targets }
})

/**
 * A Fresh Session through the exit as its Proxy Source, as the Engine makes
 * one: with a Windows Persona where the browser presents Personas, and
 * otherwise, as on macOS, with none, the Session presenting the machine.
 */
const sessionContext = Effect.fn("PhoneHome.sessionContext")(
  function*({ connection, version }: Started, exitPort: number) {
    const relay = yield* Relay.Relay
    const { proxyServer } = yield* relay.open({
      _tag: "ProxySource",
      url: `http://user-session-phone-home:secret@127.0.0.1:${exitPort}`
    })
    return yield* BrowserContext.make(connection, {
      proxyServer,
      // Where Sessions present the machine, as the Engine makes one there:
      // through the same command, with no Persona.
      session: SessionPool.presentsPersonasOn(process.platform) ? windowsSession(version) : {}
    })
  }
)

/**
 * Whether the browser contacts any host of its own accord: an idle browser,
 * and one whose page, in a Session on a public host or in the regular profile
 * on a local one, is used as a person would use it, a file downloaded from it,
 * a PDF of only an image opened in it, the calls that ask the component
 * updater for a component and a file shared through `navigator.share()`
 * among that, and then fails to load
 * a page whose TLS fails and a page whose name does not resolve, may contact
 * no host but the page's. Each browser is launched as the Engine launches it,
 * and several witnesses watch it, each of which a control shows can fail:
 *
 * - its NetLog: every destination in the fields that name one, which hold
 *   every connection and datagram of its network service and what asked
 *   for each, must be the page's or the machine's own loopback, where the
 *   Relay and the test's servers listen, or the name a failed load asked
 *   for, and in the regular profile the machine's resolvers, which it asks
 *   for that name;
 * - the exit: a Session's proxy may be asked for the page's host and the
 *   Session's failed name alone;
 * - the machine's witnesses, which `Machine.ts` describes for each system:
 *   no name may be looked up but the regular profile's failed name, no
 *   packet may leave the machine, from before the browsers start until
 *   after they exit, which also covers the browser process, whose own
 *   NetLog `--log-net-log` does not record, and the moments before the
 *   network service's NetLog starts, no socket of the browser's processes
 *   may listen off the loopback, read every 250 milliseconds, and no
 *   multicast group may be joined, as discovery of devices on the local
 *   network would do; and on macOS and Windows, where the loopback is the
 *   machine's and not the test's alone, no packet may reach a port on it
 *   that none of the test's servers listens on, and no socket may be
 *   connected to a host off it; and on macOS, no background download may
 *   be started for the browser.
 *
 * On Linux the browsers run in a network namespace from `network.sh`, which
 * only the test uses. On macOS and Windows they run on the machine's own
 * network, alone on it, and the machine's witnesses read the whole machine.
 *
 * Limits, on all three: work Chromium schedules further away than the watch, and
 * a socket opened and closed between two readings without sending anything,
 * are not seen; and a Session's download does not reach Chrome's download
 * protection in headless mode, whose save prompt for an off-the-record
 * profile cancels it before the check Chrome makes as a download completes,
 * so only the regular profile's download is checked there. Allowing the
 * Session's download through `Browser.setDownloadBehavior` would not reach
 * it either: DevTools' download handling, which that puts in Chrome's place,
 * completes a download without that check.
 *
 * On Linux also: Chromium offers no Web Share there, so the share's Safe
 * Browsing check is held on macOS and Windows.
 *
 * On Windows also: the browser is not cut off, so a request it makes leaves
 * the machine; the witnesses' readings are polled, so a group joined and
 * left, or a socket opened and closed, between two readings is not seen; a
 * group another process holds, which the browser's join adds nothing to in
 * `netsh`'s listing; a lookup Windows's own resolver makes for the
 * browser, which the audit records as that service's; and a lookup whose
 * name the capture cannot read, as one over DNS-over-HTTPS would be, which
 * the Engine gives the browser no server for.
 *
 * On macOS also: the browser is not cut off, so a request it makes leaves
 * the Mac; a lookup another service makes for the browser,
 * which the system log gives as that service's, though its answer carries
 * the browser; syspolicyd's check of a new build at its first launch; every
 * other service the browser may ask, such as locationd, which was not
 * measured, and whose requests the capture counts only if the system marks
 * them with the browser, as it does trustd's; a group another
 * process holds, such as mDNS's, which the browser's join adds nothing to in
 * `netstat`'s listing; and a group another process joins during the watch,
 * which fails the check. And a shared file goes no further than the
 * system's share picker, which, in Chromium's source, the browser hands it
 * to after its Safe Browsing check, and which a headless browser shows no
 * one: the case reads only that the share still waits after
 * `shareAnswerBound`, and whatever a target chosen in the picker would do
 * is not reached. While a Session lives, each of its documents can hold one
 * such pending share, of at most 10 files and 50 MiB, in that Session's
 * directory, which is removed with the Session.
 */
layer(
  Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] })), Layer.provideMerge(NodeServices.layer)),
  { excludeTestServices: true }
)("Phone home", (it) => {
  it.effect.skipIf(!machineRunsHere)(
    "an idle browser, and one using a public page in a Session or a local one in the regular profile, then failing loads, contact no host but the page's",
    () =>
      Effect.gen(function*() {
        const machine = yield* machineHere()
        yield* machine.controls(controlName)
        const echo = yield* serveEcho(formsPage)
        const exit = yield* serveExit()
        const failingTlsPort = yield* serveFailingTls()
        const sessionUrl = `https://${pageName}:${echo.port}/page?session=session`
        const regularUrl = `https://${addresses.echo.v4}:${echo.port}/page?session=regular`
        const sessionFailing = [`https://${pageName}:${failingTlsPort}/`, `https://${absentName}/`]
        const regularFailing = [`https://${addresses.echo.v4}:${failingTlsPort}/`, `https://${missingName}/`]
        const watch = yield* machine.watch

        const [idle, session, regular] = yield* Effect.all([
          runBrowser(machine, "idle", echo.pin, () => Effect.void),
          runBrowser(machine, "session", echo.pin, (started) =>
            Effect.gen(function*() {
              const context = yield* sessionContext(started, exit.port)
              const opened = yield* Page.open(context)
              const used = yield* usePage(
                started.connection,
                opened,
                sessionUrl,
                echo.requests,
                "session",
                started.userDataDir,
                context.id
              )
              return { ...used, failed: yield* failLoads(Page.open(context), sessionFailing) }
            })),
          runBrowser(machine, "regular", echo.pin, ({ connection, userDataDir }) =>
            Effect.gen(function*() {
              const opened = yield* openRegularPage(connection, regularUrl)
              const used = yield* usePage(connection, opened, regularUrl, echo.requests, "regular", userDataDir)
              return { ...used, failed: yield* failLoads(openBlankRegularPage(connection), regularFailing) }
            }))
        ], { concurrency: "unbounded" })

        // The test's own lookups: its control, and the regular profile's
        // lookup of the missing name.
        const seen = yield* watch.stop([controlName, missingName])
        yield* Effect.logInfo(
          `What the pages read: ${JSON.stringify({ session: session.used, regular: regular.used })}`
        )
        yield* Effect.logInfo(
          `HTTPS navigations: ${JSON.stringify({ session: session.navigated, regular: regular.navigated })}`
        )
        // Each page loaded through its route, and its NetLog saw it, or the
        // silence of everything else would mean nothing.
        for (const [browser, host] of [[session, pageName], [regular, addresses.echo.v4]] as const) {
          assert.isTrue(
            browser.netLog.destinations.some((destination) =>
              destination.event === "URL_REQUEST_START_JOB" && destination.host === host
            ),
            `The ${browser.name} NetLog does not show the page's request`
          )
        }
        assert.isNotEmpty(exit.targets, "The Session's page did not go through the exit")
        // The regular profile's download completed, through Chrome's download
        // protection, which checks a download as it completes. On Windows,
        // Chrome holds a `.exe` clicked on a site not visited before, as every
        // site is to a new profile, until the user keeps it, after the check
        // has started (`IsDownloadReadyForCompletion` starts
        // `MaybeCheckClientDownload` before the hold, in
        // `chrome_download_manager_delegate.cc`), and the held download ends
        // canceled, as three runs on a hosted runner read it. A Session's is
        // canceled before it, by headless mode's save prompt, so that check
        // does not see it. A Session's download that ends otherwise may have
        // been handled by another delegate, as one DevTools puts in Chrome's
        // place would: this case must then be made to read which delegate
        // handled it, and whether download protection ran.
        assert.deepStrictEqual(
          { session: session.used.download, regular: regular.used.download },
          { session: "canceled", regular: process.platform === "win32" ? "canceled" : "completed" },
          "The downloads did not end as the case expects: the regular profile's completes through Chrome's " +
            "download protection, or on Windows is held and canceled after its check, and a Session's, canceled " +
            "before it, now ends otherwise; read which delegate " +
            "handled it, and whether download protection ran"
        )
        // Each call the component updater answers reached the browser and
        // ended as `componentCalls` says, or its silence would mean nothing.
        const componentAnswers = Object.fromEntries(componentCalls.map((call) => [call.name, call.answer]))
        assert.deepStrictEqual(
          { session: session.used.components, regular: regular.used.components },
          { session: componentAnswers, regular: componentAnswers },
          "The calls the component updater answers did not end as they do as the Engine starts the browser"
        )
        // Where Chromium offers Web Share, the shared file reached its Safe
        // Browsing check, which the browser counted as it answered, or the
        // silence of everything else would not cover that check.
        assert.deepStrictEqual(
          { session: session.used.shared, regular: regular.used.shared },
          { session: sharedAsExpected, regular: sharedAsExpected },
          "The shared file did not reach Web Share's Safe Browsing check as the case expects"
        )
        // Where Chromium stored the shared file while the share waited, and
        // what was left of it once the Session had closed: a Session's, in
        // its own directory alone, is gone with it, while the regular
        // profile's, still open, shows that what is left can be read.
        assert.deepStrictEqual(
          {
            session: { whileOpen: session.used.stored, afterClosing: session.sharesLeft },
            regular: { whileOpen: regular.used.stored, afterClosing: regular.sharesLeft }
          },
          storedAsExpected,
          "The shared file was not stored where the case expects, or a Session's was left once it had closed"
        )
        // Each failed load failed as it was made to, at TLS and at the name,
        // or the requests Chromium makes after such failures would not be
        // asked for. Through a proxy, the exit's refusal of the name is a
        // failed tunnel, not a failed resolution.
        assert.deepStrictEqual(
          { session: session.used.failed, regular: regular.used.failed },
          {
            session: ["net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_TUNNEL_CONNECTION_FAILED"],
            regular: ["net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_NAME_NOT_RESOLVED"]
          },
          "The failing loads did not fail as they were made to"
        )
        // Chromium classed the Session's page as public and unique, or the
        // work it does only for such pages would go unchecked, and the
        // regular profile's, on a loopback address, as non-unique. The
        // controls show a Session's navigation to a `.test` name counted as
        // non-unique, so a count of none here is the page's classification,
        // not a histogram that records nothing for a Session.
        assert.isAbove(session.navigated.all, 0, "The Session's browser counted no navigation to its page")
        assert.strictEqual(session.navigated.nonUnique, 0, "Chromium classed the Session's page as non-unique")
        assert.isAbove(
          regular.navigated.nonUnique,
          0,
          "Chromium counted no navigation of the regular profile's to a non-unique host"
        )
        // The regular profile looks the missing name up at the machine's
        // resolvers, so the NetLog may name them as well as the name. Any
        // other lookup still shows by its own name in the NetLog, and to the
        // machine's witnesses.
        const browsers = [
          [idle, []],
          [session, [pageName, absentName]],
          [regular, [addresses.echo.v4, missingName, ...nameservers()]]
        ] as const
        const domains = searchDomains()
        const findings: Record<string, unknown> = {
          exitCodes: browsers.map(([browser]) => `${browser.name}: ${browser.exitCode}`),
          ...Object.fromEntries(browsers.map(([browser, pageHosts]) => [browser.name, {
            elsewhere: Destinations.described(
              Destinations.elsewhere(browser.netLog, pageHosts).map((destination) => ({
                ...destination,
                host: withoutSearchDomains(destination.host, domains)
              }))
            ),
            unread: browser.netLog.unread,
            listened: asFindings(browser.listened),
            connected: asFindings(browser.connected)
          }])),
          exitTargets: exit.targets.filter((target) => {
            const host = Destinations.hostOf(target)
            return host !== pageName && host !== absentName
          }),
          machine: seen
        }
        yield* Effect.logInfo(
          `Connected only: ${
            JSON.stringify(browsers.map(([browser]) => Destinations.described(browser.netLog.connectedOnly)))
          }`
        )
        assert.deepStrictEqual(findings, {
          exitCodes: ["idle: 0", "session: 0", "regular: 0"],
          idle: { elsewhere: [], unread: [], listened: [], connected: [] },
          session: { elsewhere: [], unread: [], listened: [], connected: [] },
          regular: { elsewhere: [], unread: [], listened: [], connected: [] },
          exitTargets: [],
          machine: machine.quiet
        })
      }).pipe(Effect.scoped),
    { timeout: 300_000 }
  )

  it.effect.skipIf(!machineRunsHere)("each check fails for a browser that does send", () =>
    Effect.gen(function*() {
      const machine = yield* machineHere()
      const echo = yield* serveEcho(formsPage)
      const exit = yield* serveExit()
      const regularUrl = `https://${addresses.echo.v4}:${echo.port}/page?session=control`

      // A request of the browser's own: Autofill asks its server about the
      // page's forms once its server communication is on. Where the machine
      // does not cut the browser off, as on macOS, the request leaves it,
      // with the page's form signatures alone, and shows that the capture
      // and the connections witness, which reads the browser's connection
      // to the server, can fail. There the page also asks for a port on the
      // loopback that the test listened on and closed before the watch,
      // which shows that the capture can fail for a port no server of the
      // test's listens on.
      const closedPort = yield* Effect.scoped(listenOn(createServer(), addresses.echo.v4, "the port to close"))
      const closedPortSeen = (sent: ReadonlyArray<string>) =>
        sent.some((line) => line.includes(`to ${addresses.echo.v4}.${closedPort},`))
      const { asking, sentForAutofill } = yield* Effect.scoped(Effect.gen(function*() {
        const watch = yield* machine.watch
        const leftOrCutOff = Effect.map(
          watch.sent,
          (sent) => machine.cutsOff || (closedPortSeen(sent) && sent.some((line) => !closedPortSeen([line])))
        )
        const run = yield* runBrowser(machine, "Autofill", echo.pin, ({ connection }) =>
          Effect.gen(function*() {
            const opened = yield* openRegularPage(connection, regularUrl)
            if (!machine.cutsOff) {
              yield* evaluate(
                opened,
                `fetch("http://${addresses.echo.v4}:${closedPort}/", { mode: "no-cors" }).catch(() => "refused")`
              )
            }
            yield* until(
              Effect.zipWith(watch.lookedUp(autofillHost), leftOrCutOff, (lookedUp, left) => lookedUp && left),
              "a lookup of Autofill's server on the machine, and where the browser is not cut off, its request"
            )
          }), {
          settings: {
            ...Browser.requestSettings,
            disabledFeatures: Browser.requestSettings.disabledFeatures.filter((feature) =>
              feature !== "AutofillServerCommunication"
            )
          },
          // On Windows, over TCP: the request leaves the machine there, and its
          // QUIC socket on every address would read to the listener watch as
          // one that listens, which Windows lists without its far end.
          ...(process.platform === "win32" ? { switches: ["--disable-quic"] } : {}),
          watch: machine.cutsOff ? 0 : ({ connected }) => Effect.map(connected, ({ found }) => found.length > 0)
        })
        return { asking: run, sentForAutofill: yield* watch.sent }
      }))
      assert.isTrue(
        Destinations.elsewhere(asking.netLog, [addresses.echo.v4]).some(({ host }) => host === autofillHost),
        "The NetLog does not show Autofill's server"
      )
      if (!machine.cutsOff) {
        assert.isTrue(
          sentForAutofill.some((line) => !closedPortSeen([line])),
          `No packet of Autofill's request left the machine: ${JSON.stringify(sentForAutofill)}`
        )
        assert.isTrue(
          closedPortSeen(sentForAutofill),
          `No packet to the closed port on the loopback was seen: ${JSON.stringify(sentForAutofill)}`
        )
        assert.isNotEmpty(
          asking.connected.found,
          `No connection of Autofill's request was seen; failed readings: ${JSON.stringify(asking.connected.failed)}`
        )
      }

      // The component updater asking a server the user named, as it asks
      // Google's in Chrome: each of the page's calls, in a browser of its
      // own, makes it ask for a component, which its NetLog and the
      // machine's lookup witness see by the server's name. The name resolves
      // nowhere, so nothing is sent beyond its lookup.
      const asked = yield* Effect.forEach(componentCalls, (call) =>
        Effect.scoped(Effect.gen(function*() {
          const watch = yield* machine.watch
          const run = yield* runBrowser(
            machine,
            `component update, ${call.name}`,
            echo.pin,
            ({ connection }) =>
              Effect.flatMap(openRegularPage(connection, regularUrl), (opened) => askComponent(opened, call)),
            {
              switches: [`--component-updater=url-source=https://${updateServerName}/service/update2/json`],
              // Since Chromium 159 the Engine's switch against component
              // updates fails each on-demand update before any request, and
              // the On-Device AI setting, off by default in every build but
              // Google Chrome Stable, keeps the model's manifest from being
              // asked for at all: the control starts the updater as in Chrome
              // Stable, so that its silence is the patch's alone.
              droppedSwitches: ["--disable-component-update"],
              settings: {
                ...Browser.requestSettings,
                enabledFeatures: [...Browser.requestSettings.enabledFeatures, "OnDeviceAiDefaultEnabled"]
              },
              watch: () => watch.lookedUp(updateServerName)
            }
          )
          return {
            call: call.name,
            answer: run.used,
            inNetLog: Destinations.elsewhere(run.netLog, [addresses.echo.v4]).some(({ host }) =>
              host === updateServerName
            ),
            lookedUp: yield* watch.lookedUp(updateServerName)
          }
        })))
      assert.deepStrictEqual(
        asked.map(({ call, inNetLog, lookedUp }) => ({ call, inNetLog, lookedUp })),
        componentCalls.map((call) => ({ call: call.name, inNetLog: true, lookedUp: true })),
        `A call did not make the component updater ask the server it was given: ${JSON.stringify(asked)}`
      )

      // A Session's page asking its proxy for another host.
      const other = yield* runBrowser(machine, "other host", echo.pin, (started) =>
        Effect.gen(function*() {
          const opened = yield* Page.open(yield* sessionContext(started, exit.port))
          yield* Page.navigate(opened, `https://${pageName}:${echo.port}/page?session=other`, {
            maxWait: Duration.seconds(30),
            until: "load"
          })
          yield* evaluate(opened, `fetch("https://${otherName}:${echo.port}/echo?session=other", { mode: "no-cors" })`)
          yield* Page.navigate(opened, `https://${otherName}:${echo.port}/page?session=other`, {
            maxWait: Duration.seconds(30),
            until: "load"
          })
        }), { watch: 0 })
      // In the same Session, Chromium counted the page's own name as unique
      // and the other, under `.test`, as non-unique.
      assert.deepStrictEqual(
        other.navigated,
        { all: 2, nonUnique: 1 },
        "A Session's navigations were not counted by their hosts' classes"
      )
      assert.isTrue(
        Destinations.elsewhere(other.netLog, [pageName]).some(({ host }) => host === otherName),
        "The NetLog does not show the other host"
      )
      assert.isTrue(
        exit.targets.some((target) => Destinations.hostOf(target) === otherName),
        "The exit was not asked for the other host"
      )
    }).pipe(Effect.scoped), { timeout: 180_000 })

  it.effect.skipIf(!machineRunsHere)(
    "the sockets, packets and groups witnesses fail for a peer connection without the WebRTC policy",
    (test) =>
      Effect.gen(function*() {
        test.skip(!webRtcControlsRunHere, withoutHostWebRtc)
        const machine = yield* machineHere()
        const echo = yield* serveEcho(formsPage)
        const regularUrl = `https://${addresses.echo.v4}:${echo.port}/page?session=control`

        // A peer connection without the WebRTC policy, which gathers through a
        // STUN server off the machine, at an address reserved for
        // documentation, joins the mDNS group to name the local addresses it
        // hides, and listens on the any-address. On macOS, mDNSResponder
        // already holds that group, so the join adds nothing `netstat` lists:
        // there, the machine's controls show its group witness can fail.
        const { peer, sent, groups } = yield* Effect.scoped(Effect.gen(function*() {
          const watch = yield* machine.watch
          const run = yield* runBrowser(machine, "peer connection", echo.pin, ({ connection }) =>
            Effect.flatMap(
              openRegularPage(connection, regularUrl),
              (opened) => evaluate(opened, `window.discover(${JSON.stringify([{ urls: "stun:203.0.113.9:3478" }])})`)
            ), {
            webRtcPolicy: "default",
            watch: ({ listening }) =>
              Effect.gen(function*() {
                return (yield* watch.sent).length > 0 && (yield* listening).found.length > 0 &&
                  (!machine.seesEveryJoin || (yield* watch.joined).found.length > 0)
              })
          })
          return { peer: run, sent: yield* watch.sent, groups: yield* watch.joined }
        }))
        assert.isNotEmpty(sent, "No packet left the machine")
        assert.isNotEmpty(
          peer.listened.found,
          `No socket listened off the loopback; failed readings: ${JSON.stringify(peer.listened.failed)}`
        )
        if (machine.seesEveryJoin) {
          assert.isNotEmpty(
            groups.found,
            `No multicast group was joined; failed readings: ${JSON.stringify(groups.failed)}`
          )
        }
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
})
