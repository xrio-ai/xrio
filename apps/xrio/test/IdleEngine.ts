// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert } from "@effect/vitest"
import { Engine } from "@xrio-dev/engine"
import { maxMindDb, temporaryFile } from "@xrio-dev/engine/test/MaxMindDb"
import { makeStandInBrowser, type StandInBrowser } from "@xrio-dev/engine/test/StandInBrowser"
import { Effect, FileSystem, Layer, type PlatformError } from "effect"
import type { EngineServices } from "../src/Server.ts"

/** What a test reads of the idle Engine's stand-in browser, filled in as the Engine starts. */
export interface StandInSeen {
  /** How many times the Engine launched a browser: once as it starts, for its headless one. */
  launches: number
  /** The BrowserContexts made in it so far, one for each Session and each check of a Session's Exit IP. */
  browserContexts: StandInBrowser["browserContexts"]
}

/** A record of the idle Engine's stand-in browser for `idleEngineWith`'s `seen`, empty until the Engine starts. */
const standInSeen = (): StandInSeen => ({ launches: 0, browserContexts: () => [] })

/**
 * A real Engine on a state directory of its own, run on the Session Pool's
 * stand-in browser, for tests of what the Engine answers before it loads a
 * page: a request it refuses, a Batch's submission, read and cancel, and
 * the health request. Its job queue runs no page, so a Batch stays queued
 * until it is cancelled. A Fetch that gets as far as loading its page gets
 * nothing useful from the stand-in: such tests need a browser. A test may
 * give it the floor of free space it keeps, as one too high for its disk to
 * hold, how long it keeps an ended job, its Playbooks' settings, as a
 * pinned Mode, the Guard's list of private destinations for pages, its
 * webhooks' settings, as a list of destinations that opens a stand-in
 * receiver, its browser's environment, as a `PATH` with no Xvfb
 * on it, or `xvfb`, which puts a stand-in Xvfb on its `PATH`, so that a
 * headed Session launches a browser of its own, the product its stand-in
 * browser reports, `seen`, where the test reads its launches and
 * BrowserContexts, and its state directory, one of its own unless given.
 */
export const idleEngineWith = (
  options: Pick<Engine.EngineOptions, "minFreeBytes" | "playbooks" | "webhooks"> & {
    readonly allow?: ReadonlyArray<string>
    readonly keepEndedForMs?: number
    readonly browserEnvironment?: Readonly<Record<string, string>>
    readonly xvfb?: boolean
    readonly browserProduct?: string
    readonly seen?: StandInSeen
    readonly stateDirectory?: string
  } = {}
): Layer.Layer<
  EngineServices | NodeServices.NodeServices,
  Engine.EngineUnavailable | PlatformError.PlatformError
> =>
  Layer.unwrap(Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const browser = yield* (options.browserProduct === undefined
      ? makeStandInBrowser()
      : makeStandInBrowser(undefined, { product: options.browserProduct }))
    const seen = options.seen
    if (seen !== undefined) seen.browserContexts = browser.browserContexts
    // A file Xvfb that may run, which is all the check before a headed launch reads; the stand-in starts no display.
    const xvfbDirectory = options.xvfb === true ? yield* fileSystem.makeTempDirectoryScoped() : undefined
    if (xvfbDirectory !== undefined) {
      yield* fileSystem.writeFileString(`${xvfbDirectory}/Xvfb`, "#!/bin/sh\nexit 1\n")
      yield* fileSystem.chmod(`${xvfbDirectory}/Xvfb`, 0o755)
    }
    return Engine.layer({
      browser: {
        executablePath: "/nonexistent/stand-in",
        screen: { width: 1920, height: 1080 },
        environment: xvfbDirectory === undefined
          ? options.browserEnvironment ?? {}
          : { ...options.browserEnvironment, PATH: xvfbDirectory }
      },
      launch: seen === undefined ? browser.launch : (launched) =>
        Effect.andThen(
          Effect.sync(() => {
            seen.launches += 1
          }),
          browser.launch(launched)
        ),
      locationDatabase: yield* temporaryFile(maxMindDb([])),
      stateDirectory: options.stateDirectory ?? (yield* fileSystem.makeTempDirectoryScoped()),
      allow: options.allow ?? [],
      jobs: {
        concurrency: 0,
        ...(options.keepEndedForMs === undefined ? {} : { keepEndedForMs: options.keepEndedForMs })
      },
      ...(options.minFreeBytes === undefined ? {} : { minFreeBytes: options.minFreeBytes }),
      ...(options.playbooks === undefined ? {} : { playbooks: options.playbooks }),
      ...(options.webhooks === undefined ? {} : { webhooks: options.webhooks })
    })
  })).pipe(Layer.provideMerge(NodeServices.layer))

/** The stand-in Engine with every setting at its default but those `idleEngineWith` names. */
export const idleEngine = idleEngineWith()

/**
 * The idle Engine with a stand-in Xvfb on its browser's `PATH`, so that a
 * headed Session would launch a browser of its own, and `launchesNothing`,
 * which runs a test's block against it and fails the test if the Engine
 * launched a browser or made a BrowserContext while the block ran: for a
 * request the Engine refuses before it makes a Session.
 */
export const headedToLaunch = () => {
  const seen = standInSeen()
  const counts = () => ({ launches: seen.launches, browserContexts: seen.browserContexts().length })
  return {
    engine: idleEngineWith({ xvfb: true, seen }),
    launchesNothing: <A, E, R>(block: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function*() {
        const before = counts()
        const result = yield* block
        assert.deepStrictEqual(counts(), before)
        return result
      })
  }
}
