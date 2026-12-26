// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import {
  CdpConnectionClosed,
  CdpMessageTooLarge,
  CdpProtocolError,
  CdpTargetGone,
  CdpTimeout,
  Page,
  Targets
} from "@xrio-ai/driver"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  References,
  Result,
  Schema,
  Scope,
  Tracer
} from "effect"
import { MaxOpsBeforeYield } from "effect/Scheduler"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  Blocked,
  FailureMeta,
  FetchRequest,
  ForbiddenTarget,
  HttpUrl,
  Internal,
  InvalidRequest,
  maxPageDepth,
  NavigationFailed,
  Timeout,
  toErrorBody
} from "xrio-contract"
import {
  afterIdleWait,
  attemptEnd,
  autoModesFrom,
  awaitNetworkIdle,
  awaitOwnNavigation,
  blanksOnSettling,
  browserFailureOf,
  captureNote,
  captureOfJudged,
  captureWhileShown,
  checkPageOptions,
  checkRequest,
  closeAndHandOver,
  closeBy,
  closeInOrder,
  closeKeptAttempt,
  closeOnce,
  dataOf,
  decidedUnlessAbandoned,
  type DiagnosisFailure,
  diagnosticError,
  diagnosticRetryVerdictOf,
  documentBounds,
  drawnRegionDeadline,
  endAttempt,
  failedOnItsExit,
  failedOrRefused,
  FileToDownload,
  firstRead,
  heldOrLost,
  heldOrNoTurn,
  idleBoundsFrom,
  InvalidCompleteReadsInAuto,
  InvalidMaxBodyBytes,
  judgedAfterWait,
  judgingInTurn,
  judgingTime,
  keptForAnswerMs,
  keptTakingAwayBy,
  lateRecordingMs,
  learnedOnce,
  madeBy,
  make,
  makeContentTurn,
  makeRecordings,
  mebibyte,
  NoAnswer,
  NotAPage,
  notSetUp,
  type PageOutcome,
  pageRefusalOf,
  pauseBeforeJudging,
  pauseCreditedTo,
  type Recordings,
  recordOnceAsked,
  recordWithin,
  RedirectStopped,
  type Refused,
  refusedPageOf,
  rendererCrashed,
  retryVerdictOf,
  screenshotRefusal,
  screenshotRefused,
  screenshotTooLong,
  settlesFirst,
  stillShown,
  TextTooLong,
  unreadRefusal,
  verdictOf,
  waitsForIdle,
  withinScreenshotsLength,
  withinTimeLimit,
  withRedirectJudge
} from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as Playbook from "../src/Playbook.ts"
import * as Politeness from "../src/Politeness.ts"
import { Site } from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import * as UrlNaming from "../src/UrlNaming.ts"
import { eventPage } from "./EventPages.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { newStateDirectory } from "./Paths.ts"
import { openPlaybooks, unlearned } from "./Playbooks.ts"
import { hour, withWallTime } from "./WallClock.ts"

const failure = (reason: string, requestSent = false) =>
  new Page.NavigationError({ url: "https://a.test/", reason, download: false, requestSent })

/** What was taken away, as the browser refused the command that showed it now. */
const takenNow = (what: Page.TakenAway["what"]) => Effect.map(Monotonic.now, (atMs): Page.TakenAway => ({ what, atMs }))

describe("keptTakingAwayBy", () => {
  it.effect("ends a read with KeptTakingAway when the page takes away what it named once its deadline has come", () =>
    Effect.gen(function*() {
      const readBy = Monotonic.after(yield* Monotonic.now, 1_000)
      const reading = yield* Effect.forkChild(Effect.flip(keptTakingAwayBy(
        (readAgain) =>
          Effect.gen(function*() {
            yield* readAgain(yield* takenNow("document"))
            yield* Effect.sleep("1500 millis")
            yield* readAgain(yield* takenNow("element"))
            return yield* Effect.never
          }),
        readBy,
        "https://a.test/"
      )))
      yield* TestClock.adjust("1499 millis")
      assert.isUndefined(reading.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.deepInclude(yield* Fiber.join(reading), { _tag: "KeptTakingAway", taken: "element" })
    }))

  it.effect("lets a read go on past its deadline when the page took nothing away from it since", () =>
    Effect.gen(function*() {
      const readBy = Monotonic.after(yield* Monotonic.now, 1_000)
      // Made again once, at once, and slow after it, as a read the browser holds while the page runs a long task;
      // then made again once more for a refusal that came before the deadline, told after it, as when the browser
      // held the check of that refusal.
      const reading = yield* Effect.forkChild(keptTakingAwayBy(
        (readAgain) =>
          Effect.gen(function*() {
            yield* readAgain(yield* takenNow("element"))
            const refused = yield* takenNow("element")
            yield* Effect.sleep("2 seconds")
            yield* readAgain(refused)
            yield* Effect.sleep("1 second")
            return "read"
          }),
        readBy,
        "https://a.test/"
      ))
      yield* TestClock.adjust("3 seconds")
      assert.strictEqual(yield* Fiber.join(reading), "read")
    }))
})

describe("recordWithin", () => {
  it.effect("does not wait for a recording, nor stop it, which lands later and logs nothing", () =>
    Effect.gen(function*() {
      const { layer, reasons } = yield* unlearned
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      let landed = false
      let stopped = false
      const committing = Effect.sleep("2 seconds").pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            landed = true
          })
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            stopped = true
          })
        )
      )
      // The attempt returns with the test's clock unmoved.
      yield* recordWithin(committing, deadline, yield* makeRecordings).pipe(Effect.provide(layer))
      assert.isFalse(landed)
      // Storage ends a real recording's waits at the cut, so it ends by
      // itself; it is never stopped, so that its failure is logged.
      yield* TestClock.adjust("2 seconds")
      assert.isTrue(landed)
      assert.isFalse(stopped)
      assert.deepStrictEqual(yield* reasons, [])
    }).pipe(Effect.scoped))

  it.effect("logs the failure of a recording that fails after the cut, as a COMMIT that fails late, with its reason", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      const committing = Effect.sleep("2 seconds").pipe(
        Effect.andThen(Effect.fail(new Playbook.PlaybookFailed({ reason: "FOREIGN KEY constraint failed" })))
      )
      yield* recordWithin(committing, deadline, yield* makeRecordings).pipe(Effect.provide(layer))
      yield* TestClock.adjust("2 seconds")
      assert.strictEqual(yield* next, "FOREIGN KEY constraint failed")
    }).pipe(Effect.scoped))

  it.effect("makes the Fetcher's close wait for a recording to end, which lands", () =>
    Effect.gen(function*() {
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      let landed = false
      const recording = Effect.sleep("500 millis").pipe(Effect.andThen(Effect.sync(() => {
        landed = true
      })))
      const fetcher = yield* Scope.make()
      const recordings = yield* makeRecordings.pipe(Scope.provide(fetcher))
      yield* recordWithin(recording, deadline, recordings).pipe(Effect.forkChild)
      yield* TestClock.adjust("100 millis")
      const closing = yield* Effect.forkChild(Scope.close(fetcher, Exit.void))
      yield* TestClock.adjust("100 millis")
      assert.isUndefined(closing.pollUnsafe())
      yield* TestClock.adjust("300 millis")
      yield* Fiber.join(closing)
      assert.isTrue(landed)
    }).pipe(Effect.scoped))

  it.effect("logs a recording that ends with a defect, as a failed COMMIT whose rollback failed too, with its cause", () =>
    Effect.gen(function*() {
      const { layer, next, causes } = yield* unlearned
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      yield* recordWithin(
        Effect.die(new Error("the rollback failed")),
        deadline,
        yield* makeRecordings
      ).pipe(
        Effect.provide(layer)
      )
      assert.strictEqual(yield* next, "the recording failed")
      const [cause] = yield* causes
      assert.isTrue(cause !== undefined && Cause.hasDies(cause))
    }).pipe(Effect.scoped))

  it.effect("gives a recording that comes after the page's cut lateRecordingMs from then, and the attempt does not wait for it", () =>
    Effect.gen(function*() {
      const { layer, next, reasons } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const site = Site.make("example.com")
      const record = playbooks.record({ site, mode: "http", verdict: "timeout" })
      const recordings = yield* makeRecordings
      // Past the page's deadline, as an attempt that ended there comes. Each
      // attempt below returns with the test's clock unmoved: one that waited
      // for its recording would wait for the clock.
      const late = Effect.flatMap(
        Monotonic.now,
        (now) => recordWithin(record, Monotonic.after(now, -1), recordings).pipe(Effect.provide(layer))
      )
      // With the connection free, it lands.
      yield* late
      assert.strictEqual((yield* playbooks.show(site)).modes.http?.attempts, 1)
      // Beside another Engine's lock, the recording waits on, and lands once
      // the lock is let go before its cut.
      const other = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* late
      yield* TestClock.adjust(lateRecordingMs - Duration.toMillis(Storage.longestLockRetrySleep))
      other.exec("ROLLBACK")
      yield* TestClock.adjust(Storage.longestLockRetrySleep)
      assert.strictEqual((yield* playbooks.show(site)).modes.http?.attempts, 2)
      assert.deepStrictEqual(yield* reasons, [])
      // Held past its cut, the lock ends it there, without its 5 s.
      other.exec("BEGIN IMMEDIATE")
      yield* late
      yield* TestClock.adjust(lateRecordingMs)
      assert.strictEqual(yield* next, "a lock, or this Engine's own work, outlasted the time a late recording is given")
      other.exec("ROLLBACK")
      yield* TestClock.adjust(Storage.longestLockRetrySleep)
      assert.strictEqual((yield* playbooks.show(site)).modes.http?.attempts, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("counts a recording that comes at its page's cut, or between it and the page's deadline, as late, and one a millisecond before it as on time", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const site = Site.make("example.com")
      const recordings = yield* makeRecordings
      const other = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      // Another Engine's lock, let go 30 ms after the recording comes: a late
      // recording, given lateRecordingMs, lands; an on-time one, whose cut
      // is 1 ms after it comes, is ended there.
      const comingWith = (leftMs: number) =>
        Effect.gen(function*() {
          other.exec("BEGIN IMMEDIATE")
          const deadline = Monotonic.after(yield* Monotonic.now, leftMs)
          yield* recordWithin(playbooks.record({ site, mode: "http", verdict: "timeout" }), deadline, recordings).pipe(
            Effect.provide(layer)
          )
          yield* TestClock.adjust(30)
          other.exec("ROLLBACK")
          yield* TestClock.adjust(Storage.longestLockRetrySleep)
          return (yield* playbooks.show(site)).modes.http?.attempts ?? 0
        })
      // At the cut, and between it and the deadline.
      assert.strictEqual(yield* comingWith(keptForAnswerMs), 1)
      assert.strictEqual(yield* comingWith(keptForAnswerMs - 20), 2)
      // A millisecond before the cut.
      assert.strictEqual(yield* comingWith(keptForAnswerMs + 1), 2)
      assert.strictEqual(yield* next, "the page's time ran out before the attempt was recorded")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("lands a late recording that gets this Engine's connection before its cut, and starts no transaction of one that gets it after, and the attempt waits for neither", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const site = Site.make("example.com")
      const recordings = yield* makeRecordings
      const late = Effect.flatMap(Monotonic.now, (now) =>
        recordWithin(
          playbooks.record({ site, mode: "http", verdict: "timeout" }),
          Monotonic.after(now, -1),
          recordings
        ).pipe(Effect.provide(layer)))
      for (const heldMs of [lateRecordingMs - 1, lateRecordingMs + 1]) {
        // This Engine's own work holds the connection; the attempt returns
        // with the test's clock unmoved.
        const held = yield* Scope.make()
        yield* storage.sql.reserve.pipe(Scope.provide(held))
        yield* late
        yield* TestClock.adjust(heldMs)
        yield* Scope.close(held, Exit.void)
        yield* TestClock.adjust(Storage.longestLockRetrySleep)
        if (heldMs > lateRecordingMs) {
          assert.strictEqual(
            yield* next,
            "a lock, or this Engine's own work, outlasted the time a late recording is given"
          )
        }
        assert.strictEqual((yield* playbooks.show(site)).modes.http?.attempts, 1)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // As an attempt that got no answer at all records once its browser's
  // network service has answered, which can take a while on a healthy one.
  it.effect("counts a late recording's time from when what it waits for answers, and records nothing when that refuses it", () =>
    Effect.gen(function*() {
      const { layer, reasons } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const site = Site.make("example.com")
      const recordings = yield* makeRecordings
      for (const answer of [true, false]) {
        // Its page's time has run out; the answer comes 100 ms later, past the time a late recording is given.
        yield* Effect.flatMap(Monotonic.now, (now) =>
          recordOnceAsked(
            Effect.as(Effect.sleep("100 millis"), answer),
            playbooks.record({ site, mode: "http", verdict: "timeout" }),
            Monotonic.after(now, -1),
            recordings
          )).pipe(Effect.provide(layer))
        yield* TestClock.adjust("100 millis")
        yield* TestClock.adjust(Storage.longestLockRetrySleep)
      }
      // Recorded once, after the answer that let it, and nothing is logged.
      assert.strictEqual((yield* playbooks.show(site)).modes.http?.attempts, 1)
      assert.deepStrictEqual(yield* reasons, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts no recording once the recordings' own close has begun", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      let ran = 0
      const recording = Effect.sync(() => {
        ran++
      })
      const fetcher = yield* Scope.make()
      const recordings = yield* makeRecordings.pipe(Scope.provide(fetcher))
      yield* Scope.close(fetcher, Exit.void)
      yield* recordWithin(recording, Monotonic.after(yield* Monotonic.now, 1_000), recordings).pipe(
        Effect.provide(layer)
      )
      assert.strictEqual(yield* next, "the Fetcher was closing before the attempt was recorded")
      assert.strictEqual(ran, 0)
    }).pipe(Effect.scoped))

  it.effect("logs every recording the Fetcher's close refuses, however soon its caller is stopped, one step at a time", () =>
    Effect.gen(function*() {
      const { layer, reasons } = yield* unlearned
      const fetcher = yield* Scope.make()
      const closed = yield* makeRecordings.pipe(Scope.provide(fetcher))
      yield* Scope.close(fetcher, Exit.void)
      let refused = 0
      // Counts each refusal in the step that makes it, which no stop enters.
      const recordings: Recordings = {
        start: (recording) =>
          Effect.uninterruptible(Effect.tap(closed.start(recording), (started) =>
            Effect.sync(() => {
              if (!started) refused++
            })))
      }
      for (let steps = 0; steps < 40; steps++) {
        const caller = yield* Effect.forkChild(
          recordWithin(Effect.void, Monotonic.after(yield* Monotonic.now, 1_000), recordings).pipe(
            Effect.provide(layer),
            Effect.provideService(MaxOpsBeforeYield, 1)
          )
        )
        for (let step = 0; step < steps; step++) yield* Effect.yieldNow
        yield* Fiber.interrupt(caller)
        const logged = (yield* reasons).length
        assert.strictEqual(logged, refused, `stopped after ${steps} steps`)
      }
      assert.isAbove(refused, 0)
    }).pipe(Effect.scoped))

  it.effect("records the attempt of a Fetch the Fetcher's close drains, and waits for that recording", () =>
    Effect.gen(function*() {
      const { layer, reasons } = yield* unlearned
      const fetcher = yield* Scope.make()
      const recordings = yield* makeRecordings.pipe(Scope.provide(fetcher))
      let landed = false
      const recording = Effect.sleep("100 millis").pipe(Effect.andThen(Effect.sync(() => {
        landed = true
      })))
      const deadline = Monotonic.after(yield* Monotonic.now, 10_000)
      // A Fetch whose attempt the close stops, in the Fetcher's scope as a
      // live load is, and which records as it ends: the close stops it before
      // it closes the recordings, so the recording is taken, and waited for.
      yield* Effect.forkIn(
        Effect.never.pipe(
          Effect.onExit(() => recordWithin(recording, deadline, recordings).pipe(Effect.provide(layer)))
        ),
        fetcher
      )
      yield* Effect.yieldNow
      const close = yield* Effect.forkChild(Scope.close(fetcher, Exit.void))
      yield* TestClock.adjust("50 millis")
      assert.isUndefined(close.pollUnsafe())
      yield* TestClock.adjust("50 millis")
      yield* Fiber.join(close)
      assert.isTrue(landed)
      assert.deepStrictEqual(yield* reasons, [])
    }).pipe(Effect.scoped))

  it.effect("makes the Fetcher's close, begun from a recording's first step, wait for that recording", () =>
    Effect.gen(function*() {
      const fetcher = yield* Scope.make()
      const recordings = yield* makeRecordings.pipe(Scope.provide(fetcher))
      let landed = false
      const closing = yield* Deferred.make<Fiber.Fiber<void>>()
      const recording = Effect.gen(function*() {
        yield* Deferred.succeed(
          closing,
          yield* Effect.forkDetach(Scope.close(fetcher, Exit.void), { startImmediately: true })
        )
        yield* Effect.sleep("100 millis")
        landed = true
      })
      yield* recordWithin(recording, Monotonic.after(yield* Monotonic.now, 1_000), recordings).pipe(Effect.forkChild)
      const close = yield* Deferred.await(closing)
      yield* TestClock.adjust("50 millis")
      assert.isUndefined(close.pollUnsafe())
      yield* TestClock.adjust("50 millis")
      yield* Fiber.join(close)
      assert.isTrue(landed)
    }).pipe(Effect.scoped))

  it.effect("lets the Fetcher's close end, however soon a recording's caller is stopped, one step at a time", () =>
    Effect.gen(function*() {
      for (let steps = 0; steps < 40; steps++) {
        const fetcher = yield* Scope.make()
        const recordings = yield* makeRecordings.pipe(Scope.provide(fetcher))
        const caller = yield* Effect.forkChild(
          recordWithin(Effect.sleep("10 millis"), Monotonic.after(yield* Monotonic.now, 1_000), recordings).pipe(
            Effect.provideService(MaxOpsBeforeYield, 1)
          )
        )
        for (let step = 0; step < steps; step++) yield* Effect.yieldNow
        yield* Fiber.interrupt(caller)
        const close = yield* Effect.forkChild(Scope.close(fetcher, Exit.void))
        // A recording counted but never started would hold the close for
        // good, and the test with it.
        yield* TestClock.adjust("10 millis")
        yield* Fiber.join(close)
      }
    }).pipe(Effect.scoped))

  it.effect("logs a lock's failure at the cut as the cut's, and any other failure there with its own reason", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      for (
        const [error, reason] of [
          [
            new Playbook.PlaybookFailed({ reason: "database is locked", locked: true }),
            "the page's time ran out before the attempt was recorded"
          ],
          [new Playbook.PlaybookFailed({ reason: "the disk is full" }), "the disk is full"]
        ] as const
      ) {
        const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
        // A failure that comes at the cut.
        const failing = Effect.sleep(Duration.millis(1_000 - keptForAnswerMs)).pipe(Effect.andThen(Effect.fail(error)))
        const fiber = yield* Effect.forkChild(
          recordWithin(failing, deadline, yield* makeRecordings).pipe(Effect.provide(layer))
        )
        yield* TestClock.adjust(1_000 - keptForAnswerMs)
        yield* Fiber.join(fiber)
        assert.strictEqual(yield* next, reason)
      }
    }).pipe(Effect.scoped))

  it.effect("starts no transaction of a recording that waits for this Engine's connection past the cut", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const site = Site.make("example.com")
      // This Engine's own work holds the connection past the cut.
      const held = yield* Scope.make()
      yield* storage.sql.reserve.pipe(Scope.provide(held))
      const deadline = Monotonic.after(yield* Monotonic.now, 300)
      const fiber = yield* Effect.forkChild(
        recordWithin(
          playbooks.record({ site, mode: "http", verdict: "ok" }),
          deadline,
          yield* makeRecordings
        ).pipe(
          Effect.provide(layer)
        )
      )
      yield* TestClock.adjust(300 - keptForAnswerMs)
      yield* Fiber.join(fiber)
      yield* TestClock.adjust("100 millis")
      yield* Scope.close(held, Exit.void)
      // Storage's refusal at the cut, which `PlaybookFailed` marks as a
      // lock's, is logged as the cut's.
      assert.strictEqual(yield* next, "the page's time ran out before the attempt was recorded")
      assert.deepStrictEqual((yield* playbooks.show(site)).modes, {})
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("logs a recording that fails, with its reason", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      yield* recordWithin(
        Effect.fail(new Playbook.PlaybookFailed({ reason: "the disk is full" })),
        deadline,
        yield* makeRecordings
      ).pipe(Effect.provide(layer))
      assert.strictEqual(yield* next, "the disk is full")
    }).pipe(Effect.scoped))

  it.effect("ends a recording another Engine's lock holds up at its cut, keptForAnswerMs before the page's deadline, and leaves none of it", () =>
    Effect.gen(function*() {
      const { layer, next } = yield* unlearned
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const playbooks = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const other = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const site = Site.make("example.com")
      // A page with 300 ms of its time left, under the lock's 5 s wait.
      const deadline = Monotonic.after(yield* Monotonic.now, 300)
      const fiber = yield* Effect.forkChild(
        recordWithin(
          playbooks.record({ site, mode: "http", verdict: "ok" }),
          deadline,
          yield* makeRecordings
        ).pipe(
          Effect.provide(layer)
        )
      )
      yield* TestClock.adjust(300 - keptForAnswerMs)
      yield* Fiber.join(fiber)
      // Ended by the cut, which ends the lock's wait, not by its 5 s.
      assert.strictEqual(yield* next, "the page's time ran out before the attempt was recorded")
      other.exec("ROLLBACK")
      // A recording still trying would now take the lock and land.
      yield* TestClock.adjust(Storage.longestLockRetrySleep)
      assert.deepStrictEqual((yield* playbooks.show(site)).modes, {})
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

class OutOfRules extends Schema.TaggedError<OutOfRules>()("OutOfRules", {
  target: Schema.String,
  meta: Schema.optionalKey(FailureMeta)
}) {
  withMeta(meta: FailureMeta) {
    return new OutOfRules({ target: this.target, meta })
  }
}

/** The `meta` of a Fetch that a refused redirect ended, as the Fetcher gives it with the refusal. */
const refusedMeta: FailureMeta = {
  mode: "http",
  session: { id: "S1", os: "windows" },
  attempts: 1,
  timingsMs: { total: 20 },
  cost: { bytes: 300, browserMs: 3 }
}

// A Fetch that asks `mayFollow` of each target in turn, and ends refused at the first it refuses.
const fetchThrough =
  (targets: ReadonlyArray<string>) => (mayFollow: ((redirect: Page.Redirect) => Effect.Effect<boolean>) | undefined) =>
    Effect.gen(function*() {
      for (const [index, target] of targets.entries()) {
        const redirect = redirectTo(target, `R${index}`)
        if (mayFollow !== undefined && !(yield* mayFollow(redirect))) {
          return yield* new RedirectStopped({ requestId: redirect.requestId, meta: refusedMeta })
        }
      }
      return "fetched"
    })

/** A redirect of `https://a.test/` to `target`, paused by `requestId`. */
const redirectTo = (target: string, requestId: string): Page.Redirect => ({
  url: "https://a.test/",
  status: 302,
  headers: [{ name: "location", value: target }],
  target,
  requestId,
  loaderId: undefined
})

const redirecting = Site.make("a.test")

// Far past any test's end, for requests that may wait as long as they need.
const noDeadline = Monotonic.at(Number.MAX_SAFE_INTEGER)

/** Limits whose first error holds a Site 100 ms, doubled for each error in a row after it. */
const backingOff = Politeness.make({ maxInFlight: 1, intervalMs: 0, backoffMs: 100, maxBackoffMs: 60_000 })

/** How many pages of `a.test` are in flight, from their start to their end, and the most at once. */
interface InFlight {
  now: number
  most: number
}

/**
 * A page of `a.test` in its turn of `politeness`, as an attempt runs it:
 * its `redirects`, each asked of `judge` through `judgingInTurn` when one is
 * given, as the browser pauses them; then, unless one was refused, loading
 * for `loadMs`, and the Site's last answer, if any, told as `watchInTurn`
 * tells it. A page `replaced` goes on past a refused redirect, as when a
 * newer navigation had replaced it. Counted in `inFlight`, if given, from
 * its start to its end. What it ended with, when it started and ended, and
 * what `politeness` holds `a.test` for then, in milliseconds, if anything.
 */
const pageInTurn = (
  politeness: Politeness.Politeness["Service"],
  page: {
    readonly redirects: number
    readonly answer?: Politeness.Answer
    readonly loadMs?: number
    readonly judge?: ((redirect: Page.Redirect) => Effect.Effect<boolean>) | undefined
    readonly replaced?: boolean
    readonly inFlight?: InFlight
  }
) =>
  Effect.scoped(Effect.gen(function*() {
    const turn = yield* politeness.turn(redirecting, noDeadline)
    yield* turn.start
    const startedAt = yield* Clock.currentTimeMillis
    const { inFlight } = page
    if (inFlight !== undefined) {
      inFlight.now++
      inFlight.most = Math.max(inFlight.most, inFlight.now)
      yield* Effect.addFinalizer(() => Effect.sync(() => void inFlight.now--))
    }
    const { mayFollow } = judgingInTurn(page.judge, judgingTime(), () => {})
    let ended: "refused" | "answered" = "answered"
    for (let index = 0; index < page.redirects; index++) {
      if (mayFollow !== undefined && !(yield* mayFollow(redirectTo(`https://a.test/${index + 1}`, `R${index}`)))) {
        if (page.replaced === true) continue
        ended = "refused"
        break
      }
    }
    if (ended === "answered") {
      if (page.loadMs !== undefined) yield* Effect.sleep(Duration.millis(page.loadMs))
      if (page.answer !== undefined) yield* turn.answered(page.answer)
    }
    const now = yield* Monotonic.now
    const until = (yield* politeness.holds(Number.MAX_SAFE_INTEGER)).get(redirecting)
    return {
      ended,
      startedAt,
      endedAt: yield* Clock.currentTimeMillis,
      heldMs: until === undefined ? undefined : until - now
    }
  }))

/**
 * A read of `a.test`'s robots.txt, as `Fetcher.fetchFile` takes its turn, beside the Site's places in flight: in
 * flight for a second, then answered `answer`.
 */
const robotsTxtRead = (politeness: Politeness.Politeness["Service"], answer: Politeness.Answer) =>
  Effect.scoped(Effect.gen(function*() {
    const turn = yield* politeness.turn(redirecting, noDeadline, "Beside")
    yield* turn.start
    yield* Effect.sleep("1 second")
    yield* turn.answered(answer)
  })).pipe(Effect.orDie)

const unavailable: Politeness.Answer = { _tag: "Responded", status: 503, retryAfter: undefined }

const ok: Politeness.Answer = { _tag: "Responded", status: 200, retryAfter: undefined }

const letThrough = () => Effect.succeed(true)

/**
 * What `backingOff` holds of `a.test` after each of a few pages with redirects, judged by `judge` when it is
 * given, and when a request asked while each loads starts, from the page's start.
 */
const limitsAfterPages = (judge: ((redirect: Page.Redirect) => Effect.Effect<boolean>) | undefined) =>
  Effect.gen(function*() {
    const politeness = yield* backingOff
    const pages: ReadonlyArray<{ readonly redirects: number; readonly answer: Politeness.Answer }> = [
      { redirects: 1, answer: unavailable },
      { redirects: 2, answer: unavailable },
      { redirects: 1, answer: { _tag: "NoResponse" } },
      { redirects: 3, answer: ok },
      { redirects: 1, answer: unavailable }
    ]
    const fiber = yield* Effect.forkChild(Effect.forEach(pages, (page) =>
      Effect.gen(function*() {
        const startedAt = yield* Clock.currentTimeMillis
        // Asked once the page's redirects are behind it, while it loads for a second.
        const asked = yield* Effect.forkChild(
          Effect.andThen(Effect.sleep("500 millis"), pageInTurn(politeness, { redirects: 0 })).pipe(
            Effect.andThen(Clock.currentTimeMillis)
          )
        )
        const { heldMs } = yield* pageInTurn(politeness, { ...page, loadMs: 1_000, judge })
        return { heldMs, askedStartedAfter: (yield* Fiber.join(asked)) - startedAt }
      })))
    yield* TestClock.adjust("1 minute")
    return yield* Fiber.join(fiber)
  })

describe("judgingInTurn", () => {
  it.effect("tells the Site's limits nothing of a redirect a judge let through, which leaves its errors in a row counting", () =>
    Effect.gen(function*() {
      const politeness = yield* backingOff
      const fiber = yield* Effect.forkChild(Effect.forEach([1, 2], () =>
        Effect.map(
          pageInTurn(politeness, { redirects: 1, answer: unavailable, judge: letThrough }),
          ({ heldMs }) => heldMs
        )))
      yield* TestClock.adjust("1 minute")
      // The second 503 is the second error in a row, as without a judge.
      assert.deepStrictEqual(yield* Fiber.join(fiber), [100, 200])
    }))

  it.effect("counts a 503 that the Site's robots.txt gives while a redirect is judged among the errors in a row", () =>
    Effect.gen(function*() {
      const politeness = yield* backingOff
      // The page's redirect is judged by the Site's robots.txt, answered 503, and refused.
      const judged = yield* Effect.forkChild(pageInTurn(politeness, {
        redirects: 1,
        judge: () => Effect.as(robotsTxtRead(politeness, unavailable), false)
      }))
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Fiber.join(judged)).ended, "refused")
      const after = yield* Effect.forkChild(pageInTurn(politeness, { redirects: 0, answer: unavailable }))
      yield* TestClock.adjust("1 minute")
      // The second error in a row: the refused redirect, told after the first, did not end the row.
      assert.strictEqual((yield* Fiber.join(after)).heldMs, 200)
    }))

  it.effect("keeps a page's one place while reads of its Site's robots.txt judge two redirects, the first refused", () =>
    Effect.gen(function*() {
      const politeness = yield* backingOff
      const inFlight: InFlight = { now: 0, most: 0 }
      // Each redirect judged by a read of the Site's robots.txt, which takes a second: the first refused, though a
      // newer navigation replaced it, so that the page goes on to its second.
      let judged = 0
      const judge = () => Effect.as(robotsTxtRead(politeness, ok), judged++ > 0)
      const page = yield* Effect.forkChild(
        pageInTurn(politeness, { redirects: 2, replaced: true, loadMs: 1_000, judge, inFlight })
      )
      // Asked while the page's first redirect is judged.
      const asked = yield* Effect.forkChild(
        Effect.andThen(Effect.sleep("500 millis"), pageInTurn(politeness, { redirects: 0, loadMs: 1_000, inFlight }))
      )
      yield* TestClock.adjust("1 minute")
      // The page ended, after its two judgings and its load; the other started at its end; never two in flight.
      const ended = page.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended))
      const { endedAt } = yield* Fiber.join(page)
      const { startedAt } = yield* Fiber.join(asked)
      assert.deepStrictEqual([judged, endedAt, startedAt, inFlight.most], [2, 3_000, 3_000, 1])
    }))

  it.effect("leaves the Site's limits, with a judge that lets every redirect through, as they are without one", () =>
    Effect.gen(function*() {
      const unjudged = yield* limitsAfterPages(undefined)
      assert.deepStrictEqual(yield* limitsAfterPages(letThrough), unjudged)
      // The errors in a row, ended by the 200 alone; and the page's place kept while it loads.
      assert.deepStrictEqual(unjudged.map(({ heldMs }) => heldMs), [100, 200, 400, undefined, 100])
      assert.isTrue(unjudged.every(({ askedStartedAfter }) => askedStartedAfter >= 1_000))
    }))

  it.effect("times each judging, a judging under way counted to the moment asked", () =>
    Effect.gen(function*() {
      const time = judgingTime()
      const during = yield* Effect.forkChild(time.timed(Effect.sleep("3 seconds")))
      yield* TestClock.adjust("1 second")
      const midway = time.spentBy(yield* Monotonic.now)
      yield* TestClock.adjust("2 seconds")
      yield* Fiber.join(during)
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual([midway, time.spentBy(yield* Monotonic.now)], [1_000, 3_000])
    }))
})

describe("withRedirectJudge", () => {
  it.effect("asks the judge of each http or https target, and ends the Fetch with its first refusal", () =>
    Effect.gen(function*() {
      const judged: Array<string> = []
      const judge = (target: HttpUrl) =>
        Effect.suspend(() => {
          judged.push(target)
          return target.includes("/out") ? Effect.fail(new OutOfRules({ target })) : Effect.void
        })
      const error = yield* Effect.flip(
        withRedirectJudge(judge, fetchThrough(["https://a.test/in", "http://a.test/out-1", "https://a.test/out-2"]))
      )
      assert.deepInclude(error, { _tag: "OutOfRules", target: "http://a.test/out-1", meta: refusedMeta })
      assert.deepStrictEqual(judged, ["https://a.test/in", "http://a.test/out-1"])
      assert.strictEqual(yield* withRedirectJudge(judge, fetchThrough(["https://a.test/in"])), "fetched")
    }))

  it.effect("does not follow a target that is no http or https URL, nor ask the judge of it", () =>
    Effect.gen(function*() {
      const targets = [
        "mailto:rivers@example.com",
        "http://[broken",
        "data:text/html,hi",
        "ftp://a.test/",
        "https://reader:secret@a.test/",
        "http://reader@a.test/"
      ]
      const judged: Array<string> = []
      const follows = yield* withRedirectJudge(
        (url: HttpUrl) => Effect.sync(() => void judged.push(url)),
        (mayFollow) =>
          mayFollow === undefined
            ? Effect.succeed([])
            : Effect.forEach(targets, (target, index) => mayFollow(redirectTo(target, `R${index}`)))
      )
      assert.deepStrictEqual([follows, judged], [targets.map(() => false), []])
    }))

  it.effect("ends with the refusal of the redirect that stopped the Fetch, not one refused before it", () =>
    Effect.gen(function*() {
      // The first refused redirect is given up by the browser, as when a newer navigation replaced it: only the
      // second stops the Fetch.
      const error = yield* Effect.flip(withRedirectJudge(
        (target: HttpUrl) => Effect.fail(new OutOfRules({ target })),
        (mayFollow) =>
          Effect.gen(function*() {
            if (mayFollow === undefined) return "fetched"
            yield* mayFollow(redirectTo("https://b.test/first", "R1"))
            yield* mayFollow(redirectTo("https://b.test/second", "R2"))
            return yield* new RedirectStopped({ requestId: "R2" })
          })
      ))
      assert.deepInclude(error, { _tag: "OutOfRules", target: "https://b.test/second" })
      // A run that ended before any attempt began has no meta to give.
      assert.notProperty(error, "meta")
    }))

  it.effect("fails with Internal for a refusal no judge made", () =>
    Effect.gen(function*() {
      const refused = new RedirectStopped({ requestId: "R1" })
      const error = yield* Effect.flip(
        withRedirectJudge<never, never, never, never>(undefined, () => Effect.fail(refused))
      )
      assert.strictEqual(error._tag, "Internal")
    }))

  it.effect("follows every redirect with no judge, and passes the Fetch's own errors on", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* withRedirectJudge(undefined, fetchThrough(["mailto:rivers@example.com"])), "fetched")
      const timeout = new Timeout({ message: "slow", timeoutMs: 1 })
      assert.strictEqual(yield* Effect.flip(withRedirectJudge(undefined, () => Effect.fail(timeout))), timeout)
    }))
})

describe("failedOnItsExit", () => {
  it("is true for a failed TLS handshake or tunnel, which no site has read a request on", () => {
    for (
      const reason of [
        "net::ERR_SSL_PROTOCOL_ERROR",
        "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
        "net::ERR_TUNNEL_CONNECTION_FAILED"
      ]
    ) {
      assert.isTrue(failedOnItsExit(failure(reason)), reason)
    }
  })

  it("is false once a request was sent or redirected, which a server may have read", () => {
    assert.isFalse(failedOnItsExit(failure("net::ERR_SSL_PROTOCOL_ERROR", true)))
    assert.isFalse(failedOnItsExit(failure("net::ERR_TUNNEL_CONNECTION_FAILED", true)))
  })

  it("is false for errors a site gives when it refuses a request it has read, and for any other", () => {
    for (
      const reason of [
        "net::ERR_CONNECTION_CLOSED",
        "net::ERR_CONNECTION_RESET",
        "net::ERR_EMPTY_RESPONSE",
        "net::ERR_NAME_NOT_RESOLVED",
        "net::ERR_ABORTED",
        "Only http and https URLs can be loaded"
      ]
    ) {
      assert.isFalse(failedOnItsExit(failure(reason)), reason)
    }
  })
})

/** A page closed because its frame's set-up failed. */
const notSetUpFrame = new Targets.TargetNotSetUp({
  targetId: "F1",
  targetType: "iframe",
  pageId: "P1",
  message: "Setting up the page's frame failed, so the page is closed rather than run"
})

/** The browser's own closed connection. */
const browserClosed = new CdpConnectionClosed({ reason: "The browser closed the connection" })

/** A connection closed on a defect of the driver's own, which is no failure of the browser's. */
const closedOnDefect = new CdpConnectionClosed({
  reason: "The connection stopped reading the browser's messages",
  defect: true
})

/** One of each of the browser's failures, as an attempt can end with them. */
const browserFailed = [
  new Page.PageCrashed({ url: "https://a.test/" }),
  new CdpTargetGone({ method: "DOM.getDocument" }),
  browserClosed
]

describe("captureNote", () => {
  const captureFailed = "final capture failed; retained the last observed document"

  it("notes a page that could not be read any more for a connection closed on the driver's own defect", () => {
    for (const recorded of [false, true]) {
      assert.strictEqual(
        captureNote(closedOnDefect, recorded),
        "the page could not be read any more; retained the last observed document"
      )
    }
  })

  it("notes the browser's failure for its closed connection only when the diagnosis recorded the browser's failure", () => {
    assert.strictEqual(
      captureNote(browserClosed, true),
      "the browser failed the attempt; retained the last observed document"
    )
    // An earlier failure, not the browser's, was recorded first, so nothing recorded the browser's failure.
    assert.strictEqual(captureNote(browserClosed, false), captureFailed)
  })

  it("keeps the capture's own note for any other failure, the browser's included", () => {
    for (
      const failed of [
        new CdpTargetGone({ method: "Page.getFrameTree" }),
        new Page.PageCrashed({ url: "https://a.test/" }),
        new CdpTimeout({ method: "DOM.getOuterHTML", timeoutMs: 30_000 }),
        new CdpProtocolError({ method: "DOM.getOuterHTML", code: -32000, message: "No node found" })
      ]
    ) {
      for (const recorded of [false, true]) {
        assert.strictEqual(captureNote(failed, recorded), captureFailed, failed._tag)
      }
    }
  })
})

describe("verdictOf", () => {
  it("is the Verdict of the page an attempt judged, a block's included", () => {
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: false })), "ok")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: true })), "ok")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "challenge", pdf: false })), "challenge")
  })

  it("is error for a page that could not be loaded, and timeout for one that did not answer", () => {
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_CONNECTION_RESET"))), "error")
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_SSL_PROTOCOL_ERROR", true))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new NavigationFailed({ message: "", reason: "ERR_UNSAFE_PORT" }))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new NoAnswer({ url: "https://a.test/" }))), "timeout")
  })

  it("is none for a PDF with no text, which every Mode reads alike, so that it counts against none", () => {
    assert.isUndefined(verdictOf(Exit.succeed({ verdict: "empty", pdf: true })))
  })

  it("is none for an attempt that tells nothing of its Site", () => {
    const download = new Page.NavigationError({
      url: "https://a.test/file.csv",
      reason: "net::ERR_ABORTED",
      download: true,
      requestSent: true
    })
    assert.isUndefined(verdictOf(Exit.fail(download)))
    assert.isUndefined(verdictOf(Exit.fail(failure("net::ERR_TUNNEL_CONNECTION_FAILED"))))
    assert.isUndefined(verdictOf(Exit.fail(new Internal({ message: "The browser did not answer in time" }))))
    // The browser's failures, not the site's.
    for (const failed of browserFailed) assert.isUndefined(verdictOf(Exit.fail(failed)), failed._tag)
    assert.isUndefined(verdictOf(Exit.interrupt()))
    // The Fetch's own time running out, or a turn that never came, is no attempt's answer.
    assert.isUndefined(verdictOf(Exit.fail(new Timeout({ message: "", timeoutMs: 1_000 }))))
  })
})

