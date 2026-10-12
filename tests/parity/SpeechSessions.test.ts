// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { startSpeechDispatcher } from "./Speech.ts"

const buttonNames = ["speak", "speakAndPause", "resume"] as const

const Reading = Schema.fromJsonString(Schema.Struct({
  voices: Schema.Number,
  events: Schema.Array(Schema.Struct({ id: Schema.Number, type: Schema.String, error: Schema.String })),
  actions: Schema.Array(Schema.Struct({ name: Schema.String, trusted: Schema.Boolean, active: Schema.Boolean })),
  speaking: Schema.Boolean,
  paused: Schema.Boolean
}))

const read = Effect.fn("SpeechSessions.read")(function*(page: Page.Page) {
  const { root } = yield* page.send("DOM.getDocument")
  const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#result" })
  assert.isAbove(nodeId, 0)
  const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
  const index = attributes.indexOf("data-reading")
  assert.isAtLeast(index, 0)
  return yield* Schema.decodeEffect(Reading)(attributes[index + 1]!)
})

const terminalEvent = (reading: Schema.Schema.Type<typeof Reading>, id = 1) =>
  reading.events.some((event) => event.id === id && (event.type === "end" || event.type === "error"))

const waitFor = Effect.fn("SpeechSessions.waitFor")(function*(
  page: Page.Page,
  predicate: (reading: Schema.Schema.Type<typeof Reading>) => boolean
) {
  return yield* Effect.gen(function*() {
    while (true) {
      const reading = yield* read(page)
      if (predicate(reading)) return reading
      yield* Effect.sleep("10 millis")
    }
  }).pipe(Effect.timeout("10 seconds"))
})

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
  const reading = yield* read(page)
  const action = reading.actions.at(-1)
  assert.isDefined(action)
  assert.strictEqual(action.name, name)
  assert.isTrue(action.trusted)
  assert.isTrue(action.active)
})

const setup = Effect.fn("SpeechSessions.setup")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
      <div id="result"></div>
      ${
      buttonNames.map((name, index) =>
        `<button id="${name}" style="position:fixed;left:${
          10 + index * 110
        }px;top:10px;width:100px;height:40px" onclick="act('${name}',event)">${name}</button>`
      ).join("")
    }
      <script>
      const events = [], actions = []; let nextId = 0;
      const result = document.querySelector('#result');
      function publish() {
        result.setAttribute('data-reading', JSON.stringify({ voices: speechSynthesis.getVoices().length,
          events, actions, speaking: speechSynthesis.speaking, paused: speechSynthesis.paused }));
      }
      function submit(pauseAtStart) {
        const id = ++nextId;
        // Three sentences ran about eight seconds unpaused on the clocked sink,
        // within the ten-second end wait. Under load, pause requests delayed
        // by seven seconds still reached native pause before end.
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
        if (name === 'resume') speechSynthesis.resume();
        else submit(name === 'speakAndPause');
        publish();
      }
      setInterval(publish, 10); publish();
      </script>`)
  })
  const url = `http://127.0.0.1:${yield* listen(server)}/`
  const runtimeDirectory = yield* startSpeechDispatcher()
  const connection = yield* launch(["--enable-speech-dispatcher"], undefined, { XDG_RUNTIME_DIR: runtimeDirectory })
  const contextA = yield* BrowserContext.make(connection)
  const contextB = yield* BrowserContext.make(connection)
  const open = Effect.fn("SpeechSessions.open")(function*(context: BrowserContext.BrowserContext) {
    const page = yield* Page.open(context)
    const navigation = yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })
    assert.strictEqual(navigation.response?.status, 200)
    const { root } = yield* page.send("DOM.getDocument")
    const { nodeId: resultNode } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#result" })
    assert.isAbove(resultNode, 0)
    return page
  })
  const a = yield* open(contextA)
  const b = yield* open(contextB)
  yield* waitFor(b, (reading) => reading.voices > 0)
  return { connection, contextA, a, b }
})

const active = Effect.fn("SpeechSessions.active")(function*(page: Page.Page, id = 1) {
  const snapshot = yield* waitFor(
    page,
    (reading) => reading.events.some((event) => event.id === id && event.type === "start")
  )
  assert.isFalse(terminalEvent(snapshot, id), "native speech remains active at start")
  return snapshot
})

const normal = Effect.fn("SpeechSessions.normal")(function*(page: Page.Page, id = 1) {
  const snapshot = yield* waitFor(page, (reading) => terminalEvent(reading, id))
  const events = snapshot.events.filter((event) => event.id === id)
  assert.isTrue(events.some((event) => event.type === "start"))
  assert.isTrue(events.some((event) => event.type === "end"))
  assert.isFalse(events.some((event) => event.type === "error"), JSON.stringify(events))
  return snapshot
})

layer(NodeServices.layer, { excludeTestServices: true })("Speech Session destruction", (it) => {
  for (const queued of [true, false]) {
    it.effect(
      queued
        ? "destroying a Session with queued speech preserves another Session's paused speech"
        : "control: destroying an empty Session preserves another Session's paused speech",
      () =>
        Effect.gen(function*() {
          const { connection, contextA, a, b } = yield* setup()
          yield* click(connection, b, "speakAndPause")
          yield* active(b)
          yield* waitFor(b, (reading) => {
            assert.isFalse(
              terminalEvent(reading),
              `native speech ended before pause: ${JSON.stringify(reading.events)}`
            )
            return reading.events.some((event) => event.type === "pause")
          })
          if (queued) {
            yield* click(connection, a, "speak")
            // Renderer state does not order browser enqueueing and disposal.
            // Matching Chrome failed this path in the measured run; the
            // controller test covers pending deletion deterministically.
            const pending = yield* read(a)
            assert.isTrue(pending.speaking)
            assert.isEmpty(pending.events)
          }
          const paused = yield* read(b)
          assert.isTrue(paused.paused)
          assert.isFalse(terminalEvent(paused))
          yield* connection.send("Target.disposeBrowserContext", { browserContextId: contextA.id })
          yield* click(connection, b, "resume")
          yield* waitFor(b, (reading) => {
            assert.isFalse(
              reading.events.some((event) => event.id === 1 && event.type === "error"),
              JSON.stringify(reading.events)
            )
            return reading.events.some((event) => event.id === 1 && event.type === "resume")
          })
          yield* normal(b)
          yield* click(connection, b, "speak")
          yield* normal(b, 2)
          yield* connection.send("Browser.getVersion", {})
          yield* connection.send("Browser.close", {})
          assert.strictEqual(yield* connection.exitCode, 0)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
})
