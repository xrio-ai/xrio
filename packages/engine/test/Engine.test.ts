// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import { Cause, Effect, Exit, FileSystem, Logger, Option, Schema } from "effect"
import { maxBatchPageResultBytes } from "xrio-contract"
import type * as CompleteReadScore from "../src/CompleteReadScore.ts"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import type * as Playbook from "../src/Playbook.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as CacheKeyProcess from "./CacheKeyProcess.ts"
import { refusal } from "./NewerEngine.ts"
import { serveReleases } from "./ReleaseServer.ts"
import { signedList, trusting } from "./ReleaseSigning.ts"

/**
 * Starts the Engine with `jobs`, `rates`, `maxBodyMiB` and the `others`
 * given and gives why it could not: its job settings, its rates, its longest
 * body or its complete reads' score, which it reads first, or else its state
 * directory, which is a file, and which it opens before the browser starts.
 */
const startWith = (
  jobs: Engine.JobSettingsInput,
  rates: Engine.EngineOptions["rates"] = {},
  maxBodyMiB?: number,
  minFreeBytes?: number,
  others: Pick<Engine.EngineOptions, "completeReadsInAuto" | "completeReadScore" | "earlyReadMemory" | "proxySource"> =
    {}
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
    yield* fileSystem.writeFileString(stateDirectory, "")
    return yield* Effect.flip(Effect.provide(
      Effect.void,
      Engine.layer({
        browser: {
          executablePath: "/nonexistent/browser",
          screen: { width: 1, height: 1 },
          environment: Browser.environmentFrom(process.env)
        },
        locationDatabase: "/nonexistent/location.mmdb",
        stateDirectory,
        allow: [],
        jobs,
        rates,
        ...(maxBodyMiB === undefined ? {} : { maxBodyMiB }),
        ...(minFreeBytes === undefined ? {} : { minFreeBytes }),
        ...others
      })
    ))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** A complete reads' score whose tree's one node leads back to itself, whose walk to the right would never end. */
const looping: CompleteReadScore.CompleteReadScore = {
  inputs: ["a"],
  models: [{
    moment: "bodyEnd",
    threshold: 0,
    trees: [{
      feature: [0],
      threshold: [0],
      defaultLeft: [1],
      missing: [0],
      left: [-1],
      right: [0],
      leaf: [0, 1]
    }]
  }]
}

/** A score of one body-end model with no tree, returning at `strict` when it is 0 or less. */
const scoreAt = (strict: number): CompleteReadScore.CompleteReadScore => ({
  inputs: [],
  models: [{ moment: "bodyEnd", threshold: 0, trees: [] }],
  levels: { strict }
})

describe("Engine.layer", () => {
  it.effect("refuses job settings it cannot use before it starts anything", () =>
    Effect.gen(function*() {
      for (
        const jobs of [
          { concurrency: -1 },
          { concurrency: 2.5 },
          { concurrency: Infinity },
          { concurrency: 1_001 },
          { concurrency: 2 ** 32 },
          { leaseMs: 0 },
          { leaseMs: 86_400_001 },
          { keepEndedForMs: Infinity },
          { keepEndedForMs: Number.NaN },
          { keepEndedForMs: 100 * 365 * 24 * 60 * 60 * 1_000 + 1 },
          { keepEndedForMs: Number.MAX_SAFE_INTEGER },
          { maxSiteWaitMs: -1 },
          { maxSiteWaitMs: 1.5 },
          { maxSiteWaitMs: 86_400_001 },
          { maxStoredBytes: 0 },
          { maxStoredBytes: 1.5 },
          { maxStoredBytes: Infinity },
          { maxStoredBytes: Number.MAX_SAFE_INTEGER + 2 }
        ]
      ) {
        const error = yield* startWith(jobs)
        assert.strictEqual(error._tag, "InvalidJobSettings", JSON.stringify(jobs))
      }
    }))

  it.effect("refuses rates it cannot use before it starts anything", () =>
    Effect.gen(function*() {
      for (
        const rates of [
          { perGigabyte: -1 },
          { perGigabyte: Number.NaN },
          { perBrowserHour: Infinity },
          { perGigabyte: 1e308 },
          { perGigabyte: 4, perBrowserHour: -0.5 }
        ]
      ) {
        const error = yield* startWith({}, rates)
        assert.strictEqual(error._tag, "InvalidRates", JSON.stringify(rates))
      }
      // Rates it can use leave the state directory, a file, as what stops it.
      const error = yield* startWith({}, { perGigabyte: 0, perBrowserHour: Number.MAX_SAFE_INTEGER })
      assert.strictEqual(error._tag, "StorageUnavailable")
    }))

  it.effect("refuses a longest body it cannot use before it starts anything", () =>
    Effect.gen(function*() {
      for (const maxBodyMiB of [0, -1, 1.5, 101, Number.NaN]) {
        const error = yield* startWith({}, {}, maxBodyMiB)
        assert.strictEqual(error._tag, "InvalidMaxBodyMiB", String(maxBodyMiB))
      }
      // One it can use leaves the state directory, a file, as what stops it.
      for (const maxBodyMiB of [1, 100]) {
        assert.strictEqual((yield* startWith({}, {}, maxBodyMiB))._tag, "StorageUnavailable", String(maxBodyMiB))
      }
    }))

  it.effect("refuses a complete reads' score it cannot walk before it starts anything", () =>
    Effect.gen(function*() {
      const error = yield* startWith({}, {}, undefined, undefined, {
        completeReadsInAuto: true,
        completeReadScore: looping
      })
      assert.strictEqual(error._tag, "UnreadableScore")
      // Unread with the switch off, and the Engine's own read with it on, which leave the state directory as what
      // stops it.
      for (
        const others of [{ completeReadScore: looping }, { completeReadsInAuto: true }] as const
      ) assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
    }))

  it.effect("refuses a setting at the body's end alone at a level its score has no threshold for", () =>
    Effect.gen(function*() {
      const atStrict = { completeReadsInAuto: { at: "bodyEnd", level: "strict" } } as const
      const bodyEnd = { moment: "bodyEnd", threshold: 0, trees: [] } as const
      for (
        const [completeReadScore, why] of [
          [{ inputs: [], models: [bodyEnd], levels: { high: 1, balanced: 1, eager: 1 } }, "strict"],
          [{ inputs: [], models: [], levels: { strict: 1 } }, "body-end model"]
        ] as const
      ) {
        const error = yield* startWith({}, {}, undefined, undefined, { ...atStrict, completeReadScore })
        assert.strictEqual(error._tag, "UnreadableScore")
        assert.include(error._tag === "UnreadableScore" ? error.reason : "", why)
      }
      // With a body-end model and a threshold at that level, and the Engine's own score, the state directory, a
      // file, is what stops it.
      for (
        const others of [
          { ...atStrict, completeReadScore: { inputs: [], models: [bodyEnd], levels: { strict: 1 } } },
          atStrict,
          { completeReadsInAuto: { at: "bodyEnd", level: "eager" } }
        ] as const
      ) assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
    }))

  it.effect("refuses a setting with a second look at a level its score has no second look at", () =>
    Effect.gen(function*() {
      const atHigh = { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "high" } } as const
      const bodyEnd = { moment: "bodyEnd", threshold: 0, trees: [] } as const
      const levels = { strict: 1, high: 1, balanced: 1, eager: 1 }
      for (
        const completeReadScore of [
          { inputs: [], models: [bodyEnd], levels },
          { inputs: [], models: [bodyEnd], levels, secondLook: { trees: [], levels: { balanced: 1, eager: 1 } } }
        ]
      ) {
        const error = yield* startWith({}, {}, undefined, undefined, { ...atHigh, completeReadScore })
        assert.strictEqual(error._tag, "UnreadableScore")
        assert.include(error._tag === "UnreadableScore" ? error.reason : "", "second look at the level high")
      }
      // With a second look at that level, and the Engine's own score, the state directory, a file, is what stops it.
      for (
        const others of [
          {
            ...atHigh,
            completeReadScore: {
              inputs: [],
              models: [bodyEnd],
              levels,
              secondLook: { trees: [], levels: { high: 1, balanced: 1, eager: 1 } }
            }
          },
          atHigh,
          { completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "eager" } }
        ] as const
      ) assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
    }))

  it.effect("refuses memory with a score whose memory models have no model or threshold at a moment the setting decides at", () =>
    Effect.gen(function*() {
      const bodyEnd = { moment: "bodyEnd", threshold: 0, trees: [] } as const
      const levels = { strict: 1, high: 1, balanced: 1, eager: 1 }
      const secondLook = { trees: [], levels: { high: 1, balanced: 1, eager: 1 } }
      const scoreWith = (memory: CompleteReadScore.MemoryModels) => ({
        inputs: [],
        models: [bodyEnd],
        levels,
        secondLook,
        memory
      })
      const atHigh = { at: "bodyEnd", level: "high" } as const
      const lookingAtHigh = { at: "bodyEndAndHalfSecond", level: "high" } as const
      for (
        const [completeReadsInAuto, memory, why] of [
          [atHigh, { inputs: [], bodyEnd: { trees: [], levels: { strict: 1 } } }, "body-end model with memory"],
          [lookingAtHigh, { inputs: [], bodyEnd: { trees: [], levels: { high: 1 } } }, "second look with memory"],
          [
            lookingAtHigh,
            {
              inputs: [],
              bodyEnd: { trees: [], levels: { high: 1 } },
              secondLook: { trees: [], levels: { eager: 1 } }
            },
            "second look with memory"
          ]
        ] as const
      ) {
        const others = { completeReadsInAuto, completeReadScore: scoreWith(memory), earlyReadMemory: true }
        const error = yield* startWith({}, {}, undefined, undefined, others)
        assert.strictEqual(error._tag, "UnreadableScore")
        assert.include(error._tag === "UnreadableScore" ? error.reason : "", why)
        // Without memory, the same score's memory models are never read: the state directory, a file, stops it.
        const forgetting = { completeReadsInAuto, completeReadScore: scoreWith(memory) }
        assert.strictEqual((yield* startWith({}, {}, undefined, undefined, forgetting))._tag, "StorageUnavailable")
      }
      // With memory and every model at the level, or a score with no memory models, which only learns, the state
      // directory stops it.
      for (
        const completeReadScore of [
          scoreWith({
            inputs: [],
            bodyEnd: { trees: [], levels: { high: 1 } },
            secondLook: { trees: [], levels: { high: 1 } }
          }),
          { inputs: [], models: [bodyEnd], levels, secondLook }
        ]
      ) {
        const others = { completeReadsInAuto: lookingAtHigh, completeReadScore, earlyReadMemory: true }
        assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
      }
    }))

  it.effect("takes a second look at strict only with memory, by a score whose memory models decide at strict at both moments", () =>
    Effect.gen(function*() {
      const bodyEnd = { moment: "bodyEnd", threshold: 0, trees: [] } as const
      const levels = { strict: 1, high: 1, balanced: 1, eager: 1 }
      // The second look without memory has no `strict`, which the setting never reads.
      const secondLook = { trees: [], levels: { high: 1, balanced: 1, eager: 1 } }
      const atStrict = { trees: [], levels: { strict: 1 } }
      const lookingAtStrict = { at: "bodyEndAndHalfSecond", level: "strict" } as const
      const scoreWith = (memory?: CompleteReadScore.MemoryModels) => ({
        inputs: [],
        models: [bodyEnd],
        levels,
        secondLook,
        ...(memory === undefined ? {} : { memory })
      })
      const whole = scoreWith({ inputs: [], bodyEnd: atStrict, secondLook: atStrict })
      // Without memory, refused as no setting, before the score is read: the state directory, a file, is never reached.
      for (const earlyReadMemory of [undefined, false]) {
        const others = {
          completeReadsInAuto: lookingAtStrict,
          completeReadScore: whole,
          ...(earlyReadMemory === undefined ? {} : { earlyReadMemory })
        }
        assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "InvalidCompleteReadsInAuto")
      }
      for (
        const memory of [
          undefined,
          { inputs: [], bodyEnd: atStrict },
          { inputs: [], bodyEnd: atStrict, secondLook: { trees: [], levels: { high: 1 } } }
        ]
      ) {
        const others = {
          completeReadsInAuto: lookingAtStrict,
          completeReadScore: scoreWith(memory),
          earlyReadMemory: true
        }
        const error = yield* startWith({}, {}, undefined, undefined, others)
        assert.strictEqual(error._tag, "UnreadableScore", JSON.stringify(memory))
        assert.include(
          error._tag === "UnreadableScore" ? error.reason : "",
          "second look with memory at the level strict"
        )
      }
      const others = { completeReadsInAuto: lookingAtStrict, completeReadScore: whole, earlyReadMemory: true }
      assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
    }))

  it.effect("takes a second look at strict with memory by its own score, which leaves the state directory as what stops it", () =>
    Effect.gen(function*() {
      const others = {
        completeReadsInAuto: { at: "bodyEndAndHalfSecond", level: "strict" },
        earlyReadMemory: true
      } as const
      assert.strictEqual((yield* startWith({}, {}, undefined, undefined, others))._tag, "StorageUnavailable")
    }))

  it.effect("refuses a switch of memory that is no boolean, before it reads a score", () =>
    Effect.gen(function*() {
      for (const earlyReadMemory of ["false", 1, null]) {
        const error = yield* startWith({}, {}, undefined, undefined, {
          completeReadsInAuto: { at: "bodyEnd", level: "strict" },
          // As a program that reads its settings from JSON can give it, which the option's type rules out.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          earlyReadMemory: earlyReadMemory as unknown as boolean,
          completeReadScore: looping
        })
        assert.strictEqual(error._tag, "InvalidCompleteReadsInAuto", JSON.stringify(earlyReadMemory))
      }
    }))

  it.effect("refuses a setting of complete reads in auto that is no setting of it, before it reads a score", () =>
    Effect.gen(function*() {
      for (
        const completeReadsInAuto of [
          { at: "bodyStart", level: "strict" },
          { at: "bodyEnd", level: "strictest" },
          { at: "bodyEnd", level: "strict", moments: 3 },
          { at: "bodyEndAndHalfSecond", level: "strict" },
          { at: "bodyEnd" },
          null,
          "true"
        ]
      ) {
        const error = yield* startWith({}, {}, undefined, undefined, {
          // As a program that reads its settings from JSON can give it, which the option's type rules out.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          completeReadsInAuto: completeReadsInAuto as unknown as NonNullable<
            Engine.EngineOptions["completeReadsInAuto"]
          >,
          completeReadScore: looping
        })
        assert.strictEqual(error._tag, "InvalidCompleteReadsInAuto", JSON.stringify(completeReadsInAuto))
      }
    }))

  it.effect("warns once, before it opens its state directory, that complete reads in auto return nothing through a Proxy Source, and refuses nothing for it", () =>
    Effect.gen(function*() {
      const proxySource = { url: "http://proxy.test:8080" }
      const bodyEnd = { at: "bodyEnd", level: "strict" } as const
      const secondLook = { at: "bodyEndAndHalfSecond", level: "high" } as const
      for (
        const [others, warned] of [
          [{ proxySource, completeReadsInAuto: bodyEnd }, 1],
          [{ proxySource, completeReadsInAuto: secondLook }, 1],
          [{ proxySource, completeReadsInAuto: true }, 1],
          [{ proxySource, completeReadsInAuto: false }, 0],
          [{ proxySource }, 0],
          [{ completeReadsInAuto: secondLook }, 0]
        ] as const
      ) {
        const warnings: Array<string> = []
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(String(message))
        })
        const error = yield* startWith({}, {}, undefined, undefined, others).pipe(
          Effect.provide(Logger.layer([logger]))
        )
        // Not refused: the state directory, a file, is what stops it.
        assert.strictEqual(error._tag, "StorageUnavailable", JSON.stringify(others))
        assert.deepStrictEqual(
          warnings.filter((warning) => warning === Engine.proxiedCompleteReads).length,
          warned,
          JSON.stringify(others)
        )
      }
    }))

  it("gives the Fetcher no score but one checked, which a score given straight to it must be", () => {
    // The Fetcher takes only a score `checkScore` or `readScore` gave (`CheckedScore`), so that no path that builds
    // it can skip the check the Engine makes as it starts: its type refuses a score never checked, as the one above.
    // @ts-expect-error A score no check has passed is not one the Fetcher takes.
    const unchecked = Fetcher.layer({ completeReadsInAuto: true, completeReadScore: looping })
    assert.isDefined(unchecked)
  })

  it("gives each job setting left out its default", () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(Engine.JobSettings)({}), {
      concurrency: 4,
      leaseMs: 30_000,
      keepEndedForMs: 7 * 24 * 60 * 60 * 1_000,
      maxSiteWaitMs: 10 * 60 * 1_000,
      maxStoredBytes: 32 * 2 ** 30
    })
  })

  it.effect("takes job settings at each end of their ranges", () =>
    Effect.gen(function*() {
      for (
        const jobs of [
          { concurrency: 0 },
          { concurrency: 1_000 },
          { leaseMs: 1_000 },
          { leaseMs: 86_400_000 },
          { keepEndedForMs: 0 },
          { keepEndedForMs: 100 * 365 * 24 * 60 * 60 * 1_000 },
          { maxSiteWaitMs: 0 },
          { maxSiteWaitMs: 86_400_000 },
          { maxStoredBytes: 1 },
          { maxStoredBytes: Number.MAX_SAFE_INTEGER }
        ]
      ) {
        // Past the settings, the state directory, a file, stops it.
        const error = yield* startWith(jobs)
        assert.strictEqual(error._tag, "StorageUnavailable", JSON.stringify(jobs))
      }
    }))
})