describe("retryVerdictOf", () => {
  it("is none for a PDF with no text, which every Mode reads alike, and a PDF's own Verdict otherwise", () => {
    assert.isUndefined(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: true })))
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "ok", pdf: true })), "ok")
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
  })

  it("is none for an empty document a browser showed that is no HTML page, which no script of the site's fills", () => {
    assert.isUndefined(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: false, notHtml: true })))
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "blocked", pdf: false, notHtml: true })), "blocked")
  })

  it("is error for a page that failed on its Session's exit, which another exit can cure", () => {
    assert.strictEqual(retryVerdictOf(Exit.fail(failure("net::ERR_TUNNEL_CONNECTION_FAILED"))), "error")
    assert.strictEqual(retryVerdictOf(Exit.fail(failure("net::ERR_CONNECTION_RESET", true))), "error")
  })

  it("is the Verdict of a page, a block's included, and timeout for a page that did not answer", () => {
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "captcha", pdf: false })), "captcha")
    assert.strictEqual(retryVerdictOf(Exit.fail(new NoAnswer({ url: "https://a.test/" }))), "timeout")
  })

  it("is none for an outcome no action can change: a file to download, a PDF that cannot be read, or the Engine's own failure", () => {
    const download = new Page.NavigationError({
      url: "https://a.test/file.csv",
      reason: "net::ERR_ABORTED",
      download: true,
      requestSent: true
    })
    assert.isUndefined(retryVerdictOf(Exit.fail(download)))
    assert.isUndefined(retryVerdictOf(Exit.fail(new Content.UnreadablePdf({ reason: "needsPassword", detail: "" }))))
    assert.isUndefined(retryVerdictOf(Exit.fail(new Internal({ message: "The browser did not answer in time" }))))
    assert.isUndefined(retryVerdictOf(Exit.interrupt()))
  })

  it("is none for the browser's failures, which a new Session meets instead, whatever the rules say", () => {
    for (const failed of browserFailed) assert.isUndefined(retryVerdictOf(Exit.fail(failed)), failed._tag)
  })
})

describe("browserFailureOf", () => {
  it("says how the browser failed an attempt: a crashed renderer, a page gone, a lost connection", () => {
    assert.deepStrictEqual(browserFailed.map((failed) => browserFailureOf(Cause.fail(failed))), [
      "its renderer crashed",
      "its page went away",
      "the browser's connection closed"
    ])
  })

  it("is none for a failure of the site's, of the Engine's own, or of a page that took its time", () => {
    // The Engine's own, though the browser's connection or a target's set-up is where it showed: a set-up that
    // failed, and a connection that closed on a defect in reading the browser's messages.
    for (
      const failed of [
        failure("net::ERR_CONNECTION_RESET"),
        new NoAnswer({ url: "https://a.test/" }),
        new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 }),
        new CdpProtocolError({ method: "DOM.getDocument", code: -32000, message: "No node found" }),
        new CdpTimeout({ method: "DOM.getDocument", timeoutMs: 30_000 }),
        new Internal({ message: "The browser did not answer in time" }),
        notSetUpFrame,
        closedOnDefect
      ]
    ) {
      assert.isUndefined(browserFailureOf(Cause.fail(failed)), failed._tag)
    }
    assert.isUndefined(browserFailureOf(Cause.interrupt()))
  })
})

