// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Logger, References } from "effect"
import * as UrlNaming from "../src/UrlNaming.ts"

const asked = "https://search.example.com/results?q=night+trains#top"
const redirected = "https://night-trains.example.net/night/trains?q=1"

/** The annotations of each line `effect` logs. */
const annotationsLogged = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    const lines: Array<Record<string, unknown>> = []
    const logger = Logger.make((options) => {
      lines.push({ ...options.fiber.getRef(References.CurrentLogAnnotations) })
    })
    yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return lines
  })

/** A line of the Relay's, about a connection to `host` that failed for `reason`. */
const connectionLine = (host: string, reason: string) =>
  Effect.logInfo("A request could not be sent").pipe(UrlNaming.annotateConnection("destination", host, reason))

describe("UrlNaming", () => {
  it.effect("names a URL without its query, fragment and credentials for a Fetch told nothing", () =>
    Effect.gen(function*() {
      const names = yield* Effect.sync(() => [
        UrlNaming.named("https://reader:pw@example.com/a/b?token=1#top"),
        UrlNaming.named(redirected)
      ])
      assert.deepStrictEqual(names, ["https://example.com/a/b", "https://night-trains.example.net/night/trains"])
    }))

  it("names a URL without its query outside a fiber", () => {
    assert.strictEqual(UrlNaming.named(asked), "https://search.example.com/results")
  })

  it.effect("names every URL as the origin asked for, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      const names = yield* Effect.sync(() => [UrlNaming.named(asked), UrlNaming.named(redirected)]).pipe(
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText(new URL(asked).origin))
      )
      assert.deepStrictEqual(names, ["https://search.example.com", "https://search.example.com"])
    }))

  it.effect("keeps the naming in a fiber the Fetch forks", () =>
    Effect.gen(function*() {
      const name = yield* Effect.sync(() => UrlNaming.named(redirected)).pipe(
        Effect.forkChild,
        Effect.flatMap(Fiber.join),
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://search.example.com"))
      )
      assert.strictEqual(name, "https://search.example.com")
    }))

  it.effect("annotates a line about a connection with its host and reason, for a Fetch told nothing", () =>
    Effect.gen(function*() {
      const lines = yield* annotationsLogged(
        connectionLine("night-trains.example.net", "night-trains.example.net does not resolve")
      )
      assert.deepStrictEqual(lines, [{
        destination: "night-trains.example.net",
        reason: "night-trains.example.net does not resolve"
      }])
    }))

  it.effect("annotates a line about a connection with neither, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      // A reason can name the host in a form of its own, or the addresses it resolves to.
      const lines = yield* annotationsLogged(
        connectionLine("Night-Trains.Example.", "it resolves to 10.23.45.67, a private network (RFC 1918)")
      ).pipe(Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://search.example.com")))
      assert.deepStrictEqual(lines, [{}])
    }))

  it.effect("gives a site's text for a Fetch told nothing, and what stands for it in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      const texts = Effect.sync(() => [
        UrlNaming.siteText("application/night-trains"),
        UrlNaming.siteText("application/night-trains", "of another type")
      ])
      assert.deepStrictEqual(yield* texts, ["application/night-trains", "application/night-trains"])
      assert.deepStrictEqual(
        yield* texts.pipe(Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://search.example.com"))),
        ["", "of another type"]
      )
    }))
})
