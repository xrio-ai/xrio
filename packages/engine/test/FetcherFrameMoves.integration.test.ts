// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, type Connection } from "@xrio-ai/driver"
import { Effect, Layer, Schedule, Tracer } from "effect"
import * as Fetcher from "../src/Fetcher.ts"
import { engineLayer, executablePath, request } from "./Fetchers.ts"
import { makeTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// These cases cover a page that draws only a frame filling it and goes on to
// another such page after its document was read, as its frame is.

/**
 * How many pages the site holds, `/shell-0` on: more than the cases send the
 * page on to, as one that never stops does over a dozen times a second for
 * its whole time, three times as long under ASan.
 */
const shells = 2_000

/**
 * The page `/shell-<k>`: its body draws nothing but a frame as large as the
 * page, written with `srcdoc`, whose document says which page it is.
 */
const shellPage = (k: number) => ({
  status: 200,
  type: "text/html",
  body: `<!DOCTYPE html><html style="height: 100%"><head><title>Shelf ${k}</title></head>`
    + `<body style="margin: 0; height: 100%"><iframe srcdoc="<h1>Shelf ${k}</h1><p>${
      `This shelf holds the jars of honey numbered ${k}, kept apart from the others. `.repeat(8)
    }</p>" style="display: block; width: 100%; height: 100%; border: 0"></iframe></body></html>`
})

/**
 * How long the page is left on each page it goes on to before the read goes
 * on, in the cases where it settles: past its load and its network's quiet,
 * so that the Fetch judges it as a page that has settled, with no wait for it
 * to settle.
 */
const settleMs = 1_000 * timeScale

/**
 * Where in a read of the page's filling frame the page goes on: before its
 * first command, which lets go of the DOM agent, so that the browser answers
 * the whole read on the page it went on to, as a page that sends itself on as
 * soon as its document has been read and judged would; or once the read has
 * found the frame by its hit tests, before it asks for the frame's owner.
 */
type MovesAt = "DOM.disable" | "DOM.getFrameOwner"

/**
 * Sends the page on, from `/shell-<k>` to `/shell-<k+1>`, in each of the next
 * `left` reads of its filling frame, at the Fetch's `at`. A read begins as
 * the driver's `Page.readFillingFrame` does, as its span tells. The page goes
 * on as its own script would, by the main frame's navigation, and the read
 * waits for the commit and the Fetch's `settle` more.
 */
const makeMover = () => {
  const state = { origin: "", next: 0, left: 0, due: false, settle: 0, at: "DOM.disable" as MovesAt }
  const moveOn = (channel: Connection.Channel) =>
    Effect.orDie(Effect.gen(function*() {
      const url = `${state.origin}/shell-${state.next++}`
      const before = (yield* channel.send("Page.getFrameTree")).frameTree.frame.loaderId
      yield* channel.send("Page.navigate", { url })
      yield* channel.send("Page.getFrameTree").pipe(
        Effect.repeat({
          until: ({ frameTree }) => frameTree.frame.url === url && frameTree.frame.loaderId !== before,
          schedule: Schedule.spaced("10 millis")
        }),
        Effect.timeout(5_000 * timeScale)
      )
      yield* Effect.sleep(state.settle)
    }))
  const hooked = (channel: Connection.Channel): Connection.Channel => {
    const send: Connection.Channel["send"] = (method, ...args) =>
      Effect.suspend(() => {
        if (!state.due || method !== state.at) return channel.send(method, ...args)
        state.due = false
        state.left--
        return Effect.andThen(moveOn(channel), channel.send(method, ...args))
      })
    return { ...channel, send }
  }
  const launch: typeof Browser.launch = (options) =>
    Effect.map(Browser.launch(options), (browser) => ({
      ...browser,
      connection: { ...browser.connection, attached: (id) => hooked(browser.connection.attached(id)) }
    }))
  const tracer = Tracer.make({
    span(options) {
      if (options.name === "Page.readFillingFrame" && state.left > 0) state.due = true
      return Tracer.nativeTracer.span(options)
    }
  })
  return {
    state,
    launch,
    /**
     * Fetches `/shell-<k>`, a page no case has sent the page to before, with
     * `fields`, the page sent on in `moves` of its frame's reads, at `at`, and
     * left `settle` on each page it goes on to; gives that page's `k`, and how
     * long the Fetch took, beside its end.
     */
    fetch: (moves: number, settle: number, fields: Record<string, unknown>, at: MovesAt = "DOM.disable") =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const first = state.next++
        state.left = moves
        state.due = false
        state.settle = settle
        state.at = at
        const fetchRequest = yield* request({ url: `${state.origin}/shell-${first}`, ...fields })
        const began = Date.now()
        const exit = yield* Effect.exit(fetcher.fetch(fetchRequest).pipe(Effect.provideService(Tracer.Tracer, tracer)))
        state.left = 0
        return { first, exit, tookMs: Date.now() - began }
      })
  }
}