describe("pageRefusalOf", () => {
  it("names why a PDF cannot be read, without the URL's query", () => {
    const url = "https://a.test/report.pdf?token=secret"
    const message = (reason: Content.UnreadablePdf["reason"]) =>
      pageRefusalOf(new Content.UnreadablePdf({ reason, detail: "Invalid PDF structure." }), url).message
    assert.deepStrictEqual([message("needsPassword"), message("damaged"), message("tooLarge")], [
      "https://a.test/report.pdf is a PDF that needs a password to open; Xrio reads PDFs anyone can open",
      "https://a.test/report.pdf is a PDF too damaged to read: Invalid PDF structure.",
      "https://a.test/report.pdf is a PDF too large to read"
    ])
  })

  it.effect("leaves the reader's account out, and names the origin alone, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      // A reader's account of a PDF the site wrote, which can hold what the site was given.
      const error = new Content.UnreadablePdf({ reason: "damaged", detail: "Unknown font night-trains." })
      const refusal = yield* Effect.sync(() => pageRefusalOf(error, "https://a.test/night-trains.pdf")).pipe(
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://a.test"))
      )
      assert.deepStrictEqual(refusal, {
        message: "https://a.test is a PDF too damaged to read",
        reason: "it is a PDF too damaged to read"
      })
    }))

  it("gives each page a Fetch refuses the message it names it by, and a reason that names no page and no Format", () => {
    const url = "https://a.test/rivers?token=secret"
    const page = "https://a.test/rivers"
    const most = (33_554_432).toLocaleString("en-US")
    const textTooLong = `is text whose document, as a browser shows it, is longer than the HTML Xrio parses (${most}`
      + " characters, in which & takes five and < and > four)"
    const refusals = [
      new Content.PageTooDeep({ maxDepth: 4096 }),
      new Content.PageTooManyElements({ characters: 1022, maxElements: 517 }),
      new Content.FormatsTooLong({ passed: "page", maxLength: 33_554_432 }),
      new Content.FormatsTooLong({ passed: "rawHtml", maxLength: 33_554_432 }),
      new Content.FormatsTooLong({ passed: "markdown", maxLength: 33_554_432 }),
      new Content.PageTooLarge(),
      new Content.UnreadablePdf({ reason: "tooLarge", detail: "" }),
      new Page.HtmlTooLarge({ maxBytes: 201_327_616 }),
      new Page.BodyTooLarge({ url, maxBodyBytes: 10 * mebibyte }),
      new NotAPage({ url, mediaType: "image/png" }),
      new FileToDownload({ url, mediaType: "text/csv" }),
      new FileToDownload({ url }),
      new TextTooLong({ url })
    ]
    assert.deepStrictEqual(refusals.map((refusal) => pageRefusalOf(refusal, url)), [
      {
        message: `${page} holds more than 4,096 elements open inside one another, more than Xrio parses, so no Format`
          + " of it can be made",
        reason: "it holds more than 4,096 elements open inside one another, more than Xrio parses"
      },
      {
        message: `${page} makes more than 517 elements from its 1,022 characters, one for each two characters and 6,`
          + " more than Xrio parses, so no Format of it can be made",
        reason:
          "it makes more than 517 elements from its 1,022 characters, one for each two characters and 6, more than Xrio parses"
      },
      {
        message: `The page's HTML is longer than one result holds (${most} characters), so no Format of it can be made`,
        reason: `its HTML is longer than one result holds (${most} characters)`
      },
      {
        message:
          `The page's Formats are longer than one result holds (${most} characters of JSON): rawHtml passed it; ask for fewer Formats`,
        reason: `its HTML is longer than one result holds (${most} characters of JSON)`
      },
      {
        message:
          `The page's Formats are longer than one result holds (${most} characters of JSON): markdown passed it; ask for fewer Formats`,
        reason: `it is longer than one result holds (${most} characters of JSON)`
      },
      {
        message: "The page takes more memory to read than a Content worker has, so no Format of it can be made",
        reason: "it takes more memory to read than a Content worker has"
      },
      { message: `${page} is a PDF too large to read`, reason: "it is a PDF too large to read" },
      {
        message: `The HTML of ${page}, as the browser built it, is longer than Xrio parses (${most} characters), so no`
          + " Format of it can be made",
        reason: `its HTML, as the browser built it, is longer than Xrio parses (${most} characters)`
      },
      {
        message: `${page} sent a body larger than 10 MiB, the most the Engine reads of one response`,
        reason: "it sent a body larger than 10 MiB, the most the Engine reads of one response"
      },
      {
        message: `${page} is image/png, not a page; Xrio fetches pages`,
        reason: "it is image/png, not a page"
      },
      {
        message: `${page} is a file to download, text/csv; Xrio fetches pages`,
        reason: "it is a file to download, text/csv"
      },
      { message: `${page} is a file to download; Xrio fetches pages`, reason: "it is a file to download" },
      {
        message: `${page} ${textTooLong}, so no Format of it can be made`,
        reason: `it ${textTooLong}`
      }
    ])
  })

  it.effect("names what a site chose in no reason of a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      const url = "https://a.test/night-trains"
      const reasons = yield* Effect.sync(() =>
        [
          new NotAPage({ url, mediaType: "image/night-trains" }),
          new FileToDownload({ url, mediaType: "application/night-trains" })
        ].map((refusal) => pageRefusalOf(refusal, url).reason)
      ).pipe(Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://a.test")))
      assert.deepStrictEqual(reasons, ["it is of another type, not a page", "it is a file to download"])
    }))
})

describe("screenshotRefused", () => {
  it("refuses the request for a page that keeps going on during its captures, naming a whole page's resize event", () => {
    const url = "https://a.test/feed?token=secret"
    const page = screenshotRefused(url, "page")
    const viewport = screenshotRefused(url, "viewport")
    assert.deepStrictEqual([page._tag, viewport._tag], ["InvalidRequest", "InvalidRequest"])
    assert.deepStrictEqual([page.message, viewport.message], [
      "https://a.test/feed went on to another document during each capture of its Screenshot: drawing the whole page fires a resize event at it, which a viewport Screenshot does not",
      "https://a.test/feed went on to another document during each capture of its Screenshot"
    ])
  })
})

/** A Fetch of one page that asks for `os`. */
const asking = (os: "windows" | "macos" | "linux") =>
  Schema.decodeUnknownEffect(FetchRequest)({ url: "https://example.com/", persona: { os } })

describe("checkPageOptions", () => {
  it.effect.skipIf(process.platform !== "linux")(
    "refuses macOS on Linux, with why, and no other system",
    () =>
      Effect.gen(function*() {
        const refused = yield* Effect.flip(checkPageOptions(yield* asking("macos")))
        assert.deepStrictEqual([refused._tag, refused.message], [
          "InvalidRequest",
          `Cannot present macos: ${macosOnLinux}`
        ])
        // Whether a Session here presents Windows depends on the browser, which the Engine knows once it has started.
        yield* checkPageOptions(yield* asking("windows"))
        yield* checkPageOptions(yield* asking("linux"))
      })
  )
})

describe("screenshotTooLong", () => {
  it("refuses a page whose Screenshot is longer than one may be, naming the bound and not the query", () => {
    const error = screenshotTooLong("https://a.test/feed?token=secret")
    assert.deepStrictEqual([error._tag, error.message], [
      "InvalidRequest",
      "The Screenshot of https://a.test/feed is longer than 67,108,864 characters of base64, the most one Screenshot may take"
    ])
  })
})

// A Screenshot of `length` characters.
const screenshotOf = (length: number) => ({
  mediaType: "image/png" as const,
  data: "A".repeat(length),
  width: 1,
  height: 1
})

// How a page whose Fetch succeeded ended, with a Screenshot of `length` characters, or none.
const succeededWith = (path: string, length?: number): PageOutcome => ({
  url: Schema.decodeSync(HttpUrl)(`https://a.test/${path}?token=secret`),
  requestId: `request of ${path}`,
  outcome: Result.succeed({
    data: { url: `https://a.test/${path}`, ...(length === undefined ? {} : { screenshot: screenshotOf(length) }) },
    meta: {
      requestId: `request of ${path}`,
      status: 200,
      verdict: "ok",
      mode: "headless",
      session: { id: "session-1", os: "windows" },
      cached: false,
      attempts: 1,
      timingsMs: { total: 100 },
      cost: { bytes: 100, browserMs: 100 }
    }
  })
})

// How a page the site refused ended, its page asked for, with a Screenshot of `length` characters.
const refusedPageWith = (path: string, length: number): PageOutcome => ({
  url: Schema.decodeSync(HttpUrl)(`https://a.test/${path}`),
  requestId: `request of ${path}`,
  outcome: Result.fail(
    new Blocked({
      message: "The site refused the page",
      verdict: "blocked",
      status: 403,
      attempts: 1,
      page: { url: `https://a.test/${path}`, markdown: "Access denied", screenshot: screenshotOf(length) }
    })
  )
})

// A capture that ends at once, its image too long, and the page's document as `loaderId` gives it.
const tooLong = Effect.fail({ _tag: "ScreenshotTooLong" } as const)
const shown = (loaderId: string) => Effect.succeed({ loaderId })

describe("captureWhileShown", () => {
  it.effect("gives up an image too long of a document another has replaced, and refuses one of the same", () =>
    Effect.gen(function*() {
      // The reply came after the page went on, before any look at its document noticed.
      assert.isUndefined(yield* captureWhileShown(tooLong, shown("L2"), "L1"))
      assert.deepStrictEqual(yield* Effect.flip(captureWhileShown(tooLong, shown("L1"), "L1")), {
        _tag: "ScreenshotTooLong"
      })
    }))

  it.effect("gives up a capture still running once another document replaces it, and keeps one that ends", () =>
    Effect.gen(function*() {
      let loader = "L1"
      const seen: Array<string> = []
      const current = Effect.sync(() => {
        seen.push(loader)
        return { loaderId: loader }
      })
      const running = yield* Effect.forkChild(captureWhileShown(Effect.never, current, "L1"))
      // The first look sees the document drawn; only then does another replace it.
      while (seen.length === 0) yield* Effect.yieldNow
      loader = "L2"
      yield* TestClock.adjust("100 millis")
      assert.isUndefined(yield* Fiber.join(running))
      assert.deepStrictEqual(seen, ["L1", "L2"])
      assert.strictEqual(yield* captureWhileShown(Effect.succeed("image"), shown("L1"), "L1"), "image")
    }))

  it.effect("gives up an image that comes once the page has left the document judged, though it came back to it", () =>
    Effect.gen(function*() {
      // `L1` judged at revision 0; the image comes at 100 ms, after `L2` committed and `L1` came back, which no look
      // between them saw: the page is at revision 2, on `L1` again.
      let revision = 0
      // Each look at the page's document, by the revision it was made at.
      const looks: Array<number> = []
      const snapshot = Object.assign(
        () =>
          Effect.sync(() => {
            looks.push(revision)
            return { loaderId: "L1" }
          }),
        { revision: () => revision }
      )
      const image = Effect.as(Effect.sleep("100 millis"), "image of L2")
      const taken = yield* Effect.forkChild(captureOfJudged(image, { loaderId: "L1", revision: 0 }, snapshot, () => {}))
      // The capture has begun and made its first look at revision 0; only then does the page move on and come back.
      while (looks.length === 0) yield* Effect.yieldNow
      revision = 2
      yield* TestClock.adjust("100 millis")
      assert.strictEqual(looks[0], 0)
      assert.isUndefined(yield* Fiber.join(taken))
      // With no commit, the image is the document judged.
      revision = 0
      const kept = yield* Effect.forkChild(captureOfJudged(image, { loaderId: "L1", revision: 0 }, snapshot, () => {}))
      yield* TestClock.adjust("100 millis")
      assert.strictEqual(yield* Fiber.join(kept), "image of L2")
    }))

  it.effect("refuses an image too long when a look in flight fails while the look after it is pending", () =>
    Effect.gen(function*() {
      // The first look, at once, sees the document drawn. The second, from 100 ms, fails at 300 ms. The image
      // comes too long at 150 ms, and the look after it sees the same document at 450 ms.
      let looks = 0
      const current = Effect.suspend(() => {
        looks += 1
        if (looks === 1) return Effect.succeed({ loaderId: "L1" })
        if (looks === 2) return Effect.andThen(Effect.sleep("200 millis"), Effect.fail({ _tag: "CdpTimeout" } as const))
        return Effect.as(Effect.sleep("300 millis"), { loaderId: "L1" })
      })
      const capture = Effect.andThen(Effect.sleep("150 millis"), tooLong)
      const running = yield* Effect.forkChild(Effect.flip(captureWhileShown(capture, current, "L1")))
      for (let step = 0; step < 9; step++) yield* TestClock.adjust("50 millis")
      assert.deepStrictEqual(yield* Fiber.join(running), { _tag: "ScreenshotTooLong" })
    }))

  it.effect("refuses an image too long when the look at the page's document fails after it", () =>
    Effect.gen(function*() {
      // The first look sees the document drawn; the one after the image too long times out.
      let looks = 0
      const current = Effect.suspend(() =>
        looks++ === 0 ? Effect.succeed({ loaderId: "L1" }) : Effect.fail({ _tag: "CdpTimeout" } as const)
      )
      const capture = Effect.andThen(Effect.sleep("50 millis"), tooLong)
      const running = yield* Effect.forkChild(Effect.flip(captureWhileShown(capture, current, "L1")))
      yield* TestClock.adjust("50 millis")
      assert.deepStrictEqual(yield* Fiber.join(running), { _tag: "ScreenshotTooLong" })
    }))
})

/** When, from the start, a capture of `L1` meets each thing that can end it, in `inFetch`. */
interface CaptureScene {
  /** When its image comes too long. */
  readonly replyMs: number
  /** How long each look at the page's document after the first takes; the first is at once. */
  readonly lookMs?: number
  /** How long the first look takes, at once unless given. */
  readonly firstLookMs?: number
  /** From when a look that ends sees `L2`, which replaced `L1`. */
  readonly seenMs?: number
  /** When the page's events tell a document committed, each adding one to its revision, with no look. */
  readonly commitsMs?: ReadonlyArray<number>
  /** Whether a document commits as the attempt is stopped, while its cleanup runs. */
  readonly commitsInCleanup?: boolean
  /** When the page's renderer crashes, which fails a look that ends after it too. */
  readonly crashMs?: number
  /** Whether the page is a block, whose image's refusal is never kept. */
  readonly block?: boolean
  /** Whether `L2` commits after the read that judged `L1` and before the capture begins. */
  readonly commitsBeforeCapture?: boolean
  /** Counts each time the capture tells of an image too long. */
  readonly told?: { count: number }
}

/**
 * How a Fetch of 1,000 ms ends whose capture of `L1` meets `scene`, raced as
 * `withScreenshot` races it with the page's failure, its refusal kept with
 * `screenshotRefusal` as `withScreenshot` keeps it, and the Fetch going on
 * after the capture is given up: its error's tag, and message for
 * `InvalidRequest`.
 */
const inFetch = (scene: CaptureScene) =>
  Effect.gen(function*() {
    const started = yield* Clock.currentTimeMillis
    const since = Effect.map(Clock.currentTimeMillis, (now) => now - started)
    const crashed = new Page.PageCrashed({ url: "https://a.test/" })
    let looks = 0
    const current = Effect.gen(function*() {
      const lookMs = looks++ === 0 ? scene.firstLookMs : scene.lookMs ?? 100
      if (lookMs !== undefined) yield* Effect.sleep(Duration.millis(lookMs))
      const now = yield* since
      if (scene.crashMs !== undefined && now >= scene.crashMs) return yield* Effect.fail(crashed)
      return { loaderId: scene.seenMs !== undefined && now >= scene.seenMs ? "L2" : "L1" }
    })
    // The revision of the read that judged `L1`, which the capture is tied to, as `withScreenshot` ties it.
    let revision = 0
    // The Fetch's time limit, as the load is given it, which `withScreenshot` hands the refusal.
    let limitOfLoad: { readonly isOver: () => boolean } | undefined
    const kept = screenshotRefusal(() => revision, () => limitOfLoad?.isOver() ?? false)
    const at = revision
    if (scene.commitsBeforeCapture === true) revision += 1
    // The capture as `withScreenshot` makes it, of the read that judged `L1` at revision `at`.
    const snapshot = Object.assign(() => current, { revision: () => revision })
    const capture = captureOfJudged(
      Effect.andThen(Effect.sleep(Duration.millis(scene.replyMs)), tooLong),
      { loaderId: "L1", revision: at },
      snapshot,
      (_tooLong, judgedAt) => {
        if (scene.told !== undefined) scene.told.count += 1
        if (scene.block !== true) kept.keep(new InvalidRequest({ message: "The Screenshot is too long" }), judgedAt)
      }
    )
    const pageFailed = scene.crashMs === undefined
      ? Effect.never
      : Effect.andThen(Effect.sleep(Duration.millis(scene.crashMs)), Effect.fail(crashed))
    const running = yield* Effect.forkChild(Effect.flip(
      withinTimeLimit(1_000, yield* Effect.scope, (_settle, limit, refuseAtLimit) =>
        Effect.andThen(
          Effect.sync(() => {
            limitOfLoad = limit
          }),
          Effect.andThen(
            refuseAtLimit(kept.now),
            Effect.raceFirst(Effect.andThen(capture, Effect.never), failedOrRefused(pageFailed, kept.now))
          ).pipe(Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (scene.commitsInCleanup === true) revision += 1
            })
          ))
        ))
    ))
    for (let step = 0; step < 60; step++) {
      const now = yield* since
      for (const commitMs of scene.commitsMs ?? []) if (commitMs === now) revision += 1
      yield* TestClock.adjust("25 millis")
    }
    const error = yield* Fiber.join(running)
    return error._tag === "InvalidRequest" ? `InvalidRequest: ${error.message}` : error._tag
  })

describe("captureWhileShown in a Fetch, its refusal kept for the time's end and the page's failure", () => {
  const refused = "InvalidRequest: The Screenshot is too long"

  it.effect("ends with the size refusal when the time ends while an image too long is checked, and Timeout before", () =>
    Effect.gen(function*() {
      // Come at 950 ms, its look due at 1,050: the refusal.
      assert.strictEqual(yield* inFetch({ replyMs: 950 }), refused)
      // Come past the time: the time's end.
      assert.strictEqual(yield* inFetch({ replyMs: 1_050 }), "Timeout")
    }))

  it.effect("ends with the size refusal when the page fails while an image too long is checked, but for a block's", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* inFetch({ replyMs: 50, crashMs: 80 }), refused)
      assert.strictEqual(yield* inFetch({ replyMs: 50, crashMs: 80, block: true }), "PageCrashed")
    }))

  it.effect("drops the refusal once a look finds the document replaced, before the time's end or a crash", () =>
    Effect.gen(function*() {
      // The look after the image, from 950 ms, sees `L2` at 990, committed at 975: the time's end.
      assert.strictEqual(yield* inFetch({ replyMs: 950, lookMs: 40, seenMs: 975, commitsMs: [975] }), "Timeout")
      // The look after the image, from 50 ms, sees `L2` at 70, committed at 50, and the renderer crashes at 80.
      assert.strictEqual(
        yield* inFetch({ replyMs: 50, lookMs: 20, seenMs: 50, commitsMs: [50], crashMs: 80 }),
        "PageCrashed"
      )
    }))

  it.effect("gives up an image too long when the page's events told another document committed, though a look fails", () =>
    Effect.gen(function*() {
      // A commit told at 25 ms, which no look read; the image comes at 50, and the renderer crashes at 60.
      assert.strictEqual(yield* inFetch({ replyMs: 50, commitsMs: [25], crashMs: 60 }), "PageCrashed")
    }))

  it.effect("drops the refusal once the page's events tell a commit, while the look after the image is pending", () =>
    Effect.gen(function*() {
      // The image comes at 50 ms, its look due at 250; a commit is told at 75, and the renderer crashes at 100.
      assert.strictEqual(yield* inFetch({ replyMs: 50, lookMs: 200, commitsMs: [75], crashMs: 100 }), "PageCrashed")
      // The image comes at 950 ms, its look due at 1,150; a commit is told at 975, and the time ends at 1,000.
      assert.strictEqual(yield* inFetch({ replyMs: 950, lookMs: 200, commitsMs: [975] }), "Timeout")
    }))

  it.effect("keeps the refusal dropped when the page goes back to the document drawn, as from its cache", () =>
    Effect.gen(function*() {
      // `L2` commits at 75 ms and `L1` comes back at 100, both told while the look after the image at 50 is
      // pending, and the renderer crashes at 125.
      assert.strictEqual(
        yield* inFetch({ replyMs: 50, lookMs: 200, commitsMs: [75, 100], crashMs: 125 }),
        "PageCrashed"
      )
      // The same at the time's end: the image at 900 ms, `L2` at 950 and `L1` back at 975, before the time ends.
      assert.strictEqual(yield* inFetch({ replyMs: 900, lookMs: 200, commitsMs: [950, 975] }), "Timeout")
    }))

  it.effect("ends with the refusal as it was when the time ran out, though a commit comes in the cleanup after", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* inFetch({ replyMs: 950, lookMs: 200, commitsInCleanup: true }), refused)
    }))

  it.effect("tells no refusal of an image too long that comes once the page has moved on", () =>
    Effect.gen(function*() {
      // `L2` commits at 125 ms, which the polling's look finds at 150 as the image comes too long; the renderer
      // crashes at 175.
      const told = { count: 0 }
      assert.strictEqual(
        yield* inFetch({ replyMs: 150, lookMs: 50, seenMs: 125, commitsMs: [125], crashMs: 175, told }),
        "PageCrashed"
      )
      assert.strictEqual(told.count, 0)
    }))

  it.effect("drops the refusal when the page left the document judged before its capture began", () =>
    Effect.gen(function*() {
      // `L1` judged, and `L2` committed before the capture, whose looks each take 200 ms; its image comes too long
      // at 50 ms, and the renderer crashes at 80, the looks still pending.
      const told = { count: 0 }
      assert.strictEqual(
        yield* inFetch({
          replyMs: 50,
          firstLookMs: 200,
          lookMs: 200,
          seenMs: 0,
          commitsBeforeCapture: true,
          crashMs: 80,
          told
        }),
        "PageCrashed"
      )
      assert.strictEqual(told.count, 0)
      // The same at the time's end, the image at 950 ms.
      assert.strictEqual(
        yield* inFetch({ replyMs: 950, firstLookMs: 200, lookMs: 200, seenMs: 0, commitsBeforeCapture: true }),
        "Timeout"
      )
    }))
})

// `L1`, read at revision 0, back at revision 2, loaded and quiet, as from the back-forward cache.
const cameBack = () => Effect.succeed({ loaderId: "L1", revision: 2, loaded: true, networkQuiet: true })

describe("awaitOwnNavigation", () => {
  it.effect("takes a document the page came back to, as from its cache, as the page's own, given the revision it left", () =>
    Effect.gen(function*() {
      const back = cameBack
      const started = yield* Monotonic.now
      const deadline = Monotonic.after(started, 1_000)
      const reached = yield* awaitOwnNavigation(back, "L1", "networkQuiet", deadline, false, 0)
      assert.deepStrictEqual([reached.revision, (yield* Monotonic.now) - started], [2, 0])
      // Without the revision it left, the same document is waited past until the deadline.
      const waiting = yield* Effect.forkChild(awaitOwnNavigation(back, "L1", "networkQuiet", deadline, false))
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(waiting)
      assert.strictEqual((yield* Monotonic.now) - started, 1_000)
    }))
})

// Reads of a page whose revision stays at 0, so that a case tells a document committed by its loader ID alone.
const noCommits = <A extends () => unknown>(read: A) => Object.assign(read, { revision: () => 0 })

