// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { reportOf } from "./Report.ts"
import { listen } from "./Server.ts"
import { onLinux, skipAllUnless, withoutHostSpeech, withoutMachineVoices } from "./Skips.ts"
import { startSpeechDispatcher } from "./Speech.ts"

// Each Session speaks through a controller of its own, which has no speech
// service, so one Session's commands, pauses and speech reach no other's, and
// its utterances fail as in Chrome without one. The pages of one Session still
// share its controller, as the pages of one browser share Chrome's.

const buttonNames = ["speak", "speakAndPause", "pause", "resume", "cancel"] as const

const Reading = Schema.Struct({
  voices: Schema.Number,
  voicesChanged: Schema.Number,
  events: Schema.Array(Schema.Struct({ id: Schema.Number, type: Schema.String, error: Schema.String })),
  actions: Schema.Array(Schema.Struct({ name: Schema.String, trusted: Schema.Boolean, active: Schema.Boolean })),
  speaking: Schema.Boolean,
  paused: Schema.Boolean
})
type Reading = typeof Reading.Type

// The page records its own speech events in a DOM attribute, which the test
// reads without running script in the page.
const fixture = `<!doctype html>
  <div id="result"></div>
  ${
  buttonNames.map((name, index) =>
    `<button id="${name}" style="position:fixed;left:${
      10 + index * 110
    }px;top:10px;width:100px;height:40px" onclick="act('${name}',event)">${name}</button>`
  ).join("")
}
  <script>
  const events = [], actions = []; let nextId = 0, voicesChanged = 0;
  const result = document.querySelector('#result');
  function publish() {
    result.setAttribute('data-reading', JSON.stringify({ voices: speechSynthesis.getVoices().length, voicesChanged,
      events, actions, speaking: speechSynthesis.speaking, paused: speechSynthesis.paused }));
  }
  speechSynthesis.addEventListener('voiceschanged', () => { voicesChanged++; publish(); });
  function submit(pauseAtStart) {
    const id = ++nextId;
    // Three sentences ran about eight seconds unpaused on the clocked sink,
    // within the end wait, the suite's \`browserEventBound\`.
    const utterance = new SpeechSynthesisUtterance(pauseAtStart ? 'A native speech ownership control. '.repeat(3) : 'A local speech ownership control.');
    for (const type of ['start', 'end', 'error', 'pause', 'resume'])
      utterance.addEventListener(type, event => { events.push({id, type: event.type, error: event.error || ''}); publish(); });
    // Request pause at native start to avoid the host's CDP round trip.
    if (pauseAtStart) {
      utterance.addEventListener('start', () => speechSynthesis.pause(), { once: true });
    }
    speechSynthesis.speak(utterance);
  }
  function act(name, event) {
    actions.push({name, trusted: event.isTrusted, active: navigator.userActivation.isActive});
    if (name === 'speak' || name === 'speakAndPause') submit(name === 'speakAndPause');
    else speechSynthesis[name]();
    publish();
  }
  setInterval(publish, 10); publish();
  </script>`

const waitFor = Effect.fn("SpeechSessions.waitFor")(function*(
  page: Page.Page,
  predicate: (reading: Reading) => boolean
) {
  return yield* reportOf(page, Reading, { selector: "#result", attribute: "data-reading", accept: predicate })
})

/** The page's reading, once it has one. */
const read = (page: Page.Page) => waitFor(page, () => true)

const eventsOf = (reading: Reading, id: number) => reading.events.filter((event) => event.id === id)

const terminal = (reading: Reading, id: number) =>
  eventsOf(reading, id).some((event) => event.type === "end" || event.type === "error")

/** Clicks one of the page's buttons with trusted input, as a person would. */
const click = Effect.fn("SpeechSessions.click")(function*(
  connection: Connection.Connection,
  page: Page.Page,
  name: (typeof buttonNames)[number]
) {
  yield* connection.send("Target.activateTarget", { targetId: page.targetId })
  const { root } = yield* page.send("DOM.getDocument")
  const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${name}` })
  const { model } = yield* page.send("DOM.getBoxModel", { nodeId })
  const x = (model.content[0]! + model.content[2]!) / 2
  const y = (model.content[1]! + model.content[5]!) / 2
  yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
  const action = (yield* read(page)).actions.at(-1)
  assert.isDefined(action)
  assert.strictEqual(action.name, name)
  assert.isTrue(action.trusted)
  assert.isTrue(action.active)
})

