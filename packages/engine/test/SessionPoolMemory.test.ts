// SPDX-License-Identifier: AGPL-3.0-only
// The Session Pool's memory limit through the reader of the system the tests
// run on, Linux, macOS or Windows, on a stand-in browser whose processes are
// real ones, so that what the pool reads is what that system gives.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio-dev/content"
import { Duration, Effect, Layer, Logger, References } from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as ProcessMemory from "../src/ProcessMemory.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { holding } from "./HeldMemory.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { type Answer, echoing, makeStandInBrowser } from "./StandInBrowser.ts"

const replacing = "Replacing the browser for new Sessions; it closes once its open ones end"

/** The pool's other services: a Relay, a location database with nothing in it, and the content package. */
const services = Effect.map(
  temporaryFile(maxMindDb([])),
  (path) =>
    Layer.mergeAll(
      Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] }))),
      LocationDatabase.layer(path),
      Content.layer
    )
)

/** A pool on a stand-in browser that answers as `answer` does, with `options` beside its browser's. */
const poolOn = (answer: Answer, options: Omit<SessionPool.SessionPoolOptions, "browser" | "launch"> = {}) =>
  Effect.gen(function*() {
    const browser = yield* makeStandInBrowser(answer)
    const provided = yield* Layer.build(yield* services)
    return yield* SessionPool.make({
      browser: { executablePath: "/nonexistent/stand-in", screen: { width: 1, height: 1 }, environment: {} },
      launch: browser.launch,
      echoEndpoint: "https://1.1.1.1/cdn-cgi/trace",
      ...options
    }).pipe(Effect.provide(provided))
  })

/** Waits until `done`, looking every 10 ms. */
const until = (done: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() => done() ? Effect.void : Effect.andThen(Effect.sleep(Duration.millis(10)), until(done)))

// Where the Engine runs: Linux reads /proc, and macOS and Windows need
// node:ffi, which every Node the Engine runs on there has.
const readable = process.platform === "linux" || (
  (process.platform === "darwin" || process.platform === "win32") && FfiProcess.hasFfi
)

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool's memory limit", (it) => {
  it.effect.runIf(readable)(
    "retires a browser whose processes but its renderers take more than the limit, read by this system's reader",
    () => {
      const reasons: Array<unknown> = []
      return Effect.gen(function*() {
        // Its GPU process holds 64 MiB, past a limit of 32; its renderer, this process, is not counted.
        const gpu = yield* holding(64)
        const listing: Answer = (command, browser) =>
          command.method === "SystemInfo.getProcessInfo"
            ? Effect.succeed({
              processInfo: [{ type: "GPU", id: gpu, cpuTime: 0 }, { type: "renderer", id: process.pid, cpuTime: 0 }]
            })
            : echoing("ip=1.1.1.1")(command, browser)
        const pool = yield* poolOn(listing, {
          browserLimits: { checkIntervalMs: 50, answerTimeoutMs: 5_000, maxMemoryMiB: 32 }
        })
        // Its first Session launches the browser, and stays open while the browser is checked.
        yield* pool.fresh({ checkMaxWait: Duration.seconds(2) })
        yield* until(() => reasons.length > 0)
        assert.match(String(reasons[0]), /^its processes except its renderers take \d+ MiB, past the limit of 32 MiB$/)
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([
          Logger.make((options) => {
            if (String(options.message) === replacing) {
              reasons.push(options.fiber.getRef(References.CurrentLogAnnotations)["reason"])
            }
          })
        ]))
      )
    },
    { timeout: 30_000 }
  )

  it.effect("does not start when its browsers' memory cannot be read, rather than run without the limit", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        poolOn(echoing("ip=1.1.1.1"), {
          memory: Effect.fail(new ProcessMemory.MemoryUnreadable({ reason: "no way is known here" }))
        })
      )
      assert.deepStrictEqual([error._tag, "reason" in error ? error.reason : ""], [
        "MemoryUnreadable",
        "no way is known here"
      ])
    }).pipe(Effect.scoped))
})