describe("awaitNetworkIdle", () => {
  it.effect("waits past a document read as idle while a navigation it started waits for its answer, until that navigation commits", () =>
    Effect.gen(function*() {
      // `L1` reads as idle, its own requests ended, while the navigation it started still waits for its answer.
      let current = { loaderId: "L1", revision: 0, networkIdle: true, navigating: true }
      const snapshot = noCommits(() => Effect.sync(() => current))
      const deadline = Monotonic.after(yield* Monotonic.now, 5_000)
      const waiting = yield* Effect.forkChild(
        awaitNetworkIdle(snapshot, current, { idleBy: deadline, dataBy: deadline }, () => true)
      )
      yield* TestClock.adjust("1 second")
      assert.isUndefined(waiting.pollUnsafe())
      // The navigation commits `L2`, which the wait gives, not the document it left.
      current = { loaderId: "L2", revision: 0, networkIdle: false, navigating: false }
      yield* TestClock.adjust("100 millis")
      const ended = yield* Fiber.join(waiting)
      assert.deepStrictEqual([ended.document.loaderId, ended.endedBy], ["L2", "navigation"])
    }))

  it.effect("waits past its first bound while the page brings its data, until it no longer does or its last bound", () =>
    Effect.gen(function*() {
      // Not idle, as a beacon keeps it, with a request for the page's data under way.
      const current = { loaderId: "L1", revision: 0, networkIdle: false, navigating: false }
      const snapshot = noCommits(() => Effect.sync(() => current))
      let awaiting = true
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 2_500), dataBy: Monotonic.after(started, 5_000) }
      const waiting = yield* Effect.forkChild(awaitNetworkIdle(snapshot, current, bounds, () => awaiting))
      yield* TestClock.adjust("3 seconds")
      assert.isUndefined(waiting.pollUnsafe())
      // That request has ended half a second since, and the beacon still holds the page: the first bound, past, ends it.
      awaiting = false
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(waiting)
      assert.strictEqual((yield* Monotonic.now) - started, 3_100)
      // One that never ends is waited on until the last bound.
      awaiting = true
      const again = yield* Monotonic.now
      const late = yield* Effect.forkChild(
        awaitNetworkIdle(snapshot, current, {
          idleBy: Monotonic.after(again, 1_000),
          dataBy: Monotonic.after(again, 2_000)
        }, () => awaiting)
      )
      yield* TestClock.adjust("2 seconds")
      yield* Fiber.join(late)
      assert.strictEqual((yield* Monotonic.now) - again, 2_000)
    }))

  it.effect("weighs its first bound by the page as it is then, though the browser holds the read", () =>
    Effect.gen(function*() {
      // Not idle, as a beacon keeps it; the browser then holds every read, as a busy page can.
      const pinged = { loaderId: "L1", revision: 0, networkIdle: false, navigating: false }
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 5_000) }
      // With no request for data under way at the first bound, the wait ends there, after one last read's poll.
      const waiting = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.never), pinged, bounds, () => false)
      )
      yield* TestClock.adjust("1100 millis")
      assert.deepStrictEqual(yield* Fiber.join(waiting), { document: pinged, endedBy: "idleBy" })
      assert.strictEqual((yield* Monotonic.now) - started, 1_100)
      // With one sent while the read was held, or a navigation under way, it goes on to the last bound.
      const again = yield* Monotonic.now
      const held = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.never), pinged, {
          idleBy: Monotonic.after(again, 1_000),
          dataBy: Monotonic.after(again, 5_000)
        }, () => true)
      )
      yield* TestClock.adjust("4 seconds")
      assert.isUndefined(held.pollUnsafe())
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(held)
      assert.strictEqual((yield* Monotonic.now) - again, 5_000)
      // With the reads answered, a request sent after the last read before the first bound keeps the wait past it.
      let awaiting = false
      const third = yield* Monotonic.now
      const answered = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.succeed(pinged)), pinged, {
          idleBy: Monotonic.after(third, 1_050),
          dataBy: Monotonic.after(third, 3_000)
        }, () => awaiting)
      )
      yield* TestClock.adjust("1025 millis")
      awaiting = true
      yield* TestClock.adjust("1 second")
      assert.isUndefined(answered.pollUnsafe())
      awaiting = false
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(answered)
      assert.isBelow((yield* Monotonic.now) - third, 3_000)
    }))

  it.effect("takes a document read as idle before `idleFrom` for no end, so that a request sent meanwhile keeps the wait", () =>
    Effect.gen(function*() {
      // Just drawn, and idle, its last request long ended.
      let current = { loaderId: "L1", revision: 0, networkIdle: true, navigating: false }
      const snapshot = noCommits(() => Effect.sync(() => current))
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 5_000), dataBy: Monotonic.after(started, 5_000) }
      const idleFrom = Monotonic.after(started, 500)
      // Asking for nothing more, it ends as idle at `idleFrom`, not before.
      const quiet = yield* Effect.forkChild(awaitNetworkIdle(snapshot, current, bounds, () => false, idleFrom))
      yield* TestClock.adjust("400 millis")
      assert.isUndefined(quiet.pollUnsafe())
      yield* TestClock.adjust("100 millis")
      assert.deepStrictEqual((yield* Fiber.join(quiet)).endedBy, "idle")
      assert.strictEqual((yield* Monotonic.now) - started, 500)
      // It asks for its data 300 ms in, answered a second later and idle half a second after: the wait goes on until then.
      const again = yield* Monotonic.now
      const sending = yield* Effect.forkChild(
        awaitNetworkIdle(
          snapshot,
          current,
          {
            idleBy: Monotonic.after(again, 5_000),
            dataBy: Monotonic.after(again, 5_000)
          },
          () => !current.networkIdle,
          Monotonic.after(again, 500)
        )
      )
      yield* TestClock.adjust("300 millis")
      current = { ...current, networkIdle: false }
      yield* TestClock.adjust("1500 millis")
      assert.isUndefined(sending.pollUnsafe())
      current = { ...current, networkIdle: true }
      yield* TestClock.adjust("100 millis")
      assert.deepStrictEqual((yield* Fiber.join(sending)).endedBy, "idle")
      assert.strictEqual((yield* Monotonic.now) - again, 1_900)
    }))
})

describe("awaitNetworkIdle past its first bound", () => {
  // Not idle, as a beacon keeps it.
  const pinged = { loaderId: "L1", revision: 0, networkIdle: false, navigating: false }

  it.effect("goes on when a request for data is sent while its last read is under way", () =>
    Effect.gen(function*() {
      let awaiting = false
      let sent = false
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 5_000) }
      // Past the first bound, the page sends a POST for its data as it is read, which takes 50 ms.
      const snapshot = noCommits(() =>
        Effect.gen(function*() {
          if (!sent && (yield* Monotonic.now) >= bounds.idleBy) {
            sent = true
            awaiting = true
          }
          yield* Effect.sleep("50 millis")
          return pinged
        })
      )
      const waiting = yield* Effect.forkChild(awaitNetworkIdle(snapshot, pinged, bounds, () => awaiting))
      yield* TestClock.adjust("2 seconds")
      assert.isUndefined(waiting.pollUnsafe())
      // Its answer has come half a second since.
      awaiting = false
      yield* TestClock.adjust("300 millis")
      assert.deepStrictEqual(yield* Fiber.join(waiting), { document: pinged, endedBy: "idleBy" })
      assert.isAtMost((yield* Monotonic.now) - started, 2_300)
    }))

  it.effect("ends within a poll of the page no longer bringing its data, though the browser holds every read", () =>
    Effect.gen(function*() {
      let awaiting = true
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 5_000) }
      const waiting = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.never), pinged, bounds, () => awaiting)
      )
      // The data stops a millisecond into a held poll, which ends the wait as it ends.
      yield* TestClock.adjust("3001 millis")
      assert.isUndefined(waiting.pollUnsafe())
      awaiting = false
      yield* TestClock.adjust("99 millis")
      assert.deepStrictEqual(yield* Fiber.join(waiting), { document: pinged, endedBy: "idleBy" })
      assert.strictEqual((yield* Monotonic.now) - started, 3_100)
    }))

  it.effect("names the bound it reached, the last when a held poll runs to it", () =>
    Effect.gen(function*() {
      for (const [stopsAt, endsAt, bound] of [[1_899, 1_900, "idleBy"], [1_950, 2_000, "dataBy"]] as const) {
        let awaiting = true
        const started = yield* Monotonic.now
        const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 2_000) }
        const waiting = yield* Effect.forkChild(
          awaitNetworkIdle(noCommits(() => Effect.never), pinged, bounds, () => awaiting)
        )
        yield* TestClock.adjust(Duration.millis(stopsAt))
        awaiting = false
        yield* TestClock.adjust(Duration.millis(endsAt - stopsAt))
        const { endedBy } = yield* Fiber.join(waiting)
        assert.deepStrictEqual([(yield* Monotonic.now) - started, endedBy], [endsAt, bound], String(stopsAt))
      }
    }))

  it.effect("reads the page again when the browser held its read while a document committed, so that it ends on that document", () =>
    Effect.gen(function*() {
      // `L1` reads as idle while a navigation it started waits for its answer, which comes late.
      const leaving = { loaderId: "L1", revision: 0, networkIdle: true, navigating: true }
      let navigating = true
      let commits = 0
      // The browser holds every read while the navigation is under way, and answers them a little after it commits.
      const answer = yield* Deferred.make<typeof leaving>()
      const snapshot = Object.assign(() => Deferred.await(answer), { revision: () => commits })
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 5_000) }
      const waiting = yield* Effect.forkChild(awaitNetworkIdle(snapshot, leaving, bounds, () => navigating))
      yield* TestClock.adjust("1250 millis")
      assert.isUndefined(waiting.pollUnsafe())
      // `L2` commits past the first bound, with none of its data asked for yet, while a read held since 1,200 ms
      // runs to its poll's end at 1,300 ms; the browser answers 70 ms after the commit.
      navigating = false
      commits++
      yield* TestClock.adjust("70 millis")
      yield* Deferred.succeed(answer, { loaderId: "L2", revision: 1, networkIdle: false, navigating: false })
      yield* TestClock.adjust("100 millis")
      const ended = yield* Fiber.join(waiting)
      assert.deepStrictEqual([ended.document.loaderId, ended.endedBy], ["L2", "navigation"])
    }))

  it.effect("says which bound ended it, whatever the page does after", () =>
    Effect.gen(function*() {
      let awaiting = false
      const started = yield* Monotonic.now
      const bounds = { idleBy: Monotonic.after(started, 1_000), dataBy: Monotonic.after(started, 2_000) }
      const atFirst = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.succeed(pinged)), pinged, bounds, () => awaiting)
      )
      yield* TestClock.adjust("1100 millis")
      const first = yield* Fiber.join(atFirst)
      // A request the page sends once the wait has ended, as the read after it runs, changes nothing it said.
      awaiting = true
      assert.strictEqual(first.endedBy, "idleBy")
      const again = yield* Monotonic.now
      const atLast = yield* Effect.forkChild(
        awaitNetworkIdle(noCommits(() => Effect.succeed(pinged)), pinged, {
          idleBy: Monotonic.after(again, 1_000),
          dataBy: Monotonic.after(again, 2_000)
        }, () => awaiting)
      )
      yield* TestClock.adjust("2 seconds")
      assert.strictEqual((yield* Fiber.join(atLast)).endedBy, "dataBy")
    }))
})

describe("afterIdleWait", () => {
  const bounds = { idleBy: Monotonic.at(2_500), dataBy: Monotonic.at(5_000) }

  it("names the bound the wait reached the cap when it is the cap, and a deadline otherwise", () => {
    assert.strictEqual(afterIdleWait("dataBy", 5_000, bounds, 5_000).endedBy, "cap")
    assert.strictEqual(afterIdleWait("idleBy", 2_600, bounds, 5_000).endedBy, "deadline")
    assert.strictEqual(afterIdleWait("idleBy", 2_600, { ...bounds, idleBy: Monotonic.at(5_000) }, 5_000).endedBy, "cap")
    assert.strictEqual(
      afterIdleWait("dataBy", 4_000, { ...bounds, dataBy: Monotonic.at(4_000) }, 5_000).endedBy,
      "deadline"
    )
    assert.strictEqual(afterIdleWait("idle", 3_000, bounds, 5_000).endedBy, "idle")
    assert.strictEqual(afterIdleWait("navigation", 3_000, bounds, 5_000).endedBy, "navigation")
  })

  it("settles a page the wait's page went on to by the bound that governed the wait at the least", () => {
    // Ended at its first bound, though a moment past it: that bound, not the last.
    assert.strictEqual(afterIdleWait("idleBy", 2_550, bounds, 5_000).settleBy, bounds.idleBy)
    // Kept past its first bound by the page's data, and gone on to another document meanwhile: the last.
    assert.strictEqual(afterIdleWait("navigation", 3_200, bounds, 5_000).settleBy, bounds.dataBy)
    assert.strictEqual(afterIdleWait("idle", 3_200, bounds, 5_000).settleBy, bounds.dataBy)
    // Ended before its first bound: that bound.
    assert.strictEqual(afterIdleWait("navigation", 1_200, bounds, 5_000).settleBy, bounds.idleBy)
  })
})

describe("idleBoundsFrom", () => {
  it("ends a wait at the cap or a share of the page's time left, whichever comes first", () => {
    // 40 s left: a quarter and a half of it are past the 5 s cap.
    assert.deepStrictEqual(idleBoundsFrom(Monotonic.at(1_000), Monotonic.at(41_000)), {
      bounds: { idleBy: Monotonic.at(6_000), dataBy: Monotonic.at(6_000) },
      capBy: 6_000
    })
    // 8 s left: a quarter, 2 s, and a half, 4 s, come before it.
    assert.deepStrictEqual(idleBoundsFrom(Monotonic.at(1_000), Monotonic.at(9_000)), {
      bounds: { idleBy: Monotonic.at(3_000), dataBy: Monotonic.at(5_000) },
      capBy: 6_000
    })
    // Past the deadline: the wait ends at once.
    assert.deepStrictEqual(idleBoundsFrom(Monotonic.at(10_000), Monotonic.at(9_000)).bounds, {
      idleBy: Monotonic.at(10_000),
      dataBy: Monotonic.at(10_000)
    })
  })

  it("gives a document the page went on to bounds of its own, never ending before the ones it would have had", () => {
    // Gone on to late in the first document's wait, which would have ended at 6 s: its own 5 s from 4.5 s.
    const before = { idleBy: Monotonic.at(6_000), dataBy: Monotonic.at(6_000) }
    assert.deepStrictEqual(idleBoundsFrom(Monotonic.at(4_500), Monotonic.at(41_000), before).bounds, {
      idleBy: Monotonic.at(9_500),
      dataBy: Monotonic.at(9_500)
    })
    // With little time left, its own share comes before what it would have had: that, then.
    assert.deepStrictEqual(idleBoundsFrom(Monotonic.at(4_500), Monotonic.at(8_500), before).bounds, {
      idleBy: Monotonic.at(6_000),
      dataBy: Monotonic.at(6_500)
    })
  })
})

/** A document a stand-in read judged `ok`, of the page's revision `revision`, settled once it has loaded and gone quiet. */
const okRead = (loaderId: string, revision: number, settled: boolean) => ({
  verdict: "ok",
  navigation: { loaderId, revision, loaded: settled, networkQuiet: settled, errorPage: false }
})

/** Reads that the browser answers at `answerAt`, as one it holds while the page goes on to another document. */
const answeredAt = <A>(answerAt: number, read: A) =>
  Effect.gen(function*() {
    yield* Effect.sleep(Duration.millis(Math.max(0, answerAt - (yield* Monotonic.now))))
    return read
  })

describe("documentBounds", () => {
  it.effect("reads a document the wait ended on by the bounds set for it as the wait ended", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      // 10 s left: the first document's wait ends at 2.5 s, or 5 s while its data comes.
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => 1, 0, true)
      // The wait ends on a document the page went on to at 2 s: its own bounds, from then, for its read too, which
      // goes on to the deadline until a read of it is taken.
      yield* bounds.waitEnded("navigation", 1, Monotonic.after(start, 2_000))
      const unread = yield* bounds.renewed
      yield* bounds.committedRead(Effect.succeed(okRead("L2", 1, false)))
      const settle = yield* bounds.renewed
      assert.deepStrictEqual(
        [unread.settleBy - start, unread.readBy - start, settle.settleBy - start, settle.readBy - start],
        [4_000, 10_000, 4_000, 7_000]
      )
    }))

  it.effect("looks at the bounds after every read, so that a document a read finds settled is recorded", () => {
    const records: Array<unknown> = []
    const logger = Logger.make((options) => {
      const { settleMs } = options.fiber.getRef(References.CurrentLogAnnotations)
      if (settleMs !== undefined) records.push(settleMs)
    })
    return Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 0
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => revision, 0, true)
      yield* TestClock.adjust("1 second")
      // The page commits another at 1 s, and the next read, made before any other look, finds it settled.
      revision = 1
      const read = yield* bounds.committedRead(Effect.succeed(okRead("L2", 1, true)))
      assert.deepStrictEqual([read.navigation.loaderId, records], ["L2", [2_250]])
    }).pipe(Effect.provide(Logger.layer([logger])))
  })

  it.effect("traces the reads made again for the document the page is on", () =>
    Effect.gen(function*() {
      const names: Array<string> = []
      const tracer = Tracer.make({
        span(options) {
          names.push(options.name)
          return Tracer.nativeTracer.span(options)
        }
      })
      const start = yield* Monotonic.now
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => 0, 0, true)
      yield* bounds.committedRead(Effect.succeed(okRead("L1", 0, true))).pipe(
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.include(names, "Fetcher.committedRead")
    }))

  it.effect("fails once the deadline has passed with no read of the document the page went on to", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 0
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => revision, 0, true)
      const left = {
        ...okRead("L1", 0, true),
        navigation: { ...okRead("L1", 0, true).navigation, url: "https://a.test/" }
      }
      // Before the deadline, and at it on the document the page is on, the read is taken as it is.
      revision = 1
      assert.strictEqual(yield* bounds.taken(left), left)
      revision = 0
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual(yield* bounds.taken(left), left)
      // At it, gone on from it: no read of the page.
      revision = 1
      const failed = yield* Effect.flip(bounds.taken(left))
      assert.deepStrictEqual([failed._tag, failed.url], ["NotRead", "https://a.test/"])
    }))

  it.effect("records the bounds of a document a wait ended on as it records every other document's", () => {
    const records: Array<unknown> = []
    const logger = Logger.make((options) => {
      const { readMs, settleMs } = options.fiber.getRef(References.CurrentLogAnnotations)
      if (readMs !== undefined) records.push([settleMs, readMs])
    })
    return Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 1
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => revision, 0, true)
      // Gone on to at 2 s, as the wait ends; then to a third at 3 s, at the next look.
      yield* bounds.waitEnded("navigation", 1, Monotonic.after(start, 2_000))
      yield* TestClock.adjust("3 seconds")
      revision = 2
      yield* bounds.renewed
      assert.deepStrictEqual(records, [[2_000, 5_000], [1_750, 4_375]])
    }).pipe(Effect.provide(Logger.layer([logger])))
  })
})

describe("judgedAfterWait", () => {
  it.effect("reads a document the page commits during the read after its wait by that document's own bounds", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 0
      // 8 s left: the wait on the first document ends idle at 1 s, and its read would end at 5 s.
      const bounds = documentBounds(start, Monotonic.after(start, 8_000), () => revision, 0, true)
      yield* TestClock.adjust("1 second")
      yield* bounds.waitEnded("idle", 0, yield* Monotonic.now)
      // The page commits another document at 1.8 s, while it is read; the browser answers the read at 5.3 s.
      const destination = okRead("L2", 1, true)
      const seen: Array<string> = []
      const reading = yield* Effect.forkChild(judgedAfterWait(
        answeredAt(start + 5_300, destination),
        () => Effect.succeed(destination.navigation),
        bounds,
        (read) => Effect.sync(() => seen.push(read.navigation.loaderId))
      ))
      yield* TestClock.adjust("800 millis")
      revision = 1
      // Past the read's end as the wait set it, before the browser answers.
      yield* TestClock.adjust("3500 millis")
      const read = yield* Fiber.join(reading)
      assert.deepStrictEqual([Option.getOrUndefined(read)?.navigation.loaderId, seen], ["L2", ["L2"]])
      assert.strictEqual((yield* Monotonic.now) - start, 5_300)
    }))

  it.effect("settles a document the page commits while another settles by that document's own bounds", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 1
      // 10 s left: the wait ends at 2 s on a document the page went on to, which settles by 4 s, its read by 7 s.
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => revision, 0, true)
      yield* TestClock.adjust("2 seconds")
      yield* bounds.waitEnded("navigation", 1, yield* Monotonic.now)
      // It is read at once, still loading; at 3.8 s it goes on to a third, whose reads the browser answers at 7.4 s.
      const loading = okRead("L2", 1, false)
      const third = okRead("L3", 2, true)
      const judge = Effect.gen(function*() {
        const now = yield* Monotonic.now
        return now - start < 3_800 ? loading : yield* answeredAt(start + 7_400, third)
      })
      const reading = yield* Effect.forkChild(judgedAfterWait(
        judge,
        () => Effect.sync(() => (revision === 1 ? loading : third).navigation),
        bounds,
        () => Effect.void
      ))
      yield* TestClock.adjust("1800 millis")
      revision = 2
      // Past the read's end as the second document's bounds set it, before the browser answers.
      yield* TestClock.adjust("3600 millis")
      const read = yield* Fiber.join(reading)
      assert.strictEqual(Option.getOrUndefined(read)?.navigation.loaderId, "L3")
      assert.strictEqual((yield* Monotonic.now) - start, 7_400)
    }))

  it.effect("reads the document a wait ended on past its read's bound, to the deadline, while no read of it is taken", () => {
    const readOn: Array<unknown> = []
    const logger = Logger.make((options) => {
      const { readMs, settleMs } = options.fiber.getRef(References.CurrentLogAnnotations)
      if (readMs !== undefined && settleMs === undefined) readOn.push(readMs)
    })
    return Effect.gen(function*() {
      const start = yield* Monotonic.now
      // 10 s left: the wait ends at 2 s on a document the page went on to, whose read would end by 7 s.
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => 1, 0, true)
      yield* TestClock.adjust("2 seconds")
      yield* bounds.waitEnded("navigation", 1, yield* Monotonic.now)
      // The browser holds its read until 8 s.
      const destination = okRead("L2", 1, true)
      const reading = yield* Effect.forkChild(judgedAfterWait(
        answeredAt(start + 8_000, destination),
        () => Effect.succeed(destination.navigation),
        bounds,
        () => Effect.void
      ))
      yield* TestClock.adjust("6 seconds")
      const read = yield* Fiber.join(reading)
      // Read, and its read going past its bound recorded once, with the 3 s left then.
      assert.deepStrictEqual([Option.getOrUndefined(read)?.navigation.loaderId, readOn], ["L2", [3_000]])
    }).pipe(Effect.provide(Logger.layer([logger])))
  })

  it.effect("reads again a document the page left while the read's content was inspected", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 0
      // 8 s left: the wait on the first document ends idle at 1 s.
      const bounds = documentBounds(start, Monotonic.after(start, 8_000), () => revision, 0, true)
      yield* TestClock.adjust("1 second")
      yield* bounds.waitEnded("idle", 0, yield* Monotonic.now)
      // The read takes the first document, settled, and its content is inspected until 2 s; the page commits
      // another at 1.5 s.
      const first = okRead("L1", 0, true)
      const second = okRead("L2", 1, true)
      let reads = 0
      const judge = Effect.gen(function*() {
        reads++
        return reads === 1 ? yield* answeredAt(start + 2_000, first) : second
      })
      const seen: Array<string> = []
      const reading = yield* Effect.forkChild(judgedAfterWait(
        judge,
        () => Effect.sync(() => (revision === 0 ? first : second).navigation),
        bounds,
        (read) => Effect.sync(() => seen.push(read.navigation.loaderId))
      ))
      yield* TestClock.adjust("500 millis")
      revision = 1
      yield* TestClock.adjust("1 second")
      const read = yield* Fiber.join(reading)
      assert.deepStrictEqual([Option.getOrUndefined(read)?.navigation.loaderId, seen, reads], ["L2", ["L2"], 2])
    }))

  it.effect("settles a document the page commits during the last read once another's time to settle ran out", () =>
    Effect.gen(function*() {
      const start = yield* Monotonic.now
      let revision = 1
      // 10 s left: the wait ends at 2 s on a document the page went on to, which settles by 4 s, its read by 7 s.
      const bounds = documentBounds(start, Monotonic.after(start, 10_000), () => revision, 0, true)
      yield* TestClock.adjust("2 seconds")
      yield* bounds.waitEnded("navigation", 1, yield* Monotonic.now)
      // It never settles. A third, committed at 4.3 s during the read made once that time ran out, is read still
      // loading at 4.6 s, and has loaded and gone quiet from 5 s, inside bounds of its own.
      const second = okRead("L2", 1, false)
      const loading = okRead("L3", 2, false)
      const third = okRead("L3", 2, true)
      const onThePage = Effect.map(
        Monotonic.now,
        (now) => (revision === 1 ? second : now - start < 5_000 ? loading : third)
      )
      const judge = Effect.gen(function*() {
        const now = yield* Monotonic.now
        if (now - start < 4_000) return second
        return now - start < 5_000 ? yield* answeredAt(start + 4_600, loading) : third
      })
      const reading = yield* Effect.forkChild(judgedAfterWait(
        judge,
        () => Effect.map(onThePage, (read) => read.navigation),
        bounds,
        () => Effect.void
      ))
      yield* TestClock.adjust("2300 millis")
      revision = 2
      yield* TestClock.adjust("2 seconds")
      const read = yield* Fiber.join(reading)
      assert.deepStrictEqual(Option.getOrUndefined(read)?.navigation, third.navigation)
    }))
})

