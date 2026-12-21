// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import {
  BrowserHealth,
  Cache,
  CompleteReadScore,
  Engine,
  Guard,
  LocationDatabase,
  Relay,
  SessionPool,
  Storage,
  WebhookPost
} from "@xrio-ai/engine"
import { executableOfBuildCarrying } from "@xrio-ai/engine/test/BuildFolder"
import { Effect, FileSystem, Option, Path } from "effect"
import { urlSecretsLeftOut } from "xrio-contract"
import { startOutput, startProblem } from "../src/FetchCommand.ts"
import { printableLine, sentence } from "../src/Output.ts"
import type { Source } from "../src/Settings.ts"

/**
 * The settings `startProblem` names, as read: the proxy from `proxySource`,
 * and the others from `source`.
 */
const readFrom = (source: Source, proxySource: Source) => ({
  allow: { names: { key: ["allow"], flag: "allow", secret: false, kind: "relaxes" }, value: ["intranet.test"], source },
  webhookAllow: {
    names: {
      key: ["webhookAllow"],
      flag: "webhook-allow",
      variable: "XRIO_WEBHOOK_ALLOW",
      secret: false,
      kind: "relaxes"
    },
    value: ["10.0.0.0/8", "hooks.test"],
    source
  },
  proxy: {
    names: { key: ["proxy"], variable: "XRIO_PROXY", secret: true, kind: "destination" },
    value: Option.none(),
    source: proxySource
  },
  contentWorkers: {
    names: {
      key: ["contentWorkers"],
      flag: "content-workers",
      variable: "XRIO_CONTENT_WORKERS",
      secret: false,
      kind: "relaxes"
    },
    value: Option.some(2),
    source
  },
  maxBodyMiB: {
    names: { key: ["maxBodyMiB"], flag: "max-body-mib", variable: "XRIO_MAX_BODY_MIB", secret: false, kind: "none" },
    value: 100,
    source
  }
} as const)

const input = readFrom({ _tag: "Flag" }, { _tag: "Variable" })