/** The page's result for an utterance without a speech service. */
const failed = Effect.fn("SpeechSessions.failed")(function*(page: Page.Page, id: number) {
  const reading = yield* waitFor(page, (current) => terminal(current, id))
  assert.deepStrictEqual(eventsOf(reading, id), [{ id, type: "error", error: "synthesis-failed" }])
})

/** The utterance stays queued, with no event, for a second. */
const held = Effect.fn("SpeechSessions.held")(function*(page: Page.Page, id: number) {
  yield* Effect.sleep("1 second")
  const reading = yield* read(page)
  assert.deepStrictEqual(eventsOf(reading, id), [])
  assert.isTrue(reading.speaking)
})

const serveFixture = Effect.fn("SpeechSessions.serveFixture")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(fixture)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const openSessionPage = Effect.fn("SpeechSessions.openSessionPage")(function*(
  context: BrowserContext.BrowserContext,
  url: string
) {
  const page = yield* Page.open(context)
  const navigation = yield* Page.navigate(page, url, { maxWait: browserEventBound, until: "load" })
  assert.strictEqual(navigation.response?.status, 200)
  return page
})

type Launched = Effect.Success<ReturnType<typeof launch>>

/** Closes the browser, which must answer and then exit cleanly. */
const close = Effect.fn("SpeechSessions.close")(function*(connection: Launched) {
  yield* connection.send("Browser.getVersion", {})
  yield* connection.send("Browser.close", {})
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
})