describe("waitsForIdle", () => {
  /** A page judged `ok` that has loaded, whose network has gone quiet and then idle, its requests all ended. */
  const idle = {
    verdict: "ok" as const,
    pdf: false,
    response: { mimeType: "text/html" },
    navigation: {
      loaderId: "L1",
      errorPage: false,
      loaded: true,
      networkQuiet: true,
      networkIdle: true,
      navigating: false
    }
  }

  it("waits on a page first read as idle while a navigation it started waits for its answer", () => {
    assert.isFalse(waitsForIdle(idle, new Set()))
    // Its own requests ended, it reads as idle, but it is the page being left.
    assert.isTrue(waitsForIdle({ ...idle, navigation: { ...idle.navigation, navigating: true } }, new Set()))
  })

  it("waits on a page the Retry Rules' wait for content has just found drawn, though it reads as idle, once an attempt", () => {
    assert.isTrue(waitsForIdle(idle, new Set(), true))
    assert.isFalse(waitsForIdle(idle, new Set(["L1"]), true))
    // Still loading, it is first given its time to settle, as any page the wait for content goes on to is.
    assert.isFalse(waitsForIdle({ ...idle, navigation: { ...idle.navigation, networkQuiet: false } }, new Set(), true))
  })
})

describe("settlesFirst", () => {
  /** A page judged `ok` that has not loaded yet, as a picture holds its load. */
  const loading = { verdict: "ok" as const, navigation: { loaded: false, networkQuiet: false } }

  it("settles a page the Retry Rules' wait for content read blank and then drew in place before its load", () => {
    // The same document, read `empty` and then `ok`, before it had loaded: its data may come only after its load.
    assert.isTrue(settlesFirst(loading, false, true))
    // One the wait went on to.
    assert.isTrue(settlesFirst(loading, true, false))
  })

  it("leaves a page read once it had settled, one of another Verdict, and one that wait did not end on drawn", () => {
    assert.isFalse(settlesFirst({ ...loading, navigation: { loaded: true, networkQuiet: true } }, false, true))
    assert.isFalse(settlesFirst({ ...loading, verdict: "empty" }, false, true))
    assert.isFalse(settlesFirst({ ...loading, verdict: "blocked" }, true, true))
    assert.isFalse(settlesFirst(loading, false, false))
  })
})

describe("blanksOnSettling", () => {
  /** A frame judged `ok` before its load, as a picture holds it. */
  const frame = { verdict: "ok" as const, navigation: { loaderId: "L1" } }
  /** The same document once it has loaded and its network has gone quiet, blank, a request for its data in flight. */
  const cleared = {
    verdict: "empty" as const,
    pdf: false,
    response: { mimeType: "text/html" },
    navigation: {
      loaderId: "L1",
      errorPage: false,
      loaded: true,
      networkQuiet: true,
      networkIdle: false,
      navigating: false
    }
  }

  it("waits on a frame that went blank at its load while it asks for its data", () => {
    assert.isTrue(blanksOnSettling(frame, cleared, new Set()))
  })

  it("leaves a blank page with nothing in flight, another document, an error page and one waited on before", () => {
    assert.isFalse(
      blanksOnSettling(frame, { ...cleared, navigation: { ...cleared.navigation, networkIdle: true } }, new Set())
    )
    assert.isFalse(
      blanksOnSettling(frame, { ...cleared, navigation: { ...cleared.navigation, loaderId: "L2" } }, new Set())
    )
    assert.isFalse(
      blanksOnSettling(frame, { ...cleared, navigation: { ...cleared.navigation, errorPage: true } }, new Set())
    )
    assert.isFalse(blanksOnSettling(frame, cleared, new Set(["L1"])))
    // A page that settled `ok`, or as a block, has its own wait: the network's, or the Retry Rules'.
    assert.isFalse(blanksOnSettling(frame, { ...cleared, verdict: "ok" }, new Set()))
    assert.isFalse(blanksOnSettling(frame, { ...cleared, verdict: "blocked" }, new Set()))
  })
})

/** The request id of every Fetch of several URLs below. */
const meta = { requestId: "request" }

describe("withinScreenshotsLength", () => {
  it("counts every page's Screenshot, a refused page's included, and takes it from each that would pass", () => {
    const late: PageOutcome = {
      url: Schema.decodeSync(HttpUrl)("https://a.test/late"),
      requestId: "request of late",
      outcome: Result.fail(new Timeout({ message: "late", timeoutMs: 1_000 }))
    }
    const pages = [
      succeededWith("a", 32),
      late,
      refusedPageWith("refused", 32),
      succeededWith("b", 32),
      refusedPageWith("refused-past", 32),
      succeededWith("c"),
      succeededWith("d", 4)
    ] as const
    const ended = withinScreenshotsLength(pages, 100, meta).data.pages
    assert.deepStrictEqual(ended.map((page) => page.status), [
      "succeeded",
      "failed",
      "failed",
      "succeeded",
      "failed",
      "succeeded",
      "succeeded"
    ])
    // The refused page within the bound keeps its Screenshot; the one past it keeps its refusal without one.
    const details = (index: number) => {
      const page = ended[index]
      return page?.status === "failed" ? page.error.details : undefined
    }
    assert.deepInclude(details(2)?.["page"], { screenshot: screenshotOf(32) })
    assert.deepStrictEqual(details(4)?.["page"], { url: "https://a.test/refused-past", markdown: "Access denied" })
    assert.strictEqual(ended[4]?.status === "failed" ? ended[4].error.type : undefined, "blocked")
    // The last fits in what is left: 4 of the 100, after 96.
    assert.isDefined(ended[6]?.status === "succeeded" ? ended[6].data.screenshot : undefined)
    // The page that timed out is as its Fetch ended.
    assert.deepStrictEqual(ended[1], {
      url: late.url,
      status: "failed",
      ...toErrorBody(new Timeout({ message: "late", timeoutMs: 1_000 }), "request of late")
    })
  })

  it("counts the results' Screenshots before a refused page's, so that a refused page's image never costs a result its own", () => {
    // A refused page first, whose image a request carries by default, then a result: both together pass the bound.
    const [refused, result] = withinScreenshotsLength(
      [refusedPageWith("refused", 60), succeededWith("a", 60)],
      100,
      meta
    ).data.pages
    assert.deepStrictEqual([refused?.status, result?.status], ["failed", "succeeded"])
    assert.isDefined(result?.status === "succeeded" ? result.data.screenshot : undefined)
    // The refused page stays refused, its page given without the image.
    assert.strictEqual(refused?.status === "failed" ? refused.error.type : undefined, "blocked")
    assert.deepStrictEqual(refused?.status === "failed" ? refused.error.details?.["page"] : undefined, {
      url: "https://a.test/refused",
      markdown: "Access denied"
    })
  })

  it("fails a result from the cache whose Screenshot would pass with its request's id and no meta", () => {
    const fresh = succeededWith("a", 60)
    const cached = succeededWith("b", 60)
    const fromCache: PageOutcome = {
      ...cached,
      outcome: Result.map(cached.outcome, (result) => ({
        ...result,
        meta: { ...result.meta, cached: true, ageMs: 1_000, cost: { bytes: 0, browserMs: 0 } }
      }))
    }
    const [, refused] = withinScreenshotsLength([fresh, fromCache], 100, meta).data.pages
    assert.deepStrictEqual(refused?.status === "failed" ? [refused.error.requestId, refused.meta] : [], [
      "request of b",
      undefined
    ])
  })

  it("takes a Screenshot that would take the response past one string, written as JSON, to the character", () => {
    // Screenshots longer than the refusal that would take their place.
    const pages = [succeededWith("a", 4_000), succeededWith("b", 4_000)] as const
    // Each response's pages' statuses and errors' messages, and its length as JSON, which is within the limit.
    const ended = (limit?: number) => {
      const response = withinScreenshotsLength(pages, 9_000, meta, limit)
      const kept = response.data.pages
      const length = JSON.stringify(response).length
      if (limit !== undefined) assert.isAtMost(length, limit)
      return {
        statuses: kept.map((page) => page.status === "failed" ? page.error.message : page.status),
        length
      }
    }
    const both = ended()
    assert.deepStrictEqual(both.statuses, ["succeeded", "succeeded"])
    // To the character: at both's length both fit, and one short the second is refused, for the response's length,
    // though the Screenshots, 8,000 characters together, are within their 9,000.
    assert.deepStrictEqual(ended(both.length).statuses, ["succeeded", "succeeded"])
    assert.deepStrictEqual(ended(both.length - 1).statuses, [
      "succeeded",
      `The Screenshot of https://a.test/b would take this request's response past ${
        (both.length - 1).toLocaleString("en-US")
      } characters of JSON, the most one string holds`
    ])
    // At the response's length with the first kept and the second refused for the response, the first is kept.
    const first = ended(both.length - 1)
    assert.deepStrictEqual(ended(first.length).statuses, [
      "succeeded",
      `The Screenshot of https://a.test/b would take this request's response past ${
        first.length.toLocaleString("en-US")
      } characters of JSON, the most one string holds`
    ])
    // Every limit from 200 past the response with both Screenshots lost, room for the refusals' own numbers, to the
    // response with both kept: never passed.
    const lost = JSON.stringify(withinScreenshotsLength(pages, 0, meta)).length
    for (let limit = lost + 200; limit <= both.length; limit++) ended(limit)
  })

  it("keeps a Screenshot shorter than its refusal when keeping it gives the shorter response", () => {
    const pages = [succeededWith("a", 4_000), succeededWith("b", 4)] as const
    const statuses = (limit?: number) => {
      const response = withinScreenshotsLength(pages, 9_000, meta, limit)
      const kept = response.data.pages
      if (limit !== undefined) assert.isAtMost(JSON.stringify(response).length, limit)
      return kept.map((page) => page.status === "failed" ? page.error.message : page.status)
    }
    const both = JSON.stringify(withinScreenshotsLength(pages, 9_000, meta)).length
    assert.deepStrictEqual(statuses(both), ["succeeded", "succeeded"])
    // One short, the second's refusal is longer than its Screenshot, so the first loses its own.
    assert.deepStrictEqual(statuses(both - 1), [
      `The Screenshot of https://a.test/a would take this request's response past ${
        (both - 1).toLocaleString("en-US")
      } characters of JSON, the most one string holds`,
      "succeeded"
    ])
  })

  it("keeps the earliest Screenshots that fit, a later page's past the bound among them", () => {
    const pages = [
      succeededWith("a", 4_000),
      succeededWith("b", 4_000),
      succeededWith("c", 4_004),
      succeededWith("d", 400)
    ] as const
    const response = withinScreenshotsLength(pages, 8_500, meta, 9_667)
    const ended = response.data.pages
    // The first and the third fit at 9,667 characters exactly, the second and the fourth refused for the response.
    assert.strictEqual(JSON.stringify(response).length, 9_667)
    assert.deepStrictEqual(
      ended.map((page) => page.status === "failed" ? page.error.message.split(" would ")[1] : page.status),
      [
        "succeeded",
        "take this request's response past 9,667 characters of JSON, the most one string holds",
        "succeeded",
        "take this request's response past 9,667 characters of JSON, the most one string holds"
      ]
    )
  })

  it("keeps the response within its limit when a Screenshot shorter than its refusal would pass the Screenshots' bound", () => {
    const pages = [succeededWith("a", 4_000), succeededWith("b", 4)] as const
    // Kept, the first would leave the second past the bound of 4,000 and lost to it, its refusal longer than its
    // Screenshot: 4,905 characters, as the count before took it. So the first is lost to the response's limit and
    // the second kept.
    const limit = 4_847
    const response = withinScreenshotsLength(pages, 4_000, meta, limit)
    const kept = response.data.pages
    assert.isAtMost(JSON.stringify(response).length, limit)
    assert.deepStrictEqual(kept.map((page) => page.status === "failed" ? page.error.message : page.status), [
      "The Screenshot of https://a.test/a would take this request's response past 4,847 characters of JSON, the most one string holds",
      "succeeded"
    ])
  })

  it("fails a result whose Screenshot would pass, with its request's id and how it ran, naming it without its query", () => {
    const [kept, refused] =
      withinScreenshotsLength([succeededWith("a", 60), succeededWith("b", 60)], 100, meta).data.pages
    assert.strictEqual(kept.status, "succeeded")
    assert.deepStrictEqual(refused?.status === "failed" ? { error: refused.error, meta: refused.meta } : undefined, {
      error: {
        type: "invalid_request",
        message:
          "The Screenshot of https://a.test/b would take this request's Screenshots past 100 characters of base64 together, the most one request's may take",
        retryable: false,
        requestId: "request of b"
      },
      meta: {
        mode: "headless",
        session: { id: "session-1", os: "windows" },
        attempts: 1,
        timingsMs: { total: 100 },
        cost: { bytes: 100, browserMs: 100 }
      }
    })
  })
})

describe("notSetUp", () => {
  it("is a navigation that failed for want of a target's set-up, with the driver's reason", () => {
    const error = notSetUp(notSetUpFrame)
    assert.deepStrictEqual(
      [error._tag, error.reason, error.message],
      ["NavigationFailed", "TARGET_NOT_SET_UP", notSetUpFrame.message]
    )
  })
})

/** The message of the error for a page whose renderer crashed at `url`. */
const crashedAt = (url: string) => rendererCrashed(new Page.PageCrashed({ url })).message

describe("rendererCrashed", () => {
  it("names the document the page was at, its scheme kept and its query, fragment and credentials left out", () => {
    assert.deepStrictEqual(
      [
        crashedAt("https://user:secret@a.test/next?token=secret#part"),
        crashedAt("blob:https://a.test/0f6c1d2e?token=secret"),
        crashedAt("about:blank")
      ],
      [
        "The page's renderer crashed at https://a.test/next",
        "The page's renderer crashed at blob:https://a.test/0f6c1d2e",
        "The page's renderer crashed at about:blank"
      ]
    )
    assert.deepStrictEqual(
      [
        rendererCrashed(new Page.PageCrashed({ url: "https://a.test/" }))._tag,
        rendererCrashed(new Page.PageCrashed({ url: "https://a.test/" })).reason
      ],
      ["NavigationFailed", "PAGE_CRASHED"]
    )
  })
})

/** A request of the local site with these `fields`. */
const localRequest = (fields: Readonly<Record<string, unknown>>) =>
  Schema.decodeUnknownSync(FetchRequest)({ url: "http://127.0.0.1/", ...fields })

/** A request in `mode` with a wait condition. */
const waitingIn = (mode: string) => localRequest({ mode, waitFor: { type: "time", ms: 1_000 } })

/**
 * One error of each kind a diagnosis records with `diagnosticError`. A kind
 * added to `DiagnosisFailure` does not compile here until it has an example,
 * so the tests below reach it.
 */
const diagnosisFailures: { readonly [Tag in DiagnosisFailure["_tag"]]: Extract<DiagnosisFailure, { _tag: Tag }> } = {
  CdpProtocolError: new CdpProtocolError({ method: "DOM.getDocument", code: -32000, message: "No node found" }),
  CdpConnectionClosed: new CdpConnectionClosed({ reason: "The browser closed the connection" }),
  CdpTimeout: new CdpTimeout({ method: "DOM.getDocument", timeoutMs: 30_000 }),
  CdpTargetGone: new CdpTargetGone({ method: "DOM.getDocument" }),
  CdpMessageTooLarge: new CdpMessageTooLarge({ method: "DOM.getOuterHTML", bytes: 600_000_000, maxBytes: 524_288_000 }),
  UnreadableEvent: new Page.UnreadableEvent({ method: "Page.frameNavigated" }),
  PageCrashed: new Page.PageCrashed({ url: "https://a.test/" }),
  UnreadableContent: new Content.UnreadableContent({ reason: "the page's URL is not http or https" }),
  PageTooDeep: new Content.PageTooDeep({ maxDepth: 4096 }),
  PageTooManyElements: new Content.PageTooManyElements({ characters: 1022, maxElements: 517 }),
  FormatsTooLong: new Content.FormatsTooLong({ passed: "html", maxLength: 33_554_432 }),
  PageTooLarge: new Content.PageTooLarge(),
  InvalidSelector: new Page.InvalidSelector({ selector: "p[[" }),
  HtmlTooLarge: new Page.HtmlTooLarge({ maxBytes: 100 * 1024 * 1024 })
}

describe("diagnosticError", () => {
  it("names a selector the browser cannot read without a URL's query or user info", () => {
    const error = diagnosticError(
      new Page.InvalidSelector({ selector: "a[href='https://reader:PASSWORD7740@shop.example/p?token=QUERY8812'][[" })
    )
    assert.include(error.message, "a[href='https://shop.example/p")
    assert.notInclude(error.message, "QUERY8812")
    assert.notInclude(error.message, "PASSWORD7740")
  })

  it.effect("leaves a reader's account of a page out, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      // A reader's account, which a site's text can shape.
      const error = new Content.UnreadableContent({ reason: "unexpected night-trains in the page" })
      const { message } = yield* Effect.sync(() => diagnosticError(error)).pipe(
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://a.test"))
      )
      assert.strictEqual(message, "The page could not be read")
    }))

  it.effect("leaves the browser's message out, in a Fetch whose URL is its caller's text, keeping the command and its code", () =>
    Effect.gen(function*() {
      // The browser's message, which the Engine's own code did not write.
      const error = new CdpProtocolError({ method: "DOM.getDocument", code: -32000, message: "night-trains in a node" })
      const { message } = yield* Effect.sync(() => diagnosticError(error)).pipe(
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://a.test"))
      )
      assert.strictEqual(message, "The browser refused DOM.getDocument (-32000)")
      assert.strictEqual(diagnosticError(error).message, "The browser: night-trains in a node")
    }))

  it("gives every error a diagnosis can carry a message", () => {
    for (const [tag, error] of Object.entries(diagnosisFailures)) {
      assert.notStrictEqual(diagnosticError(error).message.trim(), "", tag)
    }
  })

  it("says of each error what a Fetch says of it, and a crashed renderer's reason", () => {
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(diagnosisFailures).map(([tag, error]) => [tag, diagnosticError(error)])),
      {
        CdpProtocolError: { type: "Internal", message: "The browser: No node found" },
        CdpConnectionClosed: { type: "Internal", message: "The browser: The browser closed the connection" },
        CdpTimeout: { type: "Internal", message: "The browser did not answer DOM.getDocument in time" },
        CdpTargetGone: { type: "Internal", message: "The browser: the page went away during DOM.getDocument" },
        CdpMessageTooLarge: {
          type: "Internal",
          message:
            "The browser's answer to DOM.getOuterHTML was 600000000 bytes, past the 524288000 the Engine reads of one"
        },
        UnreadableEvent: {
          type: "Internal",
          message: "The browser sent an event that could not be read: Page.frameNavigated"
        },
        PageCrashed: { type: "NavigationFailed", message: "PAGE_CRASHED" },
        UnreadableContent: {
          type: "Internal",
          message: "The page could not be read: the page's URL is not http or https"
        },
        PageTooDeep: {
          type: "InvalidRequest",
          message:
            "The page holds more than 4,096 elements open inside one another, more than Xrio parses, so no Format of it can be made"
        },
        PageTooManyElements: {
          type: "InvalidRequest",
          message:
            "The page makes more than 517 elements from its 1,022 characters, one for each two characters and 6, more than Xrio parses, so no Format of it can be made"
        },
        FormatsTooLong: {
          type: "InvalidRequest",
          message:
            "The page's Formats are longer than one result holds (33,554,432 characters of JSON): html passed it; ask for fewer Formats"
        },
        PageTooLarge: {
          type: "InvalidRequest",
          message: "The page takes more memory to read than a Content worker has, so no Format of it can be made"
        },
        InvalidSelector: { type: "InvalidRequest", message: "The browser cannot read the selector p[[" },
        HtmlTooLarge: {
          type: "InvalidRequest",
          message:
            "The page's HTML, as the browser built it, is longer than Xrio parses (33,554,432 characters), so no Format of it can be made"
        }
      }
    )
  })
})

// The Fetcher made with no service: a bound it refuses fails it before it asks for one, and a bound it takes
// then dies for the service missing.
const madeWith = (maxBodyBytes: number) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  Effect.exit(make({ maxBodyBytes }) as unknown as Effect.Effect<unknown, InvalidMaxBodyBytes>)

// The same, with a setting of complete reads given as a program reading its options from JSON can give it, which the
// option's type rules out.
const madeReadingCompletely = (completeReadsInAuto: unknown, earlyReadMemory: unknown = false) => {
  const options = Object.fromEntries([
    ["completeReadsInAuto", completeReadsInAuto],
    ["earlyReadMemory", earlyReadMemory]
  ])
  return Effect.exit(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    make(options) as unknown as Effect.Effect<
      unknown,
      InvalidCompleteReadsInAuto
    >
  )
}

/**
 * A page's bodies as `endAttempt` reads them, a response being failed from
 * the start, which the test then says the browser refused or took.
 */