describe("startProblem", () => {
  it("names each path as given, which xrio escapes as it writes it, and keeps the browser's lines apart", () => {
    const launch = new Browser.BrowserLaunchError({
      message: "Could not start the browser at /opt/\u200Bchrome",
      stderr: "its first line \u202E\nits second",
      cause: undefined
    })
    assert.strictEqual(startProblem(launch, input), "Could not start the browser at /opt/\u200Bchrome")
    // As written, a character and the text of its escape show apart.
    assert.strictEqual(printableLine(startProblem(launch, input)), "Could not start the browser at /opt/\\u200bchrome")
    // The browser's own lines are apart, as it wrote them, for failToStart to write each on its line.
    assert.deepStrictEqual(startOutput(launch), ["its first line \u202E", "its second"])
    assert.deepStrictEqual(startOutput(new Storage.MigrationFailed({ reason: "version 9" })), [])
    const database = startProblem(
      new LocationDatabase.LocationDatabaseUnavailable({ path: "/srv/\\u200bdb.mmdb", reason: "missing" }),
      input
    )
    assert.strictEqual(
      printableLine(database),
      "No location database. Where no setting names one, xrio browser install fetches the one this release was "
        + "tested with, from the release list, and makes the build this release pins the default browser. After an "
        + "xrio browser update that installed a "
        + "newer build, run xrio browser update again instead, which fetches that build's and keeps it. Or name any "
        + "MaxMind DB file with city records with --location-database. Its path is /srv/\\\\u200bdb.mmdb, where the "
        + "system said: missing"
    )
  })

  it("names the state directory, its database, the cache's settings and the browser limits as what stopped the Engine", () => {
    const storage = startProblem(
      new Storage.StorageUnavailable({ path: "/var/xrio/state", reason: "permission denied" }),
      input
    )
    assert.strictEqual(
      storage,
      "The Engine's state cannot be kept at /var/xrio/state: permission denied; --state-directory names where to keep it"
    )
    const migration = startProblem(new Storage.MigrationFailed({ reason: "it is at version 9" }), input)
    assert.strictEqual(migration, "The state directory's database cannot be used: it is at version 9")
    const settings = startProblem(new Cache.InvalidCacheSettings({ reason: "maxAgeMs: Expected an integer" }), input)
    assert.strictEqual(settings, "The cache's settings cannot be used: maxAgeMs: Expected an integer")
    const limits = startProblem(
      new BrowserHealth.InvalidBrowserLimits({
        reason: "sessionsPerBrowser: Expected a value greater than or equal to 1"
      }),
      input
    )
    assert.strictEqual(
      limits,
      "The browser limits cannot be used: sessionsPerBrowser: Expected a value greater than or equal to 1"
    )
    for (const problem of [storage, migration, settings, limits]) assert.notInclude(problem, "XRIO_PROXY")
  })

  it.effect("names the Persona library's entry refused and why, as a Session's refusal does, its secrets cut", () =>
    Effect.gen(function*() {
      // An empty library, in a folder whose name holds what may be a URL's fragment, which Windows allows in a name.
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = path.join(yield* fileSystem.makeTempDirectoryScoped(), "build#token=1")
      yield* fileSystem.makeDirectory(folder)
      const refused = yield* Effect.flip(SessionPool.libraryIn(folder, "156.0.8078.80"))
      const line = startProblem(refused, input)
      assert.strictEqual(line, sentence(SessionPool.libraryRefusal(refused)))
      assert.strictEqual(
        line,
        `The Persona library's ${path.dirname(folder)}${path.sep}build ${urlSecretsLeftOut} does not fit this `
          + "browser: it holds no entries"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names what the decoder said of an entry it could not read, which a Session's refusal leaves out", () =>
    Effect.gen(function*() {
      // The Engine's own library, each entry with a key this release does not know.
      const build = yield* executableOfBuildCarrying((entry) => ({ ...entry, laterField: true }))
      const version = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
      const refused = yield* Effect.flip(SessionPool.buildLibrary(build, version))
      const clause = SessionPool.libraryRefusal(refused)
      assert.match(clause, /^the Persona library's [^ ]+\.json does not fit this browser: this release cannot read it$/)
      const line = startProblem(refused, input)
      assert.isTrue(line.startsWith(`${sentence(clause)}: `), line)
      assert.include(line, "laterField")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it("names the Node the Engine needs where it has no node:ffi, and why", () => {
    assert.strictEqual(
      startProblem(new Relay.NodeWithoutFfi({ system: "macOS", version: "v24.22.1" }), input),
      "On macOS, the Engine needs Node 26.12.1 or later, and this is Node v24.22.1: it learns which user each "
        + "connection to a Session's port comes from through Node's node:ffi, which this Node does not have, so that "
        + "another user of the machine cannot use a Session's proxy"
    )
  })

  it("says that the package is incomplete when the score of complete reads cannot be read", () => {
    assert.strictEqual(
      startProblem(new CompleteReadScore.UnreadableScore({ reason: "complete-read.json: not found" }), input),
      "The score that completeReadsInAuto decides by cannot be read, so the package is incomplete: "
        + "complete-read.json: not found"
    )
  })

  it("names where a private destination or the proxy it could not use came from", () => {
    const entry = new Guard.InvalidAllowEntry({ entry: "intranet.test" })
    // The webhooks' list, by its own setting, and its entry by its place.
    assert.strictEqual(
      startProblem(new WebhookPost.InvalidWebhookAllowEntry({ entry: "hooks.test" }), input),
      "--webhook-allow cannot be used: its entry 2 is not a host name, an IP address or a CIDR range"
    )
    const proxy = new Relay.InvalidProxySource({ reason: "its user name has no -session-" })
    assert.strictEqual(
      startProblem(entry, input),
      "--allow cannot be used: its entry 1 is not a host name, an IP address or a CIDR range"
    )
    assert.strictEqual(startProblem(proxy, input), "XRIO_PROXY cannot be used: its user name has no -session-")
    const file = { _tag: "File", path: "/etc/xrio/xrio.yaml", role: "named" } as const
    const fromFile = readFrom(file, file)
    assert.include(startProblem(entry, fromFile), "allow in /etc/xrio/xrio.yaml cannot be used: its entry 1 ")
    const workers = new Engine.InvalidContentWorkers({ reason: "Expected a value at most 64" })
    assert.strictEqual(startProblem(workers, input), "--content-workers cannot be used: Expected a value at most 64")
    assert.strictEqual(
      startProblem(workers, fromFile),
      "contentWorkers in /etc/xrio/xrio.yaml cannot be used: Expected a value at most 64"
    )
    assert.strictEqual(
      startProblem(proxy, fromFile),
      "proxy in /etc/xrio/xrio.yaml cannot be used: its user name has no -session-"
    )
  })
})