layer(NodeServices.layer, { excludeTestServices: true })("Speech in the Engine's launch", (it) => {
  // The Engine gives the browser no speech service, so every utterance fails;
  // these cases check that one Session's commands change no other's result.
  const twoSessions = Effect.fn("SpeechSessions.twoSessions")(function*() {
    const url = yield* serveFixture()
    const connection = yield* launch()
    const contextA = yield* BrowserContext.make(connection)
    const contextB = yield* BrowserContext.make(connection)
    const a = yield* openSessionPage(contextA, url)
    const b = yield* openSessionPage(contextB, url)
    return { connection, contextA, a, b }
  })

  it.effect("a Session's pause holds no other Session's speech", () =>
    Effect.gen(function*() {
      const { connection, a, b } = yield* twoSessions()
      yield* click(connection, a, "pause")
      yield* click(connection, b, "speak")
      yield* failed(b, 1)
      // The pause still holds its own Session's speech until it resumes.
      yield* click(connection, a, "speak")
      yield* held(a, 1)
      yield* click(connection, a, "resume")
      yield* failed(a, 1)
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect("a Session's cancel leaves another Session's held speech", () =>
    Effect.gen(function*() {
      const { connection, a, b } = yield* twoSessions()
      yield* click(connection, b, "pause")
      yield* click(connection, b, "speak")
      yield* click(connection, a, "cancel")
      yield* held(b, 1)
      yield* click(connection, b, "resume")
      yield* failed(b, 1)
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect("a Session's resume leaves another Session paused", () =>
    Effect.gen(function*() {
      const { connection, a, b } = yield* twoSessions()
      yield* click(connection, b, "pause")
      yield* click(connection, b, "speak")
      // Blink sends a resume only from a page with an utterance of its own.
      yield* click(connection, a, "pause")
      yield* click(connection, a, "speak")
      yield* click(connection, a, "resume")
      yield* failed(a, 1)
      yield* held(b, 1)
      yield* click(connection, b, "resume")
      yield* failed(b, 1)
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect("ending a Session leaves another Session's held speech", () =>
    Effect.gen(function*() {
      const { connection, contextA, a, b } = yield* twoSessions()
      yield* click(connection, a, "pause")
      yield* click(connection, a, "speak")
      yield* click(connection, b, "pause")
      yield* click(connection, b, "speak")
      yield* connection.send("Target.disposeBrowserContext", { browserContextId: contextA.id })
      yield* held(b, 1)
      yield* click(connection, b, "resume")
      yield* failed(b, 1)
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect(
    "control: the pages of one Session share its speech, as a browser's pages do",
    () =>
      Effect.gen(function*() {
        const url = yield* serveFixture()
        const connection = yield* launch()
        const context = yield* BrowserContext.make(connection)
        const first = yield* openSessionPage(context, url)
        const second = yield* openSessionPage(context, url)
        yield* click(connection, first, "pause")
        yield* click(connection, first, "speak")
        yield* click(connection, second, "speak")
        yield* held(first, 1)
        yield* held(second, 1)
        yield* click(connection, first, "resume")
        yield* failed(first, 1)
        yield* failed(second, 1)
        yield* close(connection)
      }).pipe(Effect.scoped)
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Speech with a speech service on the host", (it) => {
  skipAllUnless(onLinux, withoutHostSpeech)
  const launchWithSpeech = Effect.fn("SpeechSessions.launchWithSpeech")(function*() {
    const runtimeDirectory = yield* startSpeechDispatcher()
    return yield* launch(["--enable-speech-dispatcher"], undefined, { XDG_RUNTIME_DIR: runtimeDirectory })
  })

  it.effect(
    "a Session never speaks through the host's service, which the regular profile still does",
    () =>
      Effect.gen(function*() {
        const url = yield* serveFixture()
        const connection = yield* launchWithSpeech()
        const regular = yield* openRegularPage(connection, url)
        assert.strictEqual(regular.navigation.response?.status, 200)
        yield* click(connection, regular, "speak")
        const spoken = yield* waitFor(regular, (reading) => terminal(reading, 1))
        assert.deepStrictEqual(eventsOf(spoken, 1).map((event) => event.type), ["start", "end"])

        const session = yield* openSessionPage(yield* BrowserContext.make(connection), url)
        yield* click(connection, session, "speak")
        yield* failed(session, 1)
        yield* close(connection)
      }).pipe(Effect.scoped)
  )

  it.effect("the regular profile's paused native speech holds no Session's speech", () =>
    Effect.gen(function*() {
      const url = yield* serveFixture()
      const connection = yield* launchWithSpeech()
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(regular.navigation.response?.status, 200)
      yield* click(connection, regular, "speakAndPause")
      yield* waitFor(regular, (reading) => {
        assert.isFalse(terminal(reading, 1), `native speech ended before pause: ${JSON.stringify(reading.events)}`)
        return eventsOf(reading, 1).some((event) => event.type === "pause")
      })

      const session = yield* openSessionPage(yield* BrowserContext.make(connection), url)
      yield* click(connection, session, "speak")
      yield* failed(session, 1)

      yield* click(connection, regular, "resume")
      const resumed = yield* waitFor(regular, (reading) => terminal(reading, 1))
      assert.deepStrictEqual(eventsOf(resumed, 1).map((event) => event.type), ["start", "pause", "resume", "end"])
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect("a Session's first speech fires no voiceschanged in another Session's pages", () =>
    Effect.gen(function*() {
      // A Session with a Persona lists its voices without the host's service,
      // so the first speech in the browser is what would start loading it.
      const url = yield* serveFixture()
      const connection = yield* launchWithSpeech()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const session = windowsSession(product.replace(/^[^/]*\//, ""))
      const a = yield* openSessionPage(yield* BrowserContext.make(connection, { session }), url)
      const b = yield* openSessionPage(yield* BrowserContext.make(connection, { session }), url)
      const listed = yield* waitFor(b, (reading) => reading.voicesChanged > 0)
      assert.isAbove(listed.voices, 0)

      yield* click(connection, a, "speak")
      yield* waitFor(a, (reading) => terminal(reading, 1))
      yield* Effect.sleep("1 second")
      assert.strictEqual((yield* read(b)).voicesChanged, listed.voicesChanged)
      yield* close(connection)
    }).pipe(Effect.scoped))
})

const VoiceLists = Schema.Struct({
  lists: Schema.Array(Schema.Struct({ local: Schema.Array(Schema.String), remote: Schema.Number }))
})

// The page records each voice list it is given: the one it reads at once, if
// it has any, and each with `voiceschanged`.
const voicesFixture = `<!doctype html>
  <div id="result"></div>
  <script>
  const lists = [];
  const result = document.querySelector('#result');
  function record() {
    const voices = speechSynthesis.getVoices();
    lists.push({ local: voices.filter(voice => voice.localService).map(voice => voice.name),
      remote: voices.filter(voice => !voice.localService).length });
    result.setAttribute('data-lists', JSON.stringify({ lists }));
  }
  speechSynthesis.addEventListener('voiceschanged', record);
  if (speechSynthesis.getVoices().length > 0) record();
  result.setAttribute('data-lists', JSON.stringify({ lists }));
  </script>`

const serveVoicesFixture = Effect.fn("SpeechSessions.serveVoicesFixture")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(voicesFixture)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

/** The page's voice lists, once it has been given one. */
const listsOf = (page: Page.Page) =>
  reportOf(page, VoiceLists, { selector: "#result", attribute: "data-lists", accept: ({ lists }) => lists.length > 0 })

// Google Chrome's network voices, which a Session lists after its own.
const networkVoices = 19

// Longer than the machine's platform takes to read its voices after the
// browser starts. On a hosted Windows runner, Google Chrome 158 gave its
// first page the machine's voices 9 to 97 ms after the network voices, which
// it lists at once.
const machineVoicesRead = "2 seconds"

layer(NodeServices.layer, { excludeTestServices: true })("The voices of a Session that presents the machine", (it) => {
  skipAllUnless(!onLinux, withoutMachineVoices)

  it.effect("a Session without a Persona lists the machine's voices, as the regular profile does", () =>
    Effect.gen(function*() {
      const url = yield* serveVoicesFixture()
      const connection = yield* launch()
      const regular = yield* openRegularPage(connection, url)
      assert.strictEqual(regular.navigation.response?.status, 200)
      const machine = (yield* listsOf(regular)).lists.at(-1)!
      // A machine with no voice would show nothing here.
      assert.isNotEmpty(machine.local)

      const session = yield* openSessionPage(yield* BrowserContext.make(connection, { session: {} }), url)
      const listed = (yield* listsOf(session)).lists.at(-1)!
      assert.deepStrictEqual(listed, { local: machine.local, remote: networkVoices })
      yield* close(connection)
    }).pipe(Effect.scoped))

  it.effect("a Session's first list holds the machine's voices whether or not anything asked for them first", () =>
    Effect.gen(function*() {
      // The browser reads the machine's voices as it starts, so a Session that
      // asks first is told them once, in its first list, as one that asks
      // after the regular profile is. Were they read when first asked for, the
      // first to ask would be told the network voices alone, then the
      // machine's in a second list, and so learn that nothing had asked.
      const url = yield* serveVoicesFixture()
      const first = yield* launch()
      yield* Effect.sleep(machineVoicesRead)
      const firstPage = yield* openSessionPage(yield* BrowserContext.make(first, { session: {} }), url)
      yield* listsOf(firstPage)
      // Time for a second list, were one to come.
      yield* Effect.sleep("1 second")
      const alone = yield* listsOf(firstPage)
      yield* close(first)

      const second = yield* launch()
      yield* Effect.sleep(machineVoicesRead)
      yield* listsOf(yield* openRegularPage(second, url))
      const afterRegular = yield* listsOf(
        yield* openSessionPage(yield* BrowserContext.make(second, { session: {} }), url)
      )
      yield* close(second)

      assert.lengthOf(alone.lists, 1)
      assert.isNotEmpty(alone.lists[0]!.local)
      assert.deepStrictEqual(alone.lists, afterRegular.lists)
    }).pipe(Effect.scoped))
})