const failingBodies = Effect.gen(function*() {
  const settled = yield* Deferred.make<void>()
  const firstStopped = yield* Deferred.make<Page.HeldResponse | Page.BodyTooLarge>()
  let first: Page.HeldResponse | Page.BodyTooLarge | undefined
  const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes: 1024 })
  let stopping: Option.Option<Page.BodyTooLarge> = Option.some(tooLarge)
  let stopped: Option.Option<Page.HeldResponse | Page.BodyTooLarge> = Option.none()
  const bodies = {
    stopped: () => stopped,
    stopping: (): Option.Option<Page.HeldResponse | Page.BodyTooLarge> => stopping,
    whenStopped: Deferred.await(firstStopped),
    firstStopped: () => Option.fromNullishOr(first),
    settled: Deferred.await(settled)
  }
  const answered = (taken: boolean) =>
    Effect.gen(function*() {
      stopping = Option.none()
      if (taken) {
        stopped = Option.some(tooLarge)
        first ??= tooLarge
        yield* Deferred.succeed(firstStopped, tooLarge)
      }
      yield* Deferred.succeed(settled, undefined)
    })
  // A later response stopped too, as one held past what can be handed back, which `stopped` then gives.
  const next: Page.HeldResponse = { url: "https://a.test/next", status: 200, headers: [], body: new Uint8Array(1) }
  const stoppedAgain = Effect.sync(() => {
    stopped = Option.some(next)
  })
  // A later response being failed, its failing unanswered.
  let nextStopping: Option.Option<Page.HeldResponse> = Option.none()
  const stoppingAgain = Effect.sync(() => {
    nextStopping = Option.some(next)
  })
  bodies.stopping = () => Option.orElse(stopping, () => nextStopping)
  const end = attemptEnd(bodies)
  return { bodies, end, answered, stoppedAgain, stoppingAgain }
})

describe("closeBy", () => {
  it.effect("waits for a close until the deadline, and leaves the scope it began closing closed for its parent", () =>
    Effect.gen(function*() {
      // A request's scope, and an attempt's Session in it whose closing the browser answers only much later.
      const request = yield* Scope.make()
      const session = yield* Scope.fork(request)
      const answered = yield* Deferred.make<void>()
      yield* Scope.addFinalizer(session, Deferred.await(answered))
      const order: Array<string> = []
      const closing = yield* Effect.forkChild(closeBy(
        Effect.gen(function*() {
          order.push("page")
          yield* Scope.close(session, Exit.void)
          order.push("turn")
        }),
        Monotonic.after(yield* Monotonic.now, 1_000)
      ))
      yield* TestClock.adjust("999 millis")
      assert.isUndefined(closing.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* Fiber.await(closing), Exit.void)
      assert.deepStrictEqual(order, ["page"])
      // The request's scope closes at once, the Session's closing going on unwaited.
      const closed = yield* Effect.forkChild(Scope.close(request, Exit.void))
      yield* Effect.yieldNow
      assert.deepStrictEqual(closed.pollUnsafe(), Exit.void)
      // Its closing goes on in its order once the browser answers.
      yield* Deferred.succeed(answered, undefined)
      yield* Effect.yieldNow
      assert.deepStrictEqual(order, ["page", "turn"])
    }))

  it.effect("ends with a close that ends before the deadline", () =>
    Effect.gen(function*() {
      const closing = yield* Effect.forkChild(closeBy(Effect.void, Monotonic.after(yield* Monotonic.now, 1_000)))
      yield* Effect.yieldNow
      assert.deepStrictEqual(closing.pollUnsafe(), Exit.void)
    }))
})

describe("closeInOrder", () => {
  it.effect("closes each scope in order though closing the first fails, and then fails with that failure", () =>
    Effect.gen(function*() {
      const order: Array<string> = []
      const page = yield* Scope.make()
      const session = yield* Scope.make()
      const turns = yield* Scope.make()
      yield* Scope.addFinalizer(page, Effect.die("the page's close failed"))
      yield* Scope.addFinalizer(session, Effect.sync(() => order.push("session")))
      // As the Site's turn is given back when its scope closes.
      yield* Scope.addFinalizer(turns, Effect.sync(() => order.push("turn given back")))
      const exit = yield* Effect.exit(closeInOrder([page, session, turns]))
      assert.deepStrictEqual(order, ["session", "turn given back"])
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
    }))
})

describe("closeAndHandOver", () => {
  it.effect("hands the Session over once its page and turn have closed", () =>
    Effect.gen(function*() {
      const order: Array<string> = []
      const page = yield* Scope.make()
      const turns = yield* Scope.make()
      const session = yield* Scope.make()
      yield* Scope.addFinalizer(page, Effect.sync(() => order.push("page")))
      yield* Scope.addFinalizer(turns, Effect.sync(() => order.push("turn given back")))
      yield* Scope.addFinalizer(session, Effect.sync(() => order.push("session")))
      yield* closeAndHandOver([page, turns], session, Effect.sync(() => order.push("handed over")))
      assert.deepStrictEqual(order, ["page", "turn given back", "handed over"])
    }))

  it.effect("closes the Session rather than hands it over when its page's close fails, and fails with that failure", () =>
    Effect.gen(function*() {
      // A page whose close fails leaves no Session clean to hand over, nor its scope open.
      const order: Array<string> = []
      const page = yield* Scope.make()
      const turns = yield* Scope.make()
      const session = yield* Scope.make()
      yield* Scope.addFinalizer(page, Effect.die("the page's close failed"))
      yield* Scope.addFinalizer(turns, Effect.sync(() => order.push("turn given back")))
      yield* Scope.addFinalizer(session, Effect.sync(() => order.push("session")))
      const exit = yield* Effect.exit(
        closeAndHandOver([page, turns], session, Effect.sync(() => order.push("handed over")))
      )
      assert.deepStrictEqual(order, ["turn given back", "session"])
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
    }))
})

describe("closeKeptAttempt", () => {
  it.effect("gives back the Site's one place though the page's close fails, so that the next attempt starts", () =>
    Effect.gen(function*() {
      const site = Site.make("shop.test")
      const politeness = yield* Politeness.make({ maxInFlight: 1, intervalMs: 0 })
      const now = yield* Monotonic.now
      // The attempt's turn, which holds the Site's one place, and its page, whose close fails.
      const turnScope = yield* Scope.make()
      const turn = yield* politeness.turn(site, Monotonic.after(now, 10_000)).pipe(Scope.provide(turnScope))
      yield* turn.start
      const page = yield* Scope.make()
      yield* Scope.addFinalizer(page, Effect.die("the page's close failed"))
      yield* closeKeptAttempt(page, turnScope, Monotonic.after(now, 1_000))
      // The next attempt, in the same Session, has the place at once.
      const next = yield* Effect.forkChild(
        Effect.scoped(Effect.flatMap(politeness.turn(site, Monotonic.after(now, 5_000)), (each) => each.start))
      )
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* Fiber.await(next), Exit.void)
    }))
})

describe("closeOnce", () => {
  // As an attempt's scopes are: a Session's, its page's inside it, and the request's, which calls the close last.
  const scopes = Effect.gen(function*() {
    const request = yield* Scope.make()
    const session = Scope.makeUnsafe()
    const page = yield* Scope.fork(session)
    const pageAnswered = yield* Deferred.make<void>()
    const sessionAnswered = yield* Deferred.make<void>()
    const order: Array<string> = []
    yield* Scope.addFinalizer(
      session,
      Effect.andThen(Deferred.await(sessionAnswered), Effect.sync(() => order.push("session")))
    )
    yield* Scope.addFinalizer(page, Effect.andThen(Deferred.await(pageAnswered), Effect.sync(() => order.push("page"))))
    // The page's scope first, and then the Session's, as the Fetcher's close does.
    const closing = closeOnce(Effect.andThen(Scope.close(page, Exit.void), Scope.close(session, Exit.void)))
    yield* Scope.addFinalizer(request, closing.last)
    return { request, closing, order, pageAnswered, sessionAnswered }
  })

  it.effect("leaves a close it began by the deadline going, its page's and its Session's held, and the request's close waits for neither", () =>
    Effect.gen(function*() {
      const { closing, order, pageAnswered, request, sessionAnswered } = yield* scopes
      const attempt = yield* Effect.forkChild(closing.by(Monotonic.after(yield* Monotonic.now, 1_000)))
      yield* TestClock.adjust("999 millis")
      assert.isUndefined(attempt.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* Fiber.await(attempt), Exit.void)
      // The Session's scope is no child of the request's, which closes at once.
      const closed = yield* Effect.forkChild(Scope.close(request, Exit.void))
      yield* Effect.yieldNow
      assert.deepStrictEqual(closed.pollUnsafe(), Exit.void)
      // The one close goes on, the page first, once the browser answers.
      yield* Deferred.succeed(sessionAnswered, undefined)
      yield* Deferred.succeed(pageAnswered, undefined)
      for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
      assert.deepStrictEqual(order, ["page", "session"])
    }))

  it.effect.each(["the request's scope", "an attempt"] as const)(
    "logs once a close that fails, all of it run, when %s began it, and lets the request's scope close",
    (began) => {
      const warned: Array<unknown> = []
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") warned.push(options.message)
      })
      return Effect.gen(function*() {
        const order: Array<string> = []
        const request = yield* Scope.make()
        const page = Scope.makeUnsafe()
        const session = Scope.makeUnsafe()
        yield* Scope.addFinalizer(page, Effect.die("the page's close failed"))
        yield* Scope.addFinalizer(session, Effect.sync(() => order.push("session")))
        const closing = closeOnce(closeInOrder([page, session]))
        yield* Scope.addFinalizer(request, closing.last)
        if (began === "an attempt") yield* closing.by(Monotonic.after(yield* Monotonic.now, 1_000))
        const exit = yield* Effect.exit(Scope.close(request, Exit.void))
        yield* Effect.yieldNow
        assert.deepStrictEqual(order, ["session"])
        assert.deepStrictEqual(exit, Exit.void)
        assert.lengthOf(warned, 1)
      }).pipe(Effect.provide(Logger.layer([logger])))
    }
  )

  it.effect("closes the Session as the request's scope closes when no attempt began it, waiting for it", () =>
    Effect.gen(function*() {
      const { order, pageAnswered, request, sessionAnswered } = yield* scopes
      const closed = yield* Effect.forkChild(Scope.close(request, Exit.void))
      yield* TestClock.adjust("1 hour")
      assert.isUndefined(closed.pollUnsafe())
      yield* Deferred.succeed(pageAnswered, undefined)
      yield* Deferred.succeed(sessionAnswered, undefined)
      assert.deepStrictEqual(yield* Fiber.await(closed), Exit.void)
      assert.deepStrictEqual(order, ["page", "session"])
    }))
})

describe("attemptEnd", () => {
  it.effect("is set once, and tells what it is set to once, to the first response", () =>
    Effect.gen(function*() {
      const heard: Array<string> = []
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes: 1024 })
      const end = attemptEnd(
        { whenStopped: Effect.never, firstStopped: () => Option.none() },
        (response) => void heard.push(response instanceof Page.BodyTooLarge ? "too large" : "held")
      )
      end.set(tooLarge)
      end.set({ url: "https://a.test/next", status: 200, headers: [], body: new Uint8Array(1) })
      assert.deepStrictEqual(end.get(), Option.some(tooLarge))
      assert.deepStrictEqual(heard, ["too large"])
      assert.strictEqual(yield* end.whenSet, tooLarge)
    }))

  it.effect("gives a waiter that wakes as it is set what it is set to", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes: 1024 })
      const end = attemptEnd({ whenStopped: Effect.never, firstStopped: () => Option.none() })
      // A waiter registered before it is set, which reads it the moment it wakes.
      const read = yield* Effect.forkChild(Effect.map(end.whenSet, () => end.get()))
      yield* Effect.yieldNow
      end.set(tooLarge)
      assert.deepStrictEqual(yield* Fiber.join(read), Option.some(tooLarge))
    }))

  it.effect("takes the page's first stop before a response still being failed at the deadline, though nothing heard of the stop yet", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes: 1024 })
      const next: Page.HeldResponse = { url: "https://a.test/next", status: 200, headers: [], body: new Uint8Array(1) }
      // The page stopped first, but nothing waiting on the stop has resumed; another response is being failed.
      const bodies = {
        stopped: () => Option.some(tooLarge),
        stopping: (): Option.Option<Page.HeldResponse | Page.BodyTooLarge> => Option.some(next),
        settled: Effect.never,
        whenStopped: Effect.never,
        firstStopped: () => Option.some(tooLarge)
      }
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        attemptEnd(bodies),
        Effect.never,
        Monotonic.after(yield* Monotonic.now, 1_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
    }))
})

describe("endAttempt", () => {
  it.effect("keeps the first response stopped, though a later one is stopped as the attempt unwinds", () =>
    Effect.gen(function*() {
      const { answered, bodies, stoppedAgain, end } = yield* failingBodies
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.never.pipe(Effect.onInterrupt(() => stoppedAgain)),
        Monotonic.after(yield* Monotonic.now, 10_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* Effect.yieldNow
      yield* answered(true)
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
      assert.isFalse(Option.exists(bodies.stopped(), (response) => response instanceof Page.BodyTooLarge))
    }))

  it.effect("keeps the first response stopped, though the deadline comes with a later one being failed as the attempt unwinds", () =>
    Effect.gen(function*() {
      const { answered, bodies, stoppingAgain, end } = yield* failingBodies
      // The cut-short attempt takes 2 s to unwind, a later response being failed meanwhile, past the deadline.
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.never.pipe(Effect.onInterrupt(() => Effect.andThen(stoppingAgain, Effect.sleep("2 seconds")))),
        Monotonic.after(yield* Monotonic.now, 1_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* Effect.yieldNow
      yield* answered(true)
      yield* TestClock.adjust("3 seconds")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
    }))

  it.effect("ends at once with the first response stopped, though a later one's failing goes unanswered", () =>
    Effect.gen(function*() {
      const { answered, bodies, end, stoppingAgain } = yield* failingBodies
      // The cut-short attempt unwinds in 10 ms, a later response's failing begun meanwhile, never answered.
      const ending = yield* Effect.forkChild(endAttempt(
        { ...bodies, settled: Effect.never },
        end,
        Effect.never.pipe(Effect.onInterrupt(() => Effect.andThen(stoppingAgain, Effect.sleep("10 millis")))),
        Monotonic.after(yield* Monotonic.now, 10_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* Effect.yieldNow
      yield* answered(true)
      yield* TestClock.adjust("100 millis")
      assert.deepStrictEqual(ending.pollUnsafe(), Exit.succeed({ _tag: "NotGot" as const, value: "too large" }))
    }))

  it.effect("keeps the first response stopped, the page read, though a second is stopped before the attempt ends", () =>
    Effect.gen(function*() {
      const { answered, bodies, end, stoppedAgain } = yield* failingBodies
      // The page is read; then the browser takes the first failing, and a second response is stopped too.
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.succeed("the page"),
        Monotonic.after(yield* Monotonic.now, 10_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* Effect.yieldNow
      yield* answered(true)
      yield* stoppedAgain
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
    }))

  it.effect("keeps a response still being failed at the deadline, the page read, though the browser refuses it just after", () =>
    Effect.gen(function*() {
      const { answered, bodies, end } = yield* failingBodies
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      // The refusal comes as the wait for the browser's answer is cut at the deadline.
      const ending = yield* Effect.forkChild(endAttempt(
        { ...bodies, settled: bodies.settled.pipe(Effect.onInterrupt(() => answered(false))) },
        end,
        Effect.succeed("the page"),
        deadline,
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
      assert.isTrue(Option.isNone(bodies.stopping()))
    }))

  it.effect("keeps the response the deadline ended the attempt for, though the browser refuses its failing after", () =>
    Effect.gen(function*() {
      const { answered, bodies, end } = yield* failingBodies
      // The refusal comes as the cut-short attempt unwinds, before the response is read again.
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.never.pipe(Effect.onInterrupt(() => answered(false))),
        Monotonic.after(yield* Monotonic.now, 1_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "too large" : "held")
      ))
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "too large" })
      assert.isTrue(Option.isNone(bodies.stopping()))
    }))

  it.effect("ends at the deadline an attempt that hangs while a response is still being failed, as not got", () =>
    Effect.gen(function*() {
      const { bodies, end } = yield* failingBodies
      // The page's own command and the failing, both unanswered.
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.never,
        Monotonic.after(yield* Monotonic.now, 1_000),
        () => Effect.void,
        () => Effect.succeed("not got")
      ))
      yield* TestClock.adjust("999 millis")
      assert.isUndefined(ending.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "not got" })
    }))

  it.effect("learns from an attempt that ended while its response was failed, once the browser refuses the failing", () =>
    Effect.gen(function*() {
      const { answered, bodies, end } = yield* failingBodies
      const learned: Array<Exit.Exit<string>> = []
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.succeed("the page"),
        Monotonic.after(yield* Monotonic.now, 10_000),
        (exit) => Effect.sync(() => void learned.push(exit)),
        () => Effect.succeed("not got")
      ))
      yield* Effect.yieldNow
      // Not learned from while the failing is unanswered.
      assert.lengthOf(learned, 0)
      yield* answered(false)
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "Read", value: "the page" })
      assert.deepStrictEqual(learned, [Exit.succeed("the page")])
    }))

  it.effect("gives the response's end, and learns nothing, when the browser takes the failing", () =>
    Effect.gen(function*() {
      const { answered, bodies, end } = yield* failingBodies
      const learned: Array<Exit.Exit<string>> = []
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.succeed("the page"),
        Monotonic.after(yield* Monotonic.now, 10_000),
        (exit) => Effect.sync(() => void learned.push(exit)),
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "BodyTooLarge" : "held")
      ))
      yield* Effect.yieldNow
      yield* answered(true)
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "BodyTooLarge" })
      assert.lengthOf(learned, 0)
    }))

  it.effect("gives the response's end when the browser has not answered the failing by the deadline", () =>
    Effect.gen(function*() {
      const { bodies, end } = yield* failingBodies
      const ending = yield* Effect.forkChild(endAttempt(
        bodies,
        end,
        Effect.succeed("the page"),
        Monotonic.after(yield* Monotonic.now, 1_000),
        () => Effect.void,
        (response) => Effect.succeed(response instanceof Page.BodyTooLarge ? "BodyTooLarge" : "held")
      ))
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Fiber.join(ending), { _tag: "NotGot", value: "BodyTooLarge" })
    }))
})

describe("Fetcher.make", () => {
  it.effect("refuses with InvalidCompleteReadsInAuto a setting of complete reads that is none", () =>
    Effect.gen(function*() {
      for (
        const setting of [
          { at: "bodyStart", level: "strict" },
          { at: "bodyEnd", level: "strictest" },
          // A second look has no `strict` level without memory.
          { at: "bodyEndAndHalfSecond", level: "strict" },
          null,
          "true"
        ]
      ) {
        const exit = yield* madeReadingCompletely(setting)
        assert.isTrue(
          Exit.isFailure(exit) &&
            Cause.findErrorOption(exit.cause).pipe(Option.exists((e) => e instanceof InvalidCompleteReadsInAuto)),
          JSON.stringify(setting)
        )
      }
      for (
        const setting of [true, false, { at: "bodyEnd", level: "eager" }, { at: "bodyEndAndHalfSecond", level: "high" }]
      ) {
        const exit = yield* madeReadingCompletely(setting)
        assert.isTrue(Exit.isFailure(exit) && Exit.hasDies(exit), JSON.stringify(setting))
      }
      // With memory, a second look at `strict` is a setting: the Fetcher goes on to its services, which are missing.
      const remembering = yield* madeReadingCompletely({ at: "bodyEndAndHalfSecond", level: "strict" }, true)
      assert.isTrue(Exit.isFailure(remembering) && Exit.hasDies(remembering))
      // A switch of memory that is no boolean, as a program reading its options from JSON can give, is refused, never
      // taken by its truthiness.
      for (const earlyReadMemory of ["false", 1, null]) {
        const exit = yield* madeReadingCompletely({ at: "bodyEnd", level: "strict" }, earlyReadMemory)
        assert.isTrue(
          Exit.isFailure(exit) &&
            Cause.findErrorOption(exit.cause).pipe(Option.exists((e) => e instanceof InvalidCompleteReadsInAuto)),
          JSON.stringify(earlyReadMemory)
        )
      }
    }))

  it.effect("refuses with InvalidMaxBodyBytes a longest body that is no whole number of bytes from 1 to 100 MiB", () =>
    Effect.gen(function*() {
      for (const bytes of [0, 1.5, 100 * mebibyte + 1, 103 * mebibyte, Number.POSITIVE_INFINITY, Number.NaN]) {
        const exit = yield* madeWith(bytes)
        assert.isTrue(
          Exit.isFailure(exit) &&
            Cause.findErrorOption(exit.cause).pipe(Option.exists((e) => e instanceof InvalidMaxBodyBytes)),
          String(bytes)
        )
      }
      for (const bytes of [1, 1024, 100 * mebibyte]) {
        const exit = yield* madeWith(bytes)
        assert.isTrue(Exit.isFailure(exit) && Exit.hasDies(exit), String(bytes))
      }
    }))
})

describe("checkRequest", () => {
  it.effect("names a URL the Guard refuses without its query, which can hold a token, keeping it whole in url", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      const request = Schema.decodeUnknownSync(FetchRequest)({ url: "http://127.0.0.1/admin?token=s3cret#part" })
      const error = yield* Effect.flip(checkRequest(request, guard))
      assert.instanceOf(error, ForbiddenTarget)
      assert.match(error.message, /^The Guard refuses http:\/\/127\.0\.0\.1\/admin: /)
      assert.notInclude(error.message, "s3cret")
      assert.strictEqual(error.url, request.url)
    }))

  it.effect("refuses a wait condition in http Mode, which renders nothing to wait for", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["127.0.0.1"] })
      const error = yield* Effect.flip(checkRequest(waitingIn("http"), guard))
      assert.deepStrictEqual([error._tag, error.message], [
        "InvalidRequest",
        "A wait condition needs a Mode that renders the page, and http renders nothing: use auto, headless or headed"
      ])
      for (const mode of ["auto", "headless", "headed"]) yield* checkRequest(waitingIn(mode), guard)
    }))

  it.effect("refuses httpInAuto with a Mode other than auto, which alone chooses a Mode", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["127.0.0.1"] })
      for (const mode of ["http", "headless", "headed"]) {
        const error = yield* Effect.flip(checkRequest(localRequest({ mode, httpInAuto: true }), guard))
        assert.deepStrictEqual([error._tag, error.message], [
          "InvalidRequest",
          `httpInAuto lets auto read a page in http, and the request names ${mode}: leave it out, or use auto`
        ])
        yield* checkRequest(localRequest({ mode, httpInAuto: false }), guard)
      }
      yield* checkRequest(localRequest({ httpInAuto: true }), guard)
      assert.isFalse(localRequest({}).httpInAuto)
    }))
})

