// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem } from "effect"
import { checkRoute, comparableVersions, type Reading, type Route, start } from "./Browsers.ts"
import type { From } from "./Fixture.ts"
import { versionsFor } from "./ReferenceVersion.ts"

/** A reading with one request and one TLS connection to the fixtures, from `from`, and `proxied` to the proxy. */
const reading = (from: ReadonlyArray<From>, proxied: Reading["proxied"] = []): Reading => ({
  version: "156.0.8078.80",
  report: {},
  requests: from.map((one) => ({ method: "GET", target: "site/", headers: [], from: one })),
  network: {
    hellos: from.map((one) => ({
      hello: { error: "unread" },
      from: one,
      evidence: { records: "", extensionOrder: [] }
    })),
    http2: [],
    abandoned: []
  },
  proxied,
  elsewhere: [],
  detectors: {}
})

const tunnel = (from: From, credentials: boolean) => ({
  method: "CONNECT",
  target: "tls-site",
  headers: [],
  from,
  credentials
})

const passes = (run: Reading, xrio: boolean, route: Route) =>
  Effect.map(Effect.exit(checkRoute("run", run, xrio, route)), Exit.isSuccess)

describe("checkRoute", () => {
  it.effect("lets the fixtures hear from the Relay or the browser Direct, and from the upstream proxy alone through it", () =>
    Effect.gen(function*() {
      for (const from of ["browser", "harness", "proxy"] as const) {
        assert.strictEqual(yield* passes(reading([from]), true, "Direct"), from === "harness", from)
        assert.strictEqual(yield* passes(reading([from]), false, "Direct"), from === "browser", from)
        assert.strictEqual(
          yield* passes(reading([from], [tunnel("harness", true)]), true, "ProxySource"),
          from === "proxy",
          from
        )
        assert.strictEqual(
          yield* passes(reading([from], [tunnel("browser", false)]), false, "ProxySource"),
          from === "proxy",
          from
        )
      }
    }))

  it.effect("fails a run through the upstream proxy with one connection straight from this process beside the proxy's", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        checkRoute("run", reading(["proxy", "harness"], [tunnel("harness", true)]), true, "ProxySource")
      )
      assert.include(error.message, "a TLS connection from the harness")
    }))

  it.effect("lets the upstream proxy hear from the Relay with credentials, or the browser with none, only", () =>
    Effect.gen(function*() {
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("browser", true)]), true, "ProxySource"))
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("harness", false)]), true, "ProxySource"))
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("harness", false)]), false, "ProxySource"))
      assert.isFalse(yield* passes(reading(["browser"], [tunnel("browser", false)]), false, "Direct"))
    }))
})

const at = (version: string): Reading => ({ ...reading(["browser"]), version })

describe("comparableVersions", () => {
  it.effect("passes Xrio Browser and references of the pinned version, and fails naming each of another", () =>
    Effect.gen(function*() {
      const pinned = versionsFor(new Map(), "156.0.8078.80")
      yield* comparableVersions([["xrio", at("156.0.8078.80")]], [["headful", at("156.0.8078.80")]], pinned)
      const error = yield* Effect.flip(
        comparableVersions(
          [["xrio", at("156.0.8078.80")]],
          [["headful", at("156.0.8078.80")], ["headless", at("155.0.1.2")]],
          pinned
        )
      )
      assert.include(error.message, "headless is version 155.0.1.2, not 156.0.8078.80")
      assert.notInclude(error.message, "headful")
    }))

  it.effect("passes a reference of the version the record gives for the pinned one, and no other", () =>
    Effect.gen(function*() {
      const xrio = [["xrio", at("1.2.3.5")], ["xrio-proxied", at("1.2.3.5")]] as const
      const references = [["headful", at("1.2.3.4")]] as const
      yield* comparableVersions(xrio, references, versionsFor(new Map([["1.2.3.5", "1.2.3.4"]]), "1.2.3.5"))
      for (const known of [new Map(), new Map([["1.2.3.6", "1.2.3.4"]]), new Map([["1.2.3.5", "1.2.3.3"]])]) {
        const error = yield* Effect.flip(comparableVersions(xrio, references, versionsFor(known, "1.2.3.5")))
        assert.include(error.message, "headful is version 1.2.3.4, not ")
      }
    }))

  it.effect("fails a build of Xrio Browser of the reference's version, alone or beside one of the pinned", () =>
    Effect.gen(function*() {
      const recorded = versionsFor(new Map([["1.2.3.5", "1.2.3.4"]]), "1.2.3.5")
      for (
        const xrio of [[["xrio", at("1.2.3.4")]], [["xrio", at("1.2.3.5")], ["xrio-persona", at("1.2.3.4")]]] as const
      ) {
        const error = yield* Effect.flip(comparableVersions(xrio, [["headful", at("1.2.3.4")]], recorded))
        assert.include(error.message, "is version 1.2.3.4, not 1.2.3.5, the version browser/chromium_version.txt pins")
      }
    }))
})

/**
 * A stand-in for a browser that answers late, run by Node, over the
 * DevTools pipe: it answers `Browser.getVersion` only once the file its
 * argument names exists, with the file's text as its version, or after two
 * seconds without it, as `unmarked`. Every other command it answers with an
 * empty result, and it exits once it has answered `Browser.close`.
 */
const lateBrowser = `
const fs = require("node:fs")
const mark = process.argv[1]
const answer = (id, result) => fs.writeSync(4, JSON.stringify({ id, result }) + "\\0")
let pending = ""
fs.createReadStream(null, { fd: 3 }).on("data", (chunk) => {
  pending += chunk
  for (let end = pending.indexOf("\\0"); end !== -1; end = pending.indexOf("\\0")) {
    const { id, method } = JSON.parse(pending.slice(0, end))
    pending = pending.slice(end + 1)
    if (method === "Browser.getVersion") {
      const began = Date.now()
      const version = () => {
        if (!fs.existsSync(mark) && Date.now() - began < 2000) return setTimeout(version, 20)
        const read = fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : "unmarked"
        answer(id, { protocolVersion: "1.3", product: "StandIn/" + read, revision: "", userAgent: "", jsVersion: "" })
      }
      version()
    } else {
      answer(id, {})
      if (method === "Browser.close") process.exit(0)
    }
  }
})
`

layer(NodeServices.layer, { excludeTestServices: true })("start", (it) => {
  it.effect("runs what it is given with the process's ID before the browser has answered over its pipe", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const mark = `${yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-start-" })}/spawned`
      // The stand-in's version is what the hook wrote before it answered:
      // `unmarked` if the hook had not run by then.
      const started = yield* start(
        process.execPath,
        ["-e", lateBrowser, mark],
        {},
        (pid) => fileSystem.writeFileString(mark, String(pid))
      )
      assert.strictEqual(started.version, String(started.pid))
    }).pipe(Effect.scoped))
})