const mover = makeMover()

const movingLayer = Layer.unwrap(Effect.gen(function*() {
  const answers: Record<string, ReturnType<typeof shellPage> | { status: number; body: string }> = {
    "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" }
  }
  for (let k = 0; k < shells; k++) answers[`/shell-${k}`] = shellPage(k)
  const { origin } = yield* makeTextSite(answers)
  mover.state.origin = origin
  return engineLayer({ echoEndpoint: `${origin}/trace`, launch: mover.launch })
})).pipe(Layer.provideMerge(NodeServices.layer))

/**
 * The Retry Rules of the cases where the page settles: no wait, and one
 * attempt or any, so that nothing judges the page again and the attempt's
 * own judgement is the Fetch's.
 */
const settlingRules = [
  ["one attempt", { maxAttempts: 1, waitMs: 0 }],
  ["any attempts", { waitMs: 0 }]
] as const

/** Where the page goes on in each read of its frame, in the cases where it never stops, as each case's title says. */
const movingPlaces = [
  ["as", "DOM.disable"],
  ["once it has found its frame in", "DOM.getFrameOwner"]
] as const satisfies ReadonlyArray<readonly [string, MovesAt]>

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(movingLayer, { excludeTestServices: true })(
    "and a page that goes on as its filling frame is read",
    (it) => {
      for (const [rules, retryRules] of settlingRules) {
        it.effect(
          `judges the page it settles on, in the attempt, once it went on before each of three reads of its frame, with ${rules}`,
          () =>
            Effect.gen(function*() {
              const { exit, first } = yield* mover.fetch(3, settleMs, { timeoutMs: 15_000 * timeScale, retryRules })
              assert.strictEqual(exit._tag, "Success")
              if (exit._tag !== "Success") return
              const { data, meta } = exit.value
              assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
              // The fourth page, the one it went on to last, and not the first, which it left.
              assert.match(data.markdown ?? "", new RegExp(`^# Shelf ${first + 3}$`, "m"))
            }),
          { timeout: 60_000 * timeScale }
        )
      }

      for (const [when, at] of movingPlaces) {
        it.effect(
          `fails with Timeout, saying it went on replacing its document, at the page's time when the page goes on ${when} every read of its frame`,
          () =>
            Effect.gen(function*() {
              const timeoutMs = 8_000 * timeScale
              // The page goes on in each read of its frame as soon as it comes to it, so that it does so many times a
              // second, as much past its time as before it.
              const { exit, first, tookMs } = yield* mover.fetch(Number.POSITIVE_INFINITY, 0, { timeoutMs }, at)
              assert.strictEqual(exit._tag, "Failure")
              if (exit._tag !== "Failure") return
              const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
              assert.deepStrictEqual(
                error === undefined ? undefined : { tag: error._tag, message: error.message },
                {
                  tag: "Timeout",
                  message: `${mover.state.origin}/shell-${first} went on replacing its document as it was read, `
                    + "for the whole of the page's time, so no read of it ended"
                }
              )
              // Ended at the page's time, within the request's.
              assert.isBelow(tookMs, timeoutMs)
            }),
          { timeout: 60_000 * timeScale }
        )
      }
    }
  )
})