describe("autoModesFrom", () => {
  it("escalates up to headed where a headed Session's windows stay out of sight, and up to headless elsewhere", () => {
    assert.deepStrictEqual(autoModesFrom("http", true), ["http", "headless", "headed"])
    assert.deepStrictEqual(autoModesFrom("headless", true), ["headless", "headed"])
    assert.deepStrictEqual(autoModesFrom("headed", true), ["headed"])
    assert.deepStrictEqual(autoModesFrom("http", false), ["http", "headless"])
    assert.deepStrictEqual(autoModesFrom("headless", false), ["headless"])
    // A pin to headed is honored there too, alone.
    assert.deepStrictEqual(autoModesFrom("headed", false), ["headed"])
  })
})

describe("diagnosticRetryVerdictOf", () => {
  it("is the Verdict of a diagnosed page, and error for one that could not be loaded", () => {
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "blocked" })), "blocked")
    const failed = { type: "NavigationFailed" as const, message: "ERR_CONNECTION_RESET" }
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error: failed })), "error")
  })

  it("is none for the browser's failure, which a new Session meets instead, whatever the rules say", () => {
    const error = { type: "NavigationFailed" as const, message: "PAGE_CRASHED" }
    const exit = Exit.succeed({ verdict: "error" as const, error, browserFailure: "its renderer crashed" })
    assert.isUndefined(diagnosticRetryVerdictOf(exit))
  })

  it("is none for what ends a diagnosis: a file to download, the Engine's own failure", () => {
    for (
      const error of [
        { type: "InvalidRequest" as const, message: "ERR_ABORTED" },
        // A target whose set-up failed, which is not the browser's failure.
        { type: "NavigationFailed" as const, message: notSetUp(notSetUpFrame).reason },
        { type: "Internal" as const, message: "The browser did not answer in time" }
      ]
    ) {
      assert.isUndefined(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error })), error.message)
    }
    assert.isUndefined(diagnosticRetryVerdictOf(Exit.fail(new Internal({ message: "" }))))
  })
})

/** How a load that takes `ms` milliseconds, settling on `settled` in turn first, ends within one second. */
const endOf = (ms: number, ...settled: ReadonlyArray<Blocked | undefined>) =>
  Effect.gen(function*() {
    // The clock moves once the load has started, which it does a turn after the call.
    const started = yield* Deferred.make<void>()
    const fiber = yield* withinTimeLimit(
      1_000,
      yield* Effect.scope,
      (settle) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.forEach(settled, settle)),
          Effect.andThen(Effect.sleep(ms)),
          Effect.as("loaded")
        )
    ).pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(started)
    yield* TestClock.adjust(2_000)
    return yield* Fiber.join(fiber)
  })

/**
 * What a load that never ends, settling on `settled` first if given, fails
 * with within one second, an attempt having been stopped on `refusedWith`.
 */
const endedWith = (refusedWith: Refused | undefined, settled?: Blocked) =>
  Effect.gen(function*() {
    // The clock moves once the load has started, which it does a turn after the call.
    const started = yield* Deferred.make<void>()
    const fiber = yield* withinTimeLimit(
      1_000,
      yield* Effect.scope,
      (settle, _limit, _refuseAtLimit, refuse) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.sync(() => {
            if (refusedWith !== undefined) refuse(refusedWith)
          })),
          Effect.andThen(settled === undefined ? Effect.void : settle(settled)),
          Effect.andThen(Effect.never)
        )
    ).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(started)
    yield* TestClock.adjust(2_000)
    return yield* Fiber.join(fiber)
  })

describe("heldOrLost", () => {
  it.effect("ends a hold with the body past the bound it found, though the connection is then lost, and otherwise with the loss", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/big", maxBodyBytes: 1024 })
      const closed = new CdpConnectionClosed({ reason: "The browser closed the connection" })
      // A hold that finds the body, or not, and then waits on its failing, which the loss of the connection ends.
      const ended = (finds: boolean) =>
        Effect.gen(function*() {
          let found: Page.BodyTooLarge | undefined
          const lose = yield* Deferred.make<void>()
          const hold = Effect.sync(() => {
            if (finds) found = tooLarge
          }).pipe(Effect.andThen(Deferred.succeed(lose, undefined)), Effect.andThen(Effect.never))
          const lost = Deferred.await(lose).pipe(Effect.andThen(Effect.fail(closed)))
          return yield* Effect.result(heldOrLost(hold, lost, () => found))
        })
      // What it ends with, not the trace its failure's cause carries.
      assert.deepStrictEqual(yield* ended(true), Result.succeed(tooLarge))
      assert.deepStrictEqual(yield* ended(false), Result.fail(closed))
    }))
})

/**
 * A clock the test moves, whose timers wake only when the test says, so that
 * the time can pass a limit of `ms` while its timer still waits, as when the
 * Engine's thread holds it.
 */
const heldTimer = (ms: number) => {
  let now = 0n
  const wakes: Array<() => void> = []
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => Number(now / 1_000_000n),
    currentTimeMillis: Effect.sync(() => Number(now / 1_000_000n)),
    currentTimeNanosUnsafe: () => now,
    currentTimeNanos: Effect.sync(() => now),
    monotonicTimeNanosUnsafe: () => now,
    monotonicTimeNanos: Effect.sync(() => now),
    sleep: () =>
      Effect.callback<void>((resume) => {
        wakes.push(() => resume(Effect.void))
      })
  }
  return {
    clock,
    pass: () => {
      now = BigInt(ms) * 1_000_000n + 1_000_000n
    },
    wake: () => {
      for (const wake of wakes.splice(0)) wake()
    },
    waiting: Effect.suspend(function waiting(): Effect.Effect<void> {
      return wakes.length > 0 ? Effect.void : Effect.andThen(Effect.yieldNow, Effect.suspend(waiting))
    })
  }
}

describe("withinTimeLimit", () => {
  const refusal = { message: "refused", verdict: "captcha", status: 200, attempts: 2 } as const
  const refused = new Blocked(refusal)
  const withPage = new Blocked({ ...refusal, page: { url: "https://a.test/", markdown: "# Listings" } })

  it.effect("returns what the load gives in time, whatever it settled on", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* endOf(500, refused), Exit.succeed("loaded"))
    }))

  it.effect("fails with Timeout when the time runs out before the load settled on a block", () =>
    Effect.gen(function*() {
      const ended = yield* endOf(1_500)
      const error = Exit.isFailure(ended) ? Option.getOrUndefined(Exit.findErrorOption(ended)) : undefined
      assert.instanceOf(error, Timeout)
    }))

  it.effect("fails with the last block the load settled on when the time runs out after, as while its Sessions close", () =>
    Effect.gen(function*() {
      // The error each ends with, not the trace its failure's cause carries.
      assert.deepStrictEqual(Exit.findErrorOption(yield* endOf(1_500, refused)), Option.some(refused))
      assert.deepStrictEqual(Exit.findErrorOption(yield* endOf(1_500, refused, withPage)), Option.some(withPage))
    }))

  it.effect("fails with the size refusal an attempt was stopped on when the time runs out, settled or not", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/big?k=v", maxBodyBytes: 100 * 1024 * 1024 })
      // The refusal itself, which the Fetch's last step words as a refused page (`pageRefusalOf`).
      assert.strictEqual(yield* endedWith(tooLarge), tooLarge)
      assert.strictEqual((yield* endedWith(undefined))._tag, "Timeout")
      // A body past the bound ends the request, a block met before it too.
      assert.strictEqual(yield* endedWith(tooLarge, refused), tooLarge)
      assert.deepStrictEqual(yield* endedWith(undefined, refused), refused)
    }))

  it.effect("fails with the redirect a judge refused, which an attempt was stopped on, when the time runs out, settled or not", () =>
    Effect.gen(function*() {
      const refusedRedirect = new Page.RedirectRefused({
        url: "https://a.test/away",
        target: "https://b.test/out",
        requestId: "R1"
      })
      assert.strictEqual(yield* endedWith(refusedRedirect), refusedRedirect)
      assert.strictEqual(yield* endedWith(refusedRedirect, refused), refusedRedirect)
    }))

  it.effect("fails with a refusal an attempt was still being stopped on when the time runs out, settled on a block or not", () =>
    Effect.gen(function*() {
      const refusedRedirect = new Page.RedirectRefused({
        url: "https://a.test/away",
        target: "https://b.test/out",
        requestId: "R1"
      })
      for (const settled of [undefined, refused]) {
        const started = yield* Deferred.make<void>()
        const fiber = yield* withinTimeLimit(
          1_000,
          yield* Effect.scope,
          (settle, _limit, _refuseAtLimit, _refuse, stoppingAtLimit) =>
            settle(settled).pipe(
              Effect.andThen(stoppingAtLimit(() => refusedRedirect)),
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never)
            )
        ).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(started)
        yield* TestClock.adjust(2_000)
        assert.strictEqual(yield* Fiber.join(fiber), refusedRedirect, settled?._tag ?? "unsettled")
      }
    }))

  it.effect("fails with the size refusal an attempt was stopped on, though it settled on a block before", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/big", maxBodyBytes: 1024 })
      const owner = yield* Effect.scope
      const ended = (then: Effect.Effect<never, Page.BodyTooLarge | Internal>) =>
        withinTimeLimit(
          1_000,
          owner,
          (settle, _limit, _refuseAtLimit, refuse) =>
            settle(refused).pipe(Effect.andThen(Effect.sync(() => refuse(tooLarge))), Effect.andThen(then))
        ).pipe(Effect.flip)
      // The load's own refusal, or any other failure once the attempt was stopped on it.
      assert.deepStrictEqual(yield* ended(Effect.fail(tooLarge)), tooLarge)
      assert.strictEqual(yield* ended(Effect.fail(new Internal({ message: "after" }))), tooLarge)
    }))

  it.effect("fails with the block it settled on whatever the load then fails with, a defect included", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const failing = (after: Effect.Effect<never, Internal>, settleFirst: boolean) =>
        withinTimeLimit(
          1_000,
          owner,
          (settle) => (settleFirst ? settle(refused) : Effect.void).pipe(Effect.andThen(after))
        )
          // The error it ends with, not the trace its failure's cause carries.
          .pipe(Effect.flip)
      const internal = new Internal({ message: "The browser stopped answering" })
      assert.deepStrictEqual(yield* failing(Effect.fail(internal), true), refused)
      assert.deepStrictEqual(yield* failing(Effect.die(Object.create(null)), true), refused)
      // Before the load settled on a block, its failure is its own.
      assert.deepStrictEqual(yield* failing(Effect.fail(internal), false), internal)
      // A block of the load's own, as with its page, is the one it ends with.
      const ended = yield* withinTimeLimit(
        1_000,
        owner,
        (settle) => settle(refused).pipe(Effect.andThen(Effect.fail(withPage)))
      )
        .pipe(Effect.flip)
      assert.deepStrictEqual(ended, withPage)
    }))

  it.effect("keeps the answer its time gave once the time ran out, though a fiber the load left running then settles on a block or refuses a body", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/big", maxBodyBytes: 1024 })
      for (const settling of [true, false]) {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        // The line that says the time ran out releases a fiber the load started and left running, while the
        // load's own cleanup waits on the gate, before Effect stops that fiber.
        const releasing = Logger.make(() => {
          Deferred.doneUnsafe(release, Exit.void)
        })
        const owner = yield* Scope.make()
        const fiber = yield* withinTimeLimit(
          1_000,
          owner,
          (settle, _limit, _refuseAtLimit, refuse) =>
            Effect.forkChild(
              Deferred.await(release).pipe(
                Effect.andThen(settling ? settle(refused) : Effect.sync(() => refuse(tooLarge)))
              )
            ).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.await(gate))
            )
        ).pipe(Effect.flip, Effect.provide(Logger.layer([releasing])), Effect.forkChild)
        yield* Deferred.await(started)
        yield* TestClock.adjust(2_000)
        const error = yield* Fiber.join(fiber)
        assert.instanceOf(error, Timeout, `${settling}`)
        yield* Deferred.succeed(gate, undefined)
        yield* Scope.close(owner, Exit.void)
      }
    }))

  it.effect("keeps what the load settled on in time, though it settles, refuses or unsettles once the time has passed and before its timer fires", () =>
    Effect.gen(function*() {
      const tooLarge = new Page.BodyTooLarge({ url: "https://a.test/big", maxBodyBytes: 1024 })
      type Late = (
        settle: (blocked: Blocked | undefined) => Effect.Effect<void>,
        refuse: (refusal: Page.BodyTooLarge) => void
      ) => Effect.Effect<void>
      const endedWithLate = (inTime: Blocked | undefined, late: Late) =>
        Effect.gen(function*() {
          const { clock, pass, wake, waiting } = heldTimer(1_000)
          const started = yield* Deferred.make<void>()
          const passed = yield* Deferred.make<void>()
          const written = yield* Deferred.make<void>()
          const owner = yield* Scope.make()
          const fiber = yield* withinTimeLimit(
            1_000,
            owner,
            (settle, _limit, _refuseAtLimit, refuse) =>
              (inTime === undefined ? Effect.void : settle(inTime)).pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.andThen(Deferred.await(passed)),
                Effect.andThen(late(settle, refuse)),
                Effect.andThen(Deferred.succeed(written, undefined)),
                Effect.andThen(Effect.never)
              )
          ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
          yield* Deferred.await(started)
          yield* waiting
          // The limit passes while its timer waits, and the load goes on before the timer fires.
          pass()
          yield* Deferred.succeed(passed, undefined)
          // The timer wakes once the load has made its late write.
          yield* Deferred.await(written)
          wake()
          const error = yield* Fiber.join(fiber)
          yield* Scope.close(owner, Exit.void)
          return error
        })
      assert.instanceOf(yield* endedWithLate(undefined, (settle) => settle(refused)), Timeout)
      assert.instanceOf(
        yield* endedWithLate(undefined, (_settle, refuse) => Effect.sync(() => refuse(tooLarge))),
        Timeout
      )
      // A block settled on in time is kept, though the load then unsettles it, as an attempt that starts does.
      assert.deepStrictEqual(yield* endedWithLate(refused, (settle) => settle(undefined)), refused)
    }))

  it.effect("fails with Timeout though a Screenshot's image too long is kept once the time has passed, whether the timer or the load's end comes next", () =>
    Effect.gen(function*() {
      for (const next of ["timer", "end"] as const) {
        const { clock, pass, wake, waiting } = heldTimer(1_000)
        const started = yield* Deferred.make<void>()
        const passed = yield* Deferred.make<void>()
        const written = yield* Deferred.make<void>()
        const owner = yield* Scope.make()
        const fiber = yield* withinTimeLimit(
          1_000,
          owner,
          (_settle, limit, refuseAtLimit) => {
            // Kept as `withScreenshot` keeps it, with the page still at the revision its document was judged at.
            const kept = screenshotRefusal(() => 0, limit.isOver)
            return refuseAtLimit(kept.now).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(passed)),
              Effect.andThen(
                Effect.sync(() => kept.keep(new InvalidRequest({ message: "The Screenshot is too long" }), 0))
              ),
              Effect.andThen(Deferred.succeed(written, undefined)),
              Effect.andThen(next === "timer" ? Effect.never : Effect.fail(new Internal({ message: "after" })))
            )
          }
        ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
        yield* Deferred.await(started)
        yield* waiting
        // The limit passes while its timer waits, and the image too long comes before the timer fires.
        pass()
        yield* Deferred.succeed(passed, undefined)
        yield* Deferred.await(written)
        if (next === "timer") wake()
        const error = yield* Fiber.join(fiber)
        assert.instanceOf(error, Timeout, next)
        yield* Scope.close(owner, Exit.void)
      }
    }))

  it.effect("fails with Timeout when the load unsettled its block before the time ran out, as a new attempt does", () =>
    Effect.gen(function*() {
      const ended = yield* endOf(1_500, refused, undefined)
      const error = Exit.isFailure(ended) ? Option.getOrUndefined(Exit.findErrorOption(ended)) : undefined
      assert.instanceOf(error, Timeout)
    }))
})

describe("unreadRefusal", () => {
  it.effect("says why a refused page could not be read, leaving out a reader's account in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      // A reader's account, which a site's text can shape.
      const error = new Content.UnreadableContent({ reason: "unexpected night-trains in the page" })
      const reason = Effect.sync(() => unreadRefusal(error))
      assert.strictEqual(yield* reason, "it could not be read into its Formats: unexpected night-trains in the page")
      assert.strictEqual(
        yield* reason.pipe(Effect.provideService(UrlNaming.Current, UrlNaming.callerText("https://a.test"))),
        "it could not be read into its Formats"
      )
    }))
})

describe("dataOf", () => {
  const url = "https://a.test/event"
  const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)(url), formats: ["markdown"], timeoutMs: 3_000 })

  it("asks the browser what it drew until half of what reading and rendering keep is left of the Fetch's earlier end", () => {
    const startedAt = Monotonic.at(10_000)
    // 3 seconds keep 300 ms for reading and rendering, of which the ask ends with half left.
    assert.strictEqual(drawnRegionDeadline(request, startedAt, undefined), 12_850)
    assert.strictEqual(drawnRegionDeadline(request, startedAt, Monotonic.at(11_000)), 10_850)
    assert.strictEqual(drawnRegionDeadline(request, startedAt, Monotonic.at(20_000)), 12_850)
  })

  it.live("gives the page without the region, not Timeout, where the browser does not answer before a caller's earlier end", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const inspected = yield* content.inspect({ html: eventPage(), url }, { mode: "headless" })
      // A browser that drew the page but never says what it drew.
      const page = {
        url,
        status: 200,
        verdict: "ok" as const,
        inspected,
        drawing: { _tag: "Browser" as const, drawn: () => Effect.never },
        pdf: false
      }
      const startedAt = yield* Monotonic.now
      // The caller's end, as a Search gives a Fetch, a second in, well before the request's 3 seconds.
      const endsBy = Monotonic.after(startedAt, 1_000)
      const { data } = yield* withinTimeLimit(
        request.timeoutMs,
        yield* Effect.scope,
        () => dataOf(request, page, drawnRegionDeadline(request, startedAt, endsBy)),
        endsBy
      )
      // The pick, as before the region around the page's heading.
      assert.include(data.markdown ?? "", "Seat Map")
      assert.notInclude(data.markdown ?? "", "12 Pier Street, Fernvale")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})