describe("Engine.layer's location database", () => {
  it.effect("fails to start with none, downloading nothing, though its release list gives one", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      // Every path answered, the list among them, which gives a build's database at the server.
      const { origin, received } = yield* serveReleases((path) =>
        path === "/releases.json"
          ? [
            200,
            {},
            signedList({
              issuedAt: 1,
              builds: [{
                version: "156.0.8078.95",
                security: true,
                downloads: {},
                locationDatabase: { url: "dbip-city-lite.mmdb.gz", sha256: "a".repeat(64), size: 1, buildEpoch: 1 }
              }]
            })
          ]
          : [200, {}, "database"]
      )
      const error = yield* Effect.flip(Effect.provide(
        Effect.void,
        Engine.layer({
          browser: {
            executablePath: "/nonexistent/browser",
            screen: { width: 1, height: 1 },
            environment: Browser.environmentFrom(process.env)
          },
          locationDatabase: `${folder}/dbip-city-lite.mmdb`,
          stateDirectory: `${folder}/state`,
          allow: [],
          releaseCheck: { list: Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(`${origin}/releases.json`) }
        })
      ))
      assert.strictEqual(error._tag, "LocationDatabaseUnavailable")
      assert.deepStrictEqual(received, [])
      assert.isFalse(yield* fileSystem.exists(`${folder}/dbip-city-lite.mmdb`))
    }).pipe(Effect.scoped, trusting(), Effect.provide(NodeServices.layer)))
})

