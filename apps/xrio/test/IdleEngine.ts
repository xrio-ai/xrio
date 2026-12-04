// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Engine } from "@xrio-dev/engine"
import { maxMindDb, temporaryFile } from "@xrio-dev/engine/test/MaxMindDb"
import { makeStandInBrowser } from "@xrio-dev/engine/test/StandInBrowser"
import { Effect, FileSystem, Layer, type PlatformError } from "effect"
import type { EngineServices } from "../src/Server.ts"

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
 * on it, and the product its stand-in browser reports.
 */
export const idleEngineWith = (
  options: Pick<Engine.EngineOptions, "minFreeBytes" | "playbooks" | "webhooks"> & {
    readonly allow?: ReadonlyArray<string>
    readonly keepEndedForMs?: number
    readonly browserEnvironment?: Readonly<Record<string, string>>
    readonly browserProduct?: string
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
    return Engine.layer({
      browser: {
        executablePath: "/nonexistent/stand-in",
        screen: { width: 1920, height: 1080 },
        environment: options.browserEnvironment ?? {}
      },
      launch: browser.launch,
      locationDatabase: yield* temporaryFile(maxMindDb([])),
      stateDirectory: yield* fileSystem.makeTempDirectoryScoped(),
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