describe("refusedPageOf", () => {
  const url = "https://a.test/listings"
  // Each page given as no browser drew it: these are tests of where the page goes, not of what a browser drew.
  const drawing = { _tag: "NoBrowser" } as const
  const html = "<!DOCTYPE html><title>Listings</title><h1>Listings</h1><p>Three rooms by the river.</p>"

  /** A refused page as an attempt judged it, read in this process, as with `contentWorkers: 0`. */
  const refused = Effect.gen(function*() {
    const content = yield* Content.Content
    const inspected = yield* content.inspect({ html, url }, { mode: "headless" })
    return { url, status: 200, verdict: "captcha" as const, inspected, drawing, rawHtml: html, pdf: false }
  })
  const request = new FetchRequest({
    url: Schema.decodeSync(HttpUrl)(url),
    formats: ["markdown"],
    blockedPage: true
  })

  it.effect("carries the page in the request's Formats when they are made by the cutoff", () =>
    Effect.gen(function*() {
      const { page } = yield* refusedPageOf(request, yield* refused, Monotonic.after(yield* Monotonic.now, 60_000))
      assert.include(page?.markdown ?? "", "Three rooms by the river.")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("leaves out a page whose cutoff has passed", () =>
    Effect.gen(function*() {
      const { page } = yield* refusedPageOf(request, yield* refused, Monotonic.after(yield* Monotonic.now, -1))
      assert.isUndefined(page)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("leaves out a page too deep to read into its Formats, and logs why", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // A refusal in http Mode whose <noscript> holds an element it never
      // closes: read for its Verdict, with scripting on, the <noscript> is
      // text, and the page nests within the bound; read again for its
      // Formats, with scripting off, its element holds the rest, one level
      // past the bound.
      const deep = `<!DOCTYPE html><title>Refused</title><noscript><div></noscript>${"<div>".repeat(maxPageDepth - 2)}`
      const inspected = yield* content.inspect({ html: deep, url }, { mode: "http" })
      const tooDeep = { url, status: 403, verdict: "blocked" as const, inspected, drawing, rawHtml: deep, pdf: false }
      const reasons: Array<unknown> = []
      const logger = Logger.make((options) => {
        reasons.push(options.fiber.getRef(References.CurrentLogAnnotations)["reason"])
      })
      const { page: carried } = yield* refusedPageOf(request, tooDeep, Monotonic.after(yield* Monotonic.now, 60_000))
        .pipe(
          Effect.provide(Logger.layer([logger]))
        )
      assert.isUndefined(carried)
      assert.deepStrictEqual(reasons, [
        `it could not be read into its Formats: it holds more than ${
          maxPageDepth.toLocaleString("en-US")
        } elements open inside one another`
      ])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect(
    "leaves out a page whose Formats are longer than one result holds, and logs why",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        // Links read against a long base: a short page whose links Format alone passes the bound a result's
        // Formats have.
        const long = `<!doctype html><head><base href="https://a.test/${"x".repeat(8_000)}/"></head><body>${
          Array.from({ length: 4_300 }, (_, index) => `<a href=${index.toString(36)}>`).join("")
        }</body>`
        const inspected = yield* content.inspect({ html: long, url }, { mode: "http" })
        const pastTheBound = {
          url,
          status: 403,
          verdict: "blocked" as const,
          inspected,
          drawing,
          rawHtml: long,
          pdf: false
        }
        const reasons: Array<unknown> = []
        const logger = Logger.make((options) => {
          reasons.push(options.fiber.getRef(References.CurrentLogAnnotations)["reason"])
        })
        // With the request's defaults, which ask for the refused page.
        const asked = new FetchRequest({ url: Schema.decodeSync(HttpUrl)(url), formats: ["links"] })
        const { page: carried } = yield* refusedPageOf(
          asked,
          pastTheBound,
          Monotonic.after(yield* Monotonic.now, 60_000)
        )
          .pipe(Effect.provide(Logger.layer([logger])))
        assert.isUndefined(carried)
        assert.deepStrictEqual(reasons, [
          "it could not be read into its Formats: its Formats are longer than one result holds (absoluteUrls passed the bound)"
        ])
      }).pipe(Effect.scoped, Effect.provide(Content.layer)),
    { timeout: 60_000 }
  )

  it.effect("asks the browser what it drew of the page until half of what reading and rendering keep before the cutoff, or a quarter before an earlier end", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const eventUrl = "https://a.test/event"
      const inspected = yield* content.inspect({ html: eventPage(), url: eventUrl }, { mode: "headless" })
      // The moments the page's drawing is asked by, as the render is given them.
      const asked: Array<number> = []
      const page = {
        url: eventUrl,
        status: 403,
        verdict: "blocked" as const,
        inspected,
        drawing: {
          _tag: "Browser" as const,
          drawn: (endsBy: Monotonic.Moment) => {
            asked.push(endsBy)
            return Effect.succeed(undefined)
          }
        },
        pdf: false
      }
      // 3 seconds keep 300 ms for reading and rendering: a refused page's Formats are made by 75 ms before the end,
      // and the ask ends 150 ms before that, 2,775 ms in, as it did before the Formats had that quarter.
      const timed = new FetchRequest({
        url: Schema.decodeSync(HttpUrl)(eventUrl),
        formats: ["markdown"],
        timeoutMs: 3_000
      })
      const startedAt = yield* Monotonic.now
      const renderBy = Monotonic.after(startedAt, 2_925)
      yield* refusedPageOf(timed, page, renderBy)
      const endsBy = Monotonic.after(startedAt, 1_000)
      yield* refusedPageOf(timed, page, renderBy, endsBy)
      assert.deepStrictEqual(asked, [renderBy - 150, endsBy - 75])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("carries no page of a response that was no page", () =>
    Effect.gen(function*() {
      const noPage = { ...(yield* refused), noPage: true as const }
      const { page } = yield* refusedPageOf(request, noPage, Monotonic.after(yield* Monotonic.now, 60_000))
      assert.isUndefined(page)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})

/**
 * Holds this thread for `ms` milliseconds, as a page read on the Engine's
 * thread does, and gives "made"; `began` records that it began.
 */
const holdingTheThread = (ms: number, began: { value: boolean }) =>
  Effect.sync(() => {
    began.value = true
    const until = Date.now() + ms
    while (Date.now() < until) {
      // Nothing else runs on this thread meanwhile, the deadline's timer included.
    }
    return "made"
  })

/** What `madeBy` gives of work that takes `ms` milliseconds, with a deadline one second away. */
const madeIn = (ms: number) =>
  Effect.gen(function*() {
    const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
    const fiber = yield* madeBy(deadline, Effect.sleep(ms).pipe(Effect.as("made"))).pipe(Effect.forkChild)
    yield* TestClock.adjust(2_000)
    return yield* Fiber.join(fiber)
  })

describe("heldOrNoTurn", () => {
  it.effect("weighs a hold by the time left the limits reported, though the wall clock stepped back since", () =>
    Effect.gen(function*() {
      // A hold reported with 30 seconds left, at a moment on the wall clock 30 seconds on; then the wall clock steps
      // an hour back before the hold is weighed. Measured against the wall clock, the hold would seem an hour and
      // 30 seconds long, past a caller's minute.
      const wallNow = yield* Clock.currentTimeMillis
      const error = new Politeness.NoTurnInTime({
        site: "shop.test",
        reason: "its errors or its Retry-After hold it",
        bySiteLimits: true,
        heldUntil: wallNow + 30_000,
        heldForMs: 30_000
      })
      const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://shop.test/") })
      const weighed = yield* Effect.flip(heldOrNoTurn(request, 60_000)(error)).pipe(
        Effect.provideService(Clock.Clock, withWallTime(yield* Clock.Clock, () => wallNow - hour))
      )
      assert.deepStrictEqual([weighed._tag, weighed._tag === "SiteHeld" ? weighed.heldUntil : 0], [
        "SiteHeld",
        wallNow + 30_000
      ])
      // A hold longer than the caller's wait is no turn in time.
      const longer = yield* Effect.flip(heldOrNoTurn(request, 29_999)(error))
      assert.strictEqual(longer._tag, "Timeout")
    }))
})

describe("madeBy", () => {
  it.effect("gives what is made by the deadline", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* madeIn(500), Option.some("made"))
    }))

  it.effect("gives none of work the deadline cuts off", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* madeIn(1_500), Option.none())
    }))

  it.effect("begins no work when no time is left", () =>
    Effect.gen(function*() {
      let began = false
      const made = yield* madeBy(
        yield* Monotonic.now,
        Effect.sync(() => {
          began = true
        })
      )
      assert.deepStrictEqual([made, began], [Option.none(), false])
    }))

  it.live("gives none of work that holds the thread past the deadline and ends before its timer fires", () =>
    Effect.gen(function*() {
      const began = { value: false }
      // A deadline far enough off that the work begins before it, however late this test runs.
      const made = yield* madeBy(Monotonic.after(yield* Monotonic.now, 200), holdingTheThread(400, began))
      assert.deepStrictEqual([made, began.value], [Option.none(), true])
    }))
})

/** A page's document as a stand-in snapshot gives it. */
const documentAt = (loaderId: string, loaded: boolean, networkQuiet: boolean) => ({ loaderId, loaded, networkQuiet })

/** A stand-in snapshot of a page that stays at its document `L1`, loaded and still busy. */
const busyAtFirst = () => Effect.succeed(documentAt("L1", true, false))

describe("pauseBeforeJudging", () => {
  it.effect("waits, after the pause, for a document the page went to meanwhile until it has loaded and gone quiet", () =>
    Effect.gen(function*() {
      let current = documentAt("L1", true, true)
      const snapshot = () => Effect.sync(() => current)
      // The pause, a second, at whose end the page has gone to another document, still loading.
      const pause = Effect.sleep("1 second").pipe(Effect.tap(() =>
        Effect.sync(() => {
          current = documentAt("L2", false, false)
        })
      ))
      const deadline = Monotonic.after(yield* Monotonic.now, 60_000)
      const pausing = yield* Effect.forkChild(pauseBeforeJudging(snapshot, pause, "L1", deadline))
      yield* TestClock.adjust("1 second")
      yield* TestClock.adjust("500 millis")
      assert.isUndefined(pausing.pollUnsafe())
      current = documentAt("L2", true, false)
      yield* TestClock.adjust("500 millis")
      // Loaded, its network not yet quiet: still waited for.
      assert.isUndefined(pausing.pollUnsafe())
      current = documentAt("L2", true, true)
      yield* TestClock.adjust("500 millis")
      assert.isTrue(yield* Fiber.join(pausing))
    }))

  it.effect("waits for a document the page went to before the pause began, compared with the navigation's own document", () =>
    Effect.gen(function*() {
      // The navigation ended on L1; as the pause begins, the page is already on L2, loaded, its network still busy.
      let current = documentAt("L2", true, false)
      const snapshot = () => Effect.sync(() => current)
      const deadline = Monotonic.after(yield* Monotonic.now, 60_000)
      const pausing = yield* Effect.forkChild(pauseBeforeJudging(snapshot, Effect.sleep("1 second"), "L1", deadline))
      yield* TestClock.adjust("1 second")
      yield* TestClock.adjust("500 millis")
      assert.isUndefined(pausing.pollUnsafe())
      current = documentAt("L2", true, true)
      yield* TestClock.adjust("500 millis")
      assert.isTrue(yield* Fiber.join(pausing))
    }))

  it.effect("takes the page back on the navigation's own document as it is", () =>
    Effect.gen(function*() {
      // As the pause ends the page is on L2, still loading; during the wait for it, the page goes back to L1, as from
      // the back-forward cache, its network busy: L1 is taken as it is, as the navigation left it.
      let current = documentAt("L1", true, true)
      const snapshot = () => Effect.sync(() => current)
      const pause = Effect.sleep("1 second").pipe(Effect.tap(() =>
        Effect.sync(() => {
          current = documentAt("L2", false, false)
        })
      ))
      const deadline = Monotonic.after(yield* Monotonic.now, 60_000)
      const pausing = yield* Effect.forkChild(pauseBeforeJudging(snapshot, pause, "L1", deadline))
      yield* TestClock.adjust("1 second")
      yield* TestClock.adjust("200 millis")
      assert.isUndefined(pausing.pollUnsafe())
      current = documentAt("L1", true, false)
      yield* TestClock.adjust("200 millis")
      // Ended already, so that a rule that waits on fails here rather than at the runner's timeout.
      assert.isDefined(pausing.pollUnsafe())
      assert.isTrue(yield* Fiber.join(pausing))
    }))

  it.effect("goes on at once after the pause on the navigation's own document, and gives false for a pause cut short", () =>
    Effect.gen(function*() {
      // A page whose network has not gone quiet since: the navigation's own document is not waited for again.
      const snapshot = busyAtFirst
      const deadline = Monotonic.after(yield* Monotonic.now, 60_000)
      const pausing = yield* Effect.forkChild(pauseBeforeJudging(snapshot, Effect.sleep("1 second"), "L1", deadline))
      yield* TestClock.adjust("1 second")
      assert.isDefined(pausing.pollUnsafe())
      assert.isTrue(yield* Fiber.join(pausing))
      // A pause the deadline cuts short.
      const short = yield* Effect.forkChild(
        pauseBeforeJudging(snapshot, Effect.sleep("1 second"), "L1", Monotonic.after(yield* Monotonic.now, 300))
      )
      yield* TestClock.adjust("1 second")
      assert.isFalse(yield* Fiber.join(short))
    }))
})

/** A judged read of the document `L1`, its Verdict `verdict`. */
const judgedL1 = (verdict: string) => ({ verdict, navigation: { loaderId: "L1" } })

describe("pauseCreditedTo", () => {
  it("credits the pause before the first judgement to that document only when its Verdict lets the actions run", () => {
    assert.deepStrictEqual(
      [
        pauseCreditedTo(true, judgedL1("ok")),
        // A block's document takes no credit, so that one the Retry Rules' wait clears takes its own pause, even
        // restored under the block's own loader, as from the back-forward cache.
        pauseCreditedTo(true, judgedL1("blocked")),
        pauseCreditedTo(true, judgedL1("captcha")),
        pauseCreditedTo(false, judgedL1("ok"))
      ],
      ["L1", undefined, undefined, undefined]
    )
  })
})

/** A complete read's wait, given by `decided`, and whether it was abandoned. */
const waitOf = <A>(decided: Effect.Effect<A | undefined>) => {
  let abandoned = false
  return {
    wait: {
      decided,
      abandon: Effect.sync(() => {
        abandoned = true
      })
    },
    abandoned: () => abandoned
  }
}

describe("firstRead", () => {
  it.effect("gives the browser's read when it ends first, and abandons the complete read still being decided", () =>
    Effect.gen(function*() {
      const browserEnds = yield* Deferred.make<string>()
      const decision = yield* Deferred.make<string | undefined>()
      const { abandoned, wait } = waitOf(Deferred.await(decision))
      const first = yield* Effect.forkChild(firstRead(Deferred.await(browserEnds), wait))
      yield* Deferred.succeed(browserEnds, "browser")
      assert.deepStrictEqual(yield* Fiber.join(first), { _tag: "Browser", read: "browser" })
      assert.isTrue(abandoned())
      // The decision is left to end by itself, its wait alone stopped.
      assert.isFalse(yield* Deferred.isDone(decision))
    }))

  it.effect("gives a complete read decided first, and stops the browser's read", () =>
    Effect.gen(function*() {
      let stopped = false
      const browserRead = Effect.never.pipe(Effect.onInterrupt(() =>
        Effect.sync(() => {
          stopped = true
        })
      ))
      const decision = yield* Deferred.make<string | undefined>()
      const { abandoned, wait } = waitOf(Deferred.await(decision))
      const first = yield* Effect.forkChild(firstRead(browserRead, wait))
      yield* Deferred.succeed(decision, "complete")
      assert.deepStrictEqual(yield* Fiber.join(first), { _tag: "Complete", read: "complete" })
      assert.deepStrictEqual([stopped, abandoned()], [true, false])
    }))

  it.effect("waits for the browser's read when the decision gives no complete read, and when the browser fails", () =>
    Effect.gen(function*() {
      const browserEnds = yield* Deferred.make<string, CdpTargetGone>()
      const none = waitOf(Effect.succeed(undefined))
      const first = yield* Effect.forkChild(firstRead(Deferred.await(browserEnds), none.wait))
      yield* Deferred.succeed(browserEnds, "browser")
      assert.deepStrictEqual(yield* Fiber.join(first), { _tag: "Browser", read: "browser" })
      assert.isTrue(none.abandoned())
      const failing = waitOf(Effect.never)
      const failed = yield* Effect.exit(
        firstRead(Effect.fail(new CdpTargetGone({ method: "Page.navigate" })), failing.wait)
      )
      assert.isTrue(Exit.isFailure(failed))
      assert.isTrue(failing.abandoned())
    }))
})

const landing = "https://www.orchard.example/landing"

/** Whether the page still shows the document `L1` at `landing` when its snapshot reads `seen` (`stillShown`). */
const shownAsL1 = (seen: { readonly loaderId?: string; readonly url?: string; readonly navigating: boolean }) =>
  stillShown(() => Effect.succeed({ url: landing, ...seen }), "L1", landing)

describe("stillShown", () => {
  it.effect("says the page still shows a document only at its loader and address, with no navigation under way", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        [
          yield* shownAsL1({ loaderId: "L1", navigating: false }),
          // On its way to another document, as a script that replaces the page takes it.
          yield* shownAsL1({ loaderId: "L1", navigating: true }),
          // Gone on to another.
          yield* shownAsL1({ loaderId: "L2", navigating: false }),
          yield* shownAsL1({ navigating: false }),
          // Moved within the document, as `history.replaceState` moves it.
          yield* shownAsL1({ loaderId: "L1", url: "https://www.orchard.example/products/42/", navigating: false })
        ],
        [true, false, false, false, false]
      )
      // A read that fails, as of a page that has gone.
      assert.isFalse(
        yield* stillShown(() => Effect.fail(new CdpTargetGone({ method: "DOM.getDocument" })), "L1", landing)
      )
    }))

  it.effect("says it does not when the browser holds the read, as a navigation to another document does", () =>
    Effect.gen(function*() {
      const checked = yield* Effect.forkChild(stillShown(() => Effect.never, "L1", landing))
      yield* TestClock.adjust("1 second")
      assert.isFalse(yield* Fiber.join(checked))
    }))
})

describe("decidedUnlessAbandoned", () => {
  it.effect("lets a decision under way end once what it waits for has come, abandoned or not", () =>
    Effect.gen(function*() {
      const arrival = yield* Deferred.make<string>()
      const abandoned = yield* Deferred.make<void>()
      const stepEnds = yield* Deferred.make<void>()
      let cutShort = false
      const decision = yield* Effect.forkChild(decidedUnlessAbandoned(
        Deferred.await(arrival),
        Deferred.await(abandoned),
        (arrived) =>
          Deferred.await(stepEnds).pipe(
            Effect.as(`${arrived}, decided`),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cutShort = true
              })
            )
          )
      ))
      yield* Deferred.succeed(arrival, "body")
      yield* Effect.yieldNow
      // Abandoned while its step runs, as a Content call would.
      yield* Deferred.succeed(abandoned, undefined)
      yield* Effect.yieldNow
      yield* Deferred.succeed(stepEnds, undefined)
      assert.strictEqual(yield* Fiber.join(decision), "body, decided")
      assert.isFalse(cutShort)
    }))

  it.effect("gives none, and stops waiting, when abandoned before what it waits for has come", () =>
    Effect.gen(function*() {
      const abandoned = yield* Deferred.make<void>()
      let decided = false
      const decision = yield* Effect.forkChild(
        decidedUnlessAbandoned(Effect.never, Deferred.await(abandoned), () =>
          Effect.sync(() => {
            decided = true
            return "decided"
          }))
      )
      yield* Deferred.succeed(abandoned, undefined)
      assert.isUndefined(yield* Fiber.join(decision))
      assert.isFalse(decided)
    }))
})

/** `learnedOnce` with a `learn` that keeps each end it learns. */
const learning = () => {
  const learned: Array<Exit.Exit<string>> = []
  return {
    learned,
    once: learnedOnce((exit: Exit.Exit<string>) =>
      Effect.sync(() => {
        learned.push(exit)
      })
    )
  }
}

describe("learnedOnce", () => {
  it.effect("learns the first end given, once, an end that is interruption alone telling nothing", () =>
    Effect.gen(function*() {
      const { learned, once } = learning()
      yield* once.learn(Exit.interrupt(1))
      yield* once.learn(Exit.succeed("browser"))
      yield* once.learn(Exit.succeed("again"))
      assert.deepStrictEqual(learned, [Exit.succeed("browser")])
    }))

  it.effect("keeps an end given while the reads race, and learns the read the race picked", () =>
    Effect.gen(function*() {
      // The browser's read ends while the race is open, and the race then gives the complete read.
      const served = learning()
      yield* served.once.racing
      yield* served.once.learn(Exit.succeed("browser"))
      assert.deepStrictEqual(served.learned, [])
      yield* served.once.picked(Exit.succeed("complete"))
      assert.deepStrictEqual(served.learned, [Exit.succeed("complete")])
      // The race gives the browser's read, whose end was kept.
      const browser = learning()
      yield* browser.once.racing
      yield* browser.once.learn(Exit.succeed("browser"))
      yield* browser.once.picked()
      assert.deepStrictEqual(browser.learned, [Exit.succeed("browser")])
    }))

  it.effect("learns any end given once the caller's input has begun as the page's end before it, an interruption too", () =>
    Effect.gen(function*() {
      const learned: Array<Exit.Exit<string>> = []
      let beforeInput: string | undefined
      const once = learnedOnce(
        (exit: Exit.Exit<string>) =>
          Effect.sync(() => {
            learned.push(exit)
          }),
        () => beforeInput
      )
      beforeInput = "ok before input"
      // The attempt stopped after its actions began, as a cancelled Fetch is.
      yield* once.learn(Exit.interrupt(1))
      assert.deepStrictEqual(learned, [Exit.succeed("ok before input")])
    }))
})

/** A page long enough that a Content pool reads it in a worker. */
const workerPage = {
  html: `<html><head><title>Rivers</title></head><body><article>${
    `<p>${"The river ran under old stone bridges. ".repeat(40)}</p>`.repeat(40)
  }</article></body></html>`,
  url: "https://example.com/rivers"
}

/** The message Content logs when a read cut short ends its worker. */
const workerEnded = "A page's reading was cut short, so its worker is ended and starts again"

/** Runs `test` on a Content pool of one worker, with the messages logged meanwhile. */
const onOneWorker = <A, E>(
  test: (logged: ReadonlyArray<unknown>) => Effect.Effect<A, E, Content.Content | Scope.Scope>
) => {
  const logged: Array<unknown> = []
  const logger = Logger.make((options) => {
    logged.push(options.message)
  })
  return test(logged).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(Content.layerWorkers({ size: 1, smallPage: 0 }), Logger.layer([logger])))
  )
}

describe("makeContentTurn", () => {
  it.live(
    "serves a complete read once the browser's Content call under way has ended, and stops the browser's read outside it",
    () =>
      onOneWorker((logged) =>
        Effect.gen(function*() {
          const content = yield* Content.Content
          const turn = yield* makeContentTurn()
          const checked = yield* Deferred.make<void>()
          const browserCalling = yield* Deferred.make<void>()
          let browserCallEnded = false
          // The complete read's check, a Content call; then it is served, the page found still shown once the
          // browser's read is in its next Content call.
          const decision = Effect.gen(function*() {
            yield* turn.step(() => true, Effect.scoped(content.inspect(workerPage, { mode: "http" })))
            yield* Deferred.succeed(checked, undefined)
            const whether = yield* turn.serve(() => true, Effect.as(Deferred.await(browserCalling), true))
            return whether === "served" ? "complete" : undefined
          })
          // The browser's read, which goes on after its Content call, as a page still settling does.
          const browserRead = Effect.gen(function*() {
            yield* Deferred.await(checked)
            yield* turn.browser(Effect.scoped(Effect.gen(function*() {
              yield* Deferred.succeed(browserCalling, undefined)
              yield* content.inspect(workerPage, { mode: "headless" })
              browserCallEnded = true
            })))
            return yield* Effect.never
          })
          const first = yield* firstRead(browserRead, { decided: Effect.orDie(decision), abandon: Effect.void })
          assert.deepStrictEqual(first, { _tag: "Complete", read: "complete" })
          assert.isTrue(browserCallEnded)
          // The worker, never cut short, reads on.
          assert.notInclude(logged, workerEnded)
          yield* Effect.scoped(content.inspect(workerPage, { mode: "headless" }))
        })
      ),
    60_000
  )

  it.live("asks whether the page still shows its document outside the turn, the browser's calls going on meanwhile", () =>
    Effect.gen(function*() {
      const turn = yield* makeContentTurn()
      const pageShown = yield* Deferred.make<boolean>()
      const serving = yield* Effect.forkChild(turn.serve(() => true, Deferred.await(pageShown)), {
        startImmediately: true
      })
      const call = yield* turn.browser(Effect.succeed("read")).pipe(Effect.timeoutOption("1 second"))
      assert.deepStrictEqual(call, Option.some("read"))
      yield* Deferred.succeed(pageShown, true)
      assert.strictEqual(yield* Fiber.join(serving), "served")
      // Not served when the page has gone on, nor once the read is no longer wanted, nor while something it waits for
      // is pending as it would be served.
      const other = yield* makeContentTurn()
      assert.deepStrictEqual(
        [
          yield* other.serve(() => true, Effect.succeed(false)),
          yield* other.serve(() => false, Effect.succeed(true)),
          yield* other.serve(() => true, Effect.succeed(true), () => false)
        ],
        ["replaced", "abandoned", "pending"]
      )
      // None of which stops the browser's read.
      assert.strictEqual(yield* other.browser(Effect.succeed("read")), "read")
    }))

  it.live(
    "takes no step of a complete read abandoned, as the browser's read is returned, while the step waits for its turn",
    () =>
      onOneWorker((logged) =>
        Effect.gen(function*() {
          const content = yield* Content.Content
          const turn = yield* makeContentTurn()
          const browserCalling = yield* Deferred.make<void>()
          const browserCallEnds = yield* Deferred.make<void>()
          let abandoned = false
          let stepBegan = false
          // The browser's read is in a Content call as the complete read asks for its next step.
          const browserCall = yield* Effect.forkChild(turn.browser(Effect.scoped(Effect.gen(function*() {
            yield* Deferred.succeed(browserCalling, undefined)
            yield* content.inspect(workerPage, { mode: "headless" })
            yield* Deferred.await(browserCallEnds)
          }))))
          yield* Deferred.await(browserCalling)
          const step = yield* Effect.forkChild(
            turn.step(
              () => !abandoned,
              Effect.scoped(Effect.andThen(
                Effect.sync(() => {
                  stepBegan = true
                }),
                content.inspect(workerPage, { mode: "http" })
              ))
            ),
            { startImmediately: true }
          )
          // The browser's read is returned, which abandons the complete read, while its step waits for its turn.
          abandoned = true
          yield* Deferred.succeed(browserCallEnds, undefined)
          yield* Fiber.join(browserCall)
          assert.isTrue(Option.isNone(yield* Fiber.join(step)))
          assert.isFalse(stepBegan)
          assert.notInclude(logged, workerEnded)
        })
      ),
    60_000
  )
})