describe("Engine.layer's floor of free space", () => {
  it.effect("refuses a floor it cannot use before it starts anything, and takes one at each end of its range", () =>
    Effect.gen(function*() {
      for (const minFreeBytes of [-1, 1.5, Infinity, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
        const error = yield* startWith({}, {}, undefined, minFreeBytes)
        assert.strictEqual(error._tag, "InvalidMinFreeBytes", String(minFreeBytes))
      }
      for (const minFreeBytes of [0, Number.MAX_SAFE_INTEGER]) {
        // Past the floor, the state directory, a file, stops it.
        const error = yield* startWith({}, {}, undefined, minFreeBytes)
        assert.strictEqual(error._tag, "StorageUnavailable", String(minFreeBytes))
      }
    }))

  it.effect("keeps a gibibyte free by default, for a Batch's pages, and checks no room for 0", () =>
    Effect.gen(function*() {
      const room = Effect.succeed({ fileSystem: 0, database: 0, running: 0 })
      const floor = yield* Engine.floorOf(undefined, room)
      assert.deepStrictEqual([floor?.bytes, floor?.itemBytes], [2 ** 30, maxBatchPageResultBytes])
      assert.strictEqual((yield* Engine.floorOf(4_096, room))?.bytes, 4_096)
      assert.isUndefined(yield* Engine.floorOf(0, room))
    }))
})

const gibibytes = (count: number) => count * 2 ** 30

describe("defaultContentWorkers", () => {
  it("starts no more workers than fit in half the memory the Engine may use, each counted at its most", () => {
    // 8 and 16 GiB get one and two, and 32 and 125 GiB the cap of four.
    assert.deepStrictEqual(
      [8, 16, 32, 125].map((size) => Engine.defaultContentWorkers(gibibytes(size), 96)),
      [1, 2, 4, 4]
    )
    for (const memory of [gibibytes(8), gibibytes(16), gibibytes(32), gibibytes(125)]) {
      const workers = Engine.defaultContentWorkers(memory, 96)
      assert.isAtMost(workers * Engine.contentWorkerMemory, memory / 2, String(memory))
      // Below the cap of four, one more would not fit.
      if (workers < 4) assert.isAbove((workers + 1) * Engine.contentWorkerMemory, memory / 2, String(memory))
    }
  })

  it("starts one for each processor but one, at most four, where the memory allows more", () => {
    assert.deepStrictEqual(
      [2, 3, 5, 96].map((processors) => Engine.defaultContentWorkers(gibibytes(125), processors)),
      [1, 2, 4, 4]
    )
  })

  it("starts one at least, however little memory there is", () => {
    assert.strictEqual(Engine.defaultContentWorkers(gibibytes(1), 96), 1)
    assert.strictEqual(Engine.defaultContentWorkers(gibibytes(125), 1), 1)
  })
})

/** A machine of `memory` bytes and 96 processors, its process limited to `constrained`, or 0 for none. */
const machine = (memory: number, constrained = 0) => ({ memory, constrained, processors: 96 })

describe("contentWorkersFor", () => {
  it("counts the memory the Engine may use as its container's limit, below the machine's, or else the machine's", () => {
    // No limit, a limit above the machine's memory, as some control groups
    // report, and one below it.
    assert.deepStrictEqual(
      [machine(gibibytes(32)), machine(gibibytes(32), gibibytes(64)), machine(gibibytes(32), gibibytes(8))]
        .map((on) => Engine.contentWorkersFor(undefined, on).memory),
      [gibibytes(32), gibibytes(32), gibibytes(8)]
    )
    // A container of 8 GiB on a machine of 32 gets the one worker 8 GiB does.
    assert.strictEqual(Engine.contentWorkersFor(undefined, machine(gibibytes(32), gibibytes(8))).size, 1)
  })

  it("gives each worker a heap of 2 GiB, whatever the machine", () => {
    for (const on of [machine(gibibytes(8)), machine(gibibytes(125))]) {
      assert.strictEqual(Engine.contentWorkersFor(undefined, on).heapMb, 2048)
    }
  })

  it("keeps a number given and warns when those workers could take more than half the memory", () => {
    assert.deepStrictEqual(Engine.contentWorkersFor(4, machine(gibibytes(16))), {
      size: 4,
      heapMb: 2048,
      memory: gibibytes(16),
      warn: true
    })
    assert.isFalse(Engine.contentWorkersFor(2, machine(gibibytes(16))).warn)
    // The default never warns where it fits, and warns for the one worker
    // a machine of less than 8 GiB still gets.
    assert.isFalse(Engine.contentWorkersFor(undefined, machine(gibibytes(16))).warn)
    assert.isTrue(Engine.contentWorkersFor(undefined, machine(gibibytes(4))).warn)
    // With none, there is nothing to warn of.
    assert.isFalse(Engine.contentWorkersFor(0, machine(gibibytes(1))).warn)
  })
})

describe("ContentWorkers", () => {
  it("takes a whole number of workers from 0 to 64, and nothing else", () => {
    for (const workers of [0, 1, 64]) {
      assert.strictEqual(Schema.decodeUnknownSync(Engine.ContentWorkers)(workers), workers)
    }
    for (const workers of [-1, 1.5, 65, Infinity, Number.NaN]) {
      assert.isFalse(Schema.is(Engine.ContentWorkers)(workers), String(workers))
    }
  })
})

const options = (changes: Partial<Engine.EngineOptions> = {}): Engine.EngineOptions => ({
  browser: {
    executablePath: "/opt/xrio/chrome",
    screen: { width: 1920, height: 1080 },
    environment: {}
  },
  locationDatabase: "/var/xrio/location.mmdb",
  stateDirectory: "/var/xrio/state",
  allow: ["10.0.0.0/8", "wiki.internal"],
  ...changes
})

/** The partition of an Engine whose Sessions leave through the Proxy Source `url`. */
const through = (url: string) => Engine.cachePartition(options({ proxySource: { url } }))

describe("cacheSettings", () => {
  it("gives the cache the Engine's maximum age, its time to keep results under the same name, and its partition", () => {
    assert.deepStrictEqual(Engine.cacheSettings(options({ maxAgeMs: 60_000, keepCachedForMs: 3_600_000 })), {
      maxAgeMs: 60_000,
      keepCachedForMs: 3_600_000,
      partition: Engine.cachePartition(options())
    })
    assert.deepStrictEqual(Engine.cacheSettings(options()), { partition: Engine.cachePartition(options()) })
  })

  it("keys a score given in place of the Engine's own by the score it checked, not by the value the options hold", () => {
    const atStrict = { at: "bodyEnd", level: "strict" } as const
    // The options' score was changed to 1 after the Engine checked it at 0, which the Fetcher decides by.
    const changed = options({ completeReadsInAuto: atStrict, completeReadScore: scoreAt(1) })
    const checked = { setting: atStrict, score: scoreAt(0), given: true }
    assert.strictEqual(
      Engine.cacheSettings(changed, checked).partition,
      Engine.cachePartition(options({ completeReadsInAuto: atStrict, completeReadScore: scoreAt(0) }))
    )
    assert.notStrictEqual(Engine.cacheSettings(changed, checked).partition, Engine.cachePartition(changed))
    // The Engine's own score, read from its file, adds nothing to the key, as before.
    assert.strictEqual(
      Engine.cacheSettings(options({ completeReadsInAuto: atStrict }), { ...checked, given: false }).partition,
      Engine.cachePartition(options({ completeReadsInAuto: atStrict }))
    )
  })

  it("keys complete reads by the setting the Engine decoded, not by the options as they hold it after", () => {
    const eager = { at: "bodyEndAndHalfSecond", level: "eager" } as const
    const checked = { setting: eager, score: scoreAt(0), given: true }
    const decided = Engine.cachePartition(options({ completeReadsInAuto: eager, completeReadScore: scoreAt(0) }))
    // The options were reused with the switch off, or with no score of their own, after the Engine read them.
    for (const reused of [options(), options({ completeReadsInAuto: eager })]) {
      assert.strictEqual(Engine.cacheSettings(reused, checked).partition, decided)
    }
    // And with the switch on in options the Engine read with it off.
    assert.strictEqual(
      Engine.cacheSettings(options({ completeReadsInAuto: eager, completeReadScore: scoreAt(0) })).partition,
      Engine.cachePartition(options())
    )
  })
})

describe("cachePartition", () => {
  it("parts the results of each longest body, its default included, from those kept before there was one", () => {
    assert.notStrictEqual(Engine.cachePartition(options({ maxBodyMiB: 1 })), Engine.cachePartition(options()))
    assert.notStrictEqual(
      Engine.cachePartition(options({ maxBodyMiB: 1 })),
      Engine.cachePartition(options({ maxBodyMiB: 50 }))
    )
    assert.strictEqual(Engine.cachePartition(options({ maxBodyMiB: 100 })), Engine.cachePartition(options()))
    // The key results were kept under before the bound had none of it.
    const key: unknown = JSON.parse(Engine.cachePartition(options()))
    assert.deepInclude(key, { maxBodyMiB: Fetcher.defaultMaxBodyMiB })
  })

  it("parts the results read with each Widevine module from those read without one, whose key is as it was", () => {
    const withModule = (widevineModule: string) =>
      Engine.cachePartition(options({ browser: { ...options().browser, widevineModule } }))
    const none = Engine.cachePartition(options())
    assert.notStrictEqual(withModule("/cache/xrio/widevine/4.10.2830.0"), none)
    assert.notStrictEqual(
      withModule("/cache/xrio/widevine/4.10.2830.0"),
      withModule("/cache/xrio/widevine/4.10.2891.0")
    )
    assert.notInclude(none, "widevineModule")
  })

  // Not on Windows, which takes no locale from LC_ALL, so that the two processes there would not order the names
  // differently and the case would show nothing.
  it.effect.skipIf(process.platform === "win32")(
    "gives the same key whatever the process's locale",
    () =>
      Effect.gen(function*() {
        const keyIn = Effect.fnUntraced(function*(locale: string) {
          const { printed, exitCode, stderr } = yield* CacheKeyProcess.run(locale)
          assert.strictEqual(exitCode, 0, stderr)
          assert.isTrue(Option.isSome(printed), stderr)
          return Option.getOrThrow(printed)
        })
        const english = yield* keyIn("en_US.UTF-8")
        const estonian = yield* keyIn("et_EE.UTF-8")
        // The two locales do order the names differently in these processes.
        assert.notStrictEqual(english.order, estonian.order)
        assert.strictEqual(english.key, estonian.key)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it("parts the results of each set of Sites pinned to http, which auto reads there without httpInAuto, and of no other pin", () => {
    const pinned = (pinnedModes: Playbook.PinnedModesSettings) =>
      Engine.cachePartition(options({ playbooks: { pinnedModes } }))
    const base = Engine.cachePartition(options())
    assert.notStrictEqual(pinned({ "example.com": "http" }), base)
    assert.notStrictEqual(pinned({ "example.com": "http" }), pinned({ "example.org": "http" }))
    // In any order, and whatever the other pins.
    assert.strictEqual(
      pinned({ "example.org": "http", "example.com": "http", "example.net": "headed" }),
      pinned({ "example.com": "http", "example.org": "http" })
    )
    assert.strictEqual(pinned({ "example.com": "headless", "example.net": "headed" }), base)
  })

  it("parts the results of auto taking complete reads at a body's end, and keeps the key without it", () => {
    const base = Engine.cachePartition(options())
    assert.notStrictEqual(Engine.cachePartition(options({ completeReadsInAuto: true })), base)
    assert.strictEqual(Engine.cachePartition(options({ completeReadsInAuto: false })), base)
  })

  it("parts the results of each setting of complete reads in auto from every other's", () => {
    const keys = [
      options(),
      options({ completeReadsInAuto: true }),
      ...(["strict", "high", "balanced", "eager"] as const).map((level) =>
        options({ completeReadsInAuto: { at: "bodyEnd", level } })
      ),
      ...(["high", "balanced", "eager"] as const).map((level) =>
        options({ completeReadsInAuto: { at: "bodyEndAndHalfSecond", level } })
      )
    ].map(Engine.cachePartition)
    assert.strictEqual(new Set(keys).size, keys.length)
    // The three moments keep the key they had before there were levels.
    assert.include(keys[1], `"completeReadsInAuto":true`)
  })

  it("parts the results of complete reads at a level by a score given in place of the Engine's own", () => {
    const atStrict = { at: "bodyEnd", level: "strict" } as const
    const keyOf = (others: Partial<Engine.EngineOptions>) => Engine.cachePartition(options(others))
    // Two scores at the same level keep apart, and from the Engine's own; the same score keeps its key.
    const keys = [
      keyOf({ completeReadsInAuto: atStrict }),
      keyOf({ completeReadsInAuto: atStrict, completeReadScore: scoreAt(0) }),
      keyOf({ completeReadsInAuto: atStrict, completeReadScore: scoreAt(1) })
    ]
    assert.strictEqual(new Set(keys).size, keys.length)
    assert.strictEqual(keyOf({ completeReadsInAuto: atStrict, completeReadScore: scoreAt(1) }), keys[2])
    // By what the score's fields hold, whatever its value says of itself as JSON.
    const claimingZero = (strict: number) => Object.assign(scoreAt(strict), { toJSON: () => scoreAt(0) })
    assert.notStrictEqual(
      keyOf({ completeReadsInAuto: atStrict, completeReadScore: claimingZero(0) }),
      keyOf({ completeReadsInAuto: atStrict, completeReadScore: claimingZero(1) })
    )
    // A score given with the switch off reads nothing, and parts nothing.
    assert.strictEqual(keyOf({ completeReadScore: scoreAt(0) }), Engine.cachePartition(options()))
  })

  it("parts the results of complete reads at a level by whether they learn from a Site's earlier pages", () => {
    const keyOf = (others: Partial<Engine.EngineOptions>) => Engine.cachePartition(options(others))
    for (const level of [{ at: "bodyEnd", level: "strict" }, { at: "bodyEndAndHalfSecond", level: "high" }] as const) {
      const without = keyOf({ completeReadsInAuto: level })
      assert.notStrictEqual(keyOf({ completeReadsInAuto: level, earlyReadMemory: true }), without)
      // Off, given or not, keeps the key results were kept under before there was memory.
      assert.strictEqual(keyOf({ completeReadsInAuto: level, earlyReadMemory: false }), without)
    }
    // Memory changes nothing at every moment, nor with the switch off.
    assert.strictEqual(
      keyOf({ completeReadsInAuto: true, earlyReadMemory: true }),
      keyOf({ completeReadsInAuto: true })
    )
    assert.strictEqual(keyOf({ earlyReadMemory: true }), Engine.cachePartition(options()))
  })

  it("keeps the key of complete reads at every moment, with a score given or not", () => {
    const base = Engine.cachePartition(options({ completeReadsInAuto: true }))
    assert.strictEqual(
      Engine.cachePartition(options({ completeReadsInAuto: true, completeReadScore: scoreAt(0) })),
      base
    )
    const key: unknown = JSON.parse(base)
    assert.deepInclude(key, { completeReadsInAuto: true })
    assert.notProperty(key, "completeReadScore")
  })

  it("differs by browser, by route and by the private destinations allowed, in any order", () => {
    const base = Engine.cachePartition(options())
    assert.strictEqual(Engine.cachePartition(options({ allow: ["wiki.internal", "10.0.0.0/8"] })), base)
    assert.strictEqual(Engine.cachePartition(options({ maxAgeMs: 60_000, echoEndpoint: "https://echo.test/" })), base)
    // Variables that are the same for each run of a user, or differ between
    // shells and logins, without changing a page; and the display, which a
    // headless browser does not read and a headed one on Linux gets from an
    // X server of its own.
    assert.strictEqual(
      Engine.cachePartition(options({
        browser: {
          ...options().browser,
          environment: {
            PATH: "/usr/bin",
            HOME: "/home/a",
            XDG_SESSION_ID: "7",
            TMPDIR: "/tmp/a",
            DISPLAY: "localhost:10.0",
            WAYLAND_DISPLAY: "wayland-1"
          }
        }
      })),
      base
    )
    assert.strictEqual(
      Engine.cachePartition(options({
        browser: { ...options().browser, startTimeout: "30 seconds", stderrFile: "/tmp/stderr" }
      })),
      base
    )
    // The page variables in either order.
    const inOrder = (environment: Readonly<Record<string, string>>) =>
      Engine.cachePartition(options({ browser: { ...options().browser, environment } }))
    assert.strictEqual(
      inOrder({ TZ: "UTC", LANG: "en_US.UTF-8", LC_ALL: "C" }),
      inOrder({ LC_ALL: "C", LANG: "en_US.UTF-8", TZ: "UTC" })
    )
    for (
      const changed of [
        options({ allow: ["10.0.0.0/8"] }),
        options({ allow: [] }),
        options({ browser: { ...options().browser, executablePath: "/opt/google/chrome" } }),
        options({ browser: { ...options().browser, screen: { width: 1280, height: 720 } } }),
        options({ browser: { ...options().browser, environment: { TZ: "Europe/Berlin" } } }),
        options({ browser: { ...options().browser, environment: { LC_ALL: "de_DE.UTF-8" } } }),
        options({ browser: { ...options().browser, environment: { FONTCONFIG_FILE: "/etc/fonts/other.conf" } } }),
        options({ locationDatabase: "/var/xrio/other.mmdb" }),
        options({ proxySource: { url: "http://user-session-a:secret@proxy.test:8000" } })
      ]
    ) {
      assert.notStrictEqual(Engine.cachePartition(changed), base)
    }
  })

  it("keeps a Proxy Source's password out, and tells sources apart by everything else", () => {
    const partition = through("http://user-session-a:secret@proxy.test:8000")
    assert.notInclude(partition, "secret")
    assert.strictEqual(through("http://user-session-a:other@proxy.test:8000"), partition)
    for (
      const other of [
        "socks5://user-session-a:secret@proxy.test:8000",
        "http://user-country-us-session-a:secret@proxy.test:8000",
        "http://user-session-a:secret@proxy.test:8001"
      ]
    ) {
      assert.notStrictEqual(through(other), partition, other)
    }
  })
})

describe("Engine.answeringOutdated", () => {
  // `Engine.Outdated` as a test gives it, by hand: the Engine's own, on Storage, is held by the server's tests.
  const outdated = Engine.outdatedOf(refusal)
  /** `Engine.Outdated` that finds the newer version once `found` says so. */
  const outdatedOnce = (found: () => boolean) => ({
    now: Effect.sync(() => found() ? Option.some(outdated) : Option.none()),
    found: Effect.never
  })

  it.effect("refuses a request with engine_outdated before it starts once the newer version is found", () =>
    Effect.gen(function*() {
      let ran = false
      const exit = yield* Effect.exit(
        Engine.answeringOutdated(Effect.sync(() => ran = true)).pipe(
          Effect.provideService(Engine.Outdated, outdatedOnce(() => true))
        )
      )
      assert.deepStrictEqual(exit, Exit.fail(outdated))
      assert.isFalse(ran)
      assert.strictEqual(outdated.message, refusal.message)
      assert.deepStrictEqual([outdated.databaseVersion, outdated.knownVersion], [refusal.found, refusal.known])
    }))

  it.effect("ends with engine_outdated in place of any end that came once it was found, and keeps an end before", () =>
    Effect.gen(function*() {
      let found = false
      const provided = Effect.provideService(Engine.Outdated, outdatedOnce(() => found))
      // The request's own statement was the first Storage refused.
      const refused = Effect.sync(() => found = true).pipe(Effect.andThen(Effect.fail("its module's error")))
      assert.deepStrictEqual(yield* Effect.exit(provided(Engine.answeringOutdated(refused))), Exit.fail(outdated))
      // A write of its own was refused while it still answered, as a cached result's.
      found = false
      const answered = Effect.sync(() => found = true).pipe(Effect.as("answer"))
      assert.deepStrictEqual(yield* Effect.exit(provided(Engine.answeringOutdated(answered))), Exit.fail(outdated))
      // One interrupted ends so.
      found = false
      const interrupted = Effect.sync(() => found = true).pipe(Effect.andThen(Effect.interrupt))
      const stopped = yield* Effect.exit(provided(Engine.answeringOutdated(interrupted)))
      assert.isTrue(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
      found = false
      assert.deepStrictEqual(
        yield* Effect.exit(provided(Engine.answeringOutdated(Effect.fail("another error")))),
        Exit.fail("another error")
      )
      assert.strictEqual(yield* provided(Engine.answeringOutdated(Effect.succeed("answer"))), "answer")
      // An answer that reports a write it committed, as a job's submission, is kept, and its failure is not.
      found = false
      assert.strictEqual(yield* provided(Engine.answeringOutdated(answered, { commits: true })), "answer")
      found = false
      assert.deepStrictEqual(
        yield* Effect.exit(provided(Engine.answeringOutdated(refused, { commits: true }))),
        Exit.fail(outdated)
      )
      // Without an Engine's own, none is found.
      assert.strictEqual(yield* Engine.answeringOutdated(Effect.succeed("answer")), "answer")
    }))
})
