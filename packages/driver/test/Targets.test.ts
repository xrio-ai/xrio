// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, Option, Queue, References, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Connection from "../src/Connection.ts"
import { CdpProtocolError } from "../src/Errors.ts"
import * as Page from "../src/Page.ts"
import * as Targets from "../src/Targets.ts"
import {
  type Answer,
  attach,
  type FakeBrowser,
  makeFakeBrowser,
  marker,
  nextAtOnce,
  type SentCommand,
  targetInfo
} from "./FakeBrowser.ts"
import { hour, steppableWallClock } from "./SteppableClock.ts"

/** The next `count` commands, each as its channel, method and parameters. */
const nextCommands = (browser: FakeBrowser, count: number) =>
  Effect.map(
    Effect.replicateEffect(browser.nextSent, count),
    (commands) => commands.map((command) => [command.sessionId, command.method, command.params])
  )

/**
 * A fake browser that never answers a close, whose pages go only when the
 * test reports them gone, and a connection to it.
 */
const closesNothing = Effect.gen(function*() {
  const browser = yield* makeFakeBrowser((command) =>
    command.method === "Target.closeTarget" ? undefined : { result: {} }
  )
  const connection = yield* Connection.make(browser.transport)
  return { browser, connection }
})

/** Lets every fiber that can run take its turns, as the module's do once an event arrives. */
const settle = Effect.gen(function*() {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

/** Whether the parameters of `Target.setAutoAttach` turn it on. */
const autoAttaches = (params: unknown) =>
  typeof params === "object" && params !== null && "autoAttach" in params && params.autoAttach === true

/** Targets on a fake browser that answers every command as `answer` does, by default with success. */
const setUp = (answer: (command: SentCommand) => Answer = () => ({ result: {} })) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser(answer)
    const connection = yield* Connection.make(browser.transport)
    const targets = yield* Targets.make(connection)
    const follow = (id: string, follower?: Targets.Follower) => targets.follow({ id, connection }, follower)
    return { browser, connection, follow }
  })

/**
 * A follower that records what it hears, in order, each as what happened and
 * the target's id, and waits `until` it has heard so many in all: it hears of
 * navigations and detachments in fibers of their own.
 */
const recorder = Effect.gen(function*() {
  const heard: Array<string> = []
  const told = yield* Queue.unbounded<void>()
  const record = (what: string) => Effect.andThen(Effect.sync(() => heard.push(what)), Queue.offer(told, undefined))
  const follower: Targets.Follower = {
    setUp: (attached) => record(`set up ${attached.targetId}`),
    navigated: (attached) => record(`navigated ${attached.targetId}`),
    detached: (attached) => record(`detached ${attached.targetId}`)
  }
  const until = (count: number) =>
    Effect.gen(function*() {
      while (heard.length < count) yield* Queue.take(told)
    })
  return { heard, follower, until }
})

/** Each target as its id, type, parent and opener, for comparison. */
const described = (targets: ReadonlyArray<Targets.Target>) =>
  targets.map(({ openerId, parentId, targetId, type }) => ({ targetId, type, parentId, openerId }))

const following = [
  [undefined, "Target.setDiscoverTargets", {
    discover: true,
    filter: [{ type: "page" }, { type: "iframe" }, { exclude: true }]
  }],
  [undefined, "Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "page" }, { exclude: true }]
  }]
]

// What the module sends when its scope closes.
const turnedOff = [
  [undefined, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
  [undefined, "Target.setDiscoverTargets", { discover: false }]
]

const childFollowing = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "service_worker", exclude: true }, {}]
}

/**
 * Navigates a followed target of each type, one that may be of any, and one
 * whose type was checked. Never called: the type check, which `pnpm check`
 * runs, is the test, since only a target typed as a page's by hand is a page.
 */
const navigateEach = (
  target: Targets.Target,
  worker: Targets.Target & { readonly type: "worker" },
  frame: Targets.Target & { readonly type: "iframe" },
  page: Targets.Target & { readonly type: "page" }
) => {
  const url = "https://a.test/"
  const options: Page.NavigateOptions = { maxWait: "1 second" }
  return [
    // @ts-expect-error A target that may be a frame's or a worker's is no page, so it cannot be navigated.
    Page.navigate(target, url, options),
    // @ts-expect-error Nor can a worker's.
    Page.navigate(worker, url, options),
    // @ts-expect-error Nor a frame's.
    Page.navigate(frame, url, options),
    // @ts-expect-error Nor one whose type was checked: a check of `type` does not narrow one interface.
    target.type === "page" ? Page.navigate(target, url, options) : Effect.void,
    Page.navigate(page, url, options)
  ]
}

describe("Targets", () => {
  it("tells pages and other targets apart in the types", () => {
    assert.isFunction(navigateEach)
  })

  it.effect("sends nothing until a BrowserContext is followed, then turns the browser's following on once", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      yield* marker(connection)
      yield* follow("C1")
      yield* follow("C2")
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 4), [
        [undefined, "Browser.getVersion", {}],
        ...following,
        [undefined, "Browser.getVersion", {}]
      ])
    }))

  it.effect("follows a held page's frames and runs every set-up at once, lets it run once all end, and stays attached", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const slow = yield* Deferred.make<void>()
      yield* follow("C1", {
        setUp: (page) => Effect.andThen(Deferred.await(slow), Effect.ignore(page.send("Page.enable")))
      })
      const followed = yield* follow("C1", { setUp: (page) => Effect.ignore(page.send("Network.enable")) })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), ["S1 Network.enable", "S1 Target.setAutoAttach"])
      // Held, and not yet among the BrowserContext's targets, while a set-up runs.
      assert.deepStrictEqual(yield* followed.targets, [])
      yield* Deferred.succeed(slow, undefined)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S1", "Page.enable", {}],
        ["S1", "Runtime.runIfWaitingForDebugger", {}]
      ])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      assert.deepStrictEqual(described(yield* followed.targets), [
        { targetId: "P1", type: "page", parentId: undefined, openerId: undefined }
      ])
    }))

  it.effect("follows the frames, dedicated workers and pop-ups a page starts, and what they start", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const { follower, heard } = yield* recorder
      const followed = yield* follow("C1", follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Target.setAutoAttach", childFollowing],
        ["S2", "Runtime.runIfWaitingForDebugger", {}]
      ])
      // A frame's own frames and workers come on its channel, and a worker's own workers on its.
      yield* attach(browser, "S2", "S3", targetInfo("F2", "iframe"))
      yield* nextCommands(browser, 2)
      yield* attach(browser, "S2", "W1", targetInfo("W1", "worker"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["W1", "Target.setAutoAttach", childFollowing],
        ["W1", "Runtime.runIfWaitingForDebugger", {}]
      ])
      yield* attach(browser, "W1", "W2", targetInfo("W2", "worker"))
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S4", targetInfo("P2", "page", "C1", "", "P1"))
      yield* nextCommands(browser, 2)
      assert.deepStrictEqual(heard, ["set up P1", "set up F1", "set up F2", "set up W1", "set up W2", "set up P2"])
      assert.deepStrictEqual(described(yield* followed.targets), [
        { targetId: "P1", type: "page", parentId: undefined, openerId: undefined },
        { targetId: "F1", type: "iframe", parentId: "P1", openerId: undefined },
        { targetId: "F2", type: "iframe", parentId: "F1", openerId: undefined },
        { targetId: "W1", type: "worker", parentId: "F1", openerId: undefined },
        { targetId: "W2", type: "worker", parentId: "W1", openerId: undefined },
        { targetId: "P2", type: "page", parentId: undefined, openerId: "P1" }
      ])
    }))

  it.effect("lets run and detaches what it does not follow: other workers, and another BrowserContext's page", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const { follower, heard } = yield* recorder
      yield* follow("C1", follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      // Should the browser hold a shared worker for it.
      yield* attach(browser, "S1", "W1", targetInfo("W1", "shared_worker"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["W1", "Runtime.runIfWaitingForDebugger", {}],
        ["S1", "Target.detachFromTarget", { sessionId: "W1" }]
      ])
      // Or a service worker: one that DevTools stays attached to never idles out.
      yield* attach(browser, undefined, "W2", targetInfo("W2", "service_worker"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["W2", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "W2" }]
      ])
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page", "C2"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S2" }]
      ])
      assert.deepStrictEqual(heard, ["set up P1"])
    }))

  it.effect("leaves alone what the browser does not hold for it, and what another channel attached below a page", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const { follower, heard } = yield* recorder
      const followed = yield* follow("C1", follower)
      yield* nextCommands(browser, 2)
      // A page attached otherwise, as `Page.open` does, which the browser does not hold.
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"), false)
      // A frame attached by the auto-attach of a channel not this module's, such as `Page.open`'s.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S2" }, "S1")
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      assert.deepStrictEqual(heard, [])
      assert.deepStrictEqual(yield* followed.targets, [])
    }))

  it.effect("tells its followers of a target's navigations and its detachment, and of those of what it started", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const { follower, heard, until } = yield* recorder
      const followed = yield* follow("C1", follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page", "C1", "about:blank"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* attach(browser, "S1", "W1", targetInfo("W1", "worker"))
      yield* nextCommands(browser, 6)
      // The frame's first URL, then a change of its title alone: no navigation.
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: targetInfo("F1", "iframe", "C1", "http://a.test/")
      })
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: { ...targetInfo("F1", "iframe", "C1", "http://a.test/"), title: "A" }
      })
      yield* browser.emit("Target.targetInfoChanged", { targetInfo: targetInfo("P1", "page", "C1", "http://b.test/") })
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: targetInfo("F1", "iframe", "C1", "http://a.test/2")
      })
      // The page's frames and workers go with it.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* until(8)
      assert.deepStrictEqual(heard.slice(0, 5), [
        "set up P1",
        "set up F1",
        "set up W1",
        "navigated P1",
        "navigated F1"
      ])
      assert.deepStrictEqual(heard.slice(5).toSorted(), ["detached F1", "detached P1", "detached W1"])
      assert.deepStrictEqual(yield* followed.targets, [])
    }))

  it.effect("tells of a detachment only once the target's set-up has ended", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const slow = yield* Deferred.make<void>()
      const { follower, heard, until } = yield* recorder
      yield* follow("C1", {
        ...follower,
        setUp: (page) => Effect.andThen(Deferred.await(slow), follower.setUp?.(page) ?? Effect.void)
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 1)
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* marker(connection)
      yield* nextCommands(browser, 1)
      assert.deepStrictEqual(heard, [])
      yield* Deferred.succeed(slow, undefined)
      yield* until(2)
      assert.deepStrictEqual(heard, ["set up P1", "detached P1"])
    }))

  it.effect("tells each follower of a target's events one after another, its detachment last", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const first = yield* recorder
      const second = yield* recorder
      const hearing = yield* Deferred.make<void>()
      const slow = yield* Deferred.make<void>()
      // The first follower takes long to hear of a navigation.
      yield* follow("C1", {
        ...first.follower,
        navigated: (page) =>
          Deferred.succeed(hearing, undefined).pipe(
            Effect.andThen(Deferred.await(slow)),
            Effect.andThen(first.follower.navigated?.(page) ?? Effect.void)
          )
      })
      const followed = yield* follow("C1", second.follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page", "C1", "about:blank"))
      yield* nextCommands(browser, 2)
      yield* browser.emit("Target.targetInfoChanged", { targetInfo: targetInfo("P1", "page", "C1", "http://a.test/") })
      yield* Deferred.await(hearing)
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      // The module has taken the detachment in once the target is gone, and
      // a round trip later would have told of it, were it not waiting.
      while ((yield* followed.targets).length > 0) yield* Effect.yieldNow
      yield* marker(connection)
      yield* nextCommands(browser, 1)
      // Read, then let the first follower go before checking, so that a failure ends the test.
      const meanwhile = [...second.heard]
      yield* Deferred.succeed(slow, undefined)
      yield* second.until(3)
      assert.deepStrictEqual(meanwhile, ["set up P1"])
      assert.deepStrictEqual(first.heard, ["set up P1", "navigated P1", "detached P1"])
      assert.deepStrictEqual(second.heard, ["set up P1", "navigated P1", "detached P1"])
    }))

  it.effect("tells a follower only of the targets it set up, and none that dies cuts another short", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const first = yield* recorder
      const later = yield* recorder
      yield* follow("C1", { ...first.follower, navigated: () => Effect.die("A defect") })
      const second = yield* recorder
      yield* follow("C1", second.follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page", "C1", "about:blank"))
      yield* nextCommands(browser, 2)
      // Followed after the page attached: it hears nothing of the page.
      yield* follow("C1", later.follower)
      yield* browser.emit("Target.targetInfoChanged", { targetInfo: targetInfo("P1", "page", "C1", "http://a.test/") })
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* second.until(3)
      yield* first.until(2)
      assert.deepStrictEqual(first.heard, ["set up P1", "detached P1"])
      assert.deepStrictEqual(second.heard, ["set up P1", "navigated P1", "detached P1"])
      assert.deepStrictEqual(later.heard, [])
    }))

  it.effect("follows a BrowserContext followed twice until both scopes close, setting each target up for each", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const first = yield* recorder
      const second = yield* recorder
      const scope = yield* Scope.make()
      yield* Scope.provide(follow("C1", first.follower), scope)
      yield* follow("C1", second.follower)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S2 Runtime.runIfWaitingForDebugger",
        "S2 Target.setAutoAttach"
      ])
      assert.deepStrictEqual(first.heard, ["set up P1"])
      assert.deepStrictEqual(second.heard, ["set up P1", "set up P2"])
    }))

  it.effect("closes the page of a target whose set-up fails while it is there, and fails the following, never letting it run", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const followed = yield* follow("C1", {
        setUp: (target) => target.type === "iframe" ? Effect.die("A defect") : Effect.void
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Target.setAutoAttach", childFollowing],
        [undefined, "Target.closeTarget", { targetId: "P1" }]
      ])
      const error = yield* Effect.flip(followed.failed)
      assert.deepStrictEqual(
        [error._tag, error.targetId, error.targetType, error.pageId, error.message],
        [
          "TargetNotSetUp",
          "F1",
          "iframe",
          "P1",
          "Setting up the page's frame failed, so the page is closed rather than run"
        ]
      )
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("closes the page of a target whose set-up fails at once, though another set-up's cleanup stalls", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId === "S2"
          ? { error: { code: -32000, message: "Refused" } }
          : { result: {} }
      )
      const gate = yield* Deferred.make<void>()
      // A set-up that never ends, whose cleanup, which its interruption runs, waits for the test.
      const followed = yield* follow("C1", {
        setUp: (target) =>
          target.type === "iframe" ? Effect.never.pipe(Effect.ensuring(Deferred.await(gate))) : Effect.void
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Target.setAutoAttach", childFollowing],
        [undefined, "Target.closeTarget", { targetId: "P1" }]
      ])
      assert.strictEqual((yield* Effect.flip(followed.failed)).targetId, "F1")
      yield* Deferred.succeed(gate, undefined)
    }))

  it.effect("closes the page of a target whose set-up fails, and fails the following, though the line saying so fails", () =>
    Effect.gen(function*() {
      // A logger that throws on that line alone.
      const logger = Logger.make((options) => {
        if (String(options.message).includes("so the page is closed")) throw new Error("The log is full")
      })
      yield* Effect.gen(function*() {
        const { browser, connection, follow } = yield* setUp()
        const followed = yield* follow("C1", {
          setUp: (target) => target.type === "iframe" ? Effect.die("A defect") : Effect.void
        })
        yield* nextCommands(browser, 2)
        yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
        yield* nextCommands(browser, 2)
        yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
        yield* settle
        // Sent once the page's close would have been asked, so that a close never asked fails here.
        yield* marker(connection)
        assert.deepStrictEqual(yield* nextCommands(browser, 2), [
          ["S2", "Target.setAutoAttach", childFollowing],
          [undefined, "Target.closeTarget", { targetId: "P1" }]
        ])
        assert.strictEqual((yield* Effect.flip(followed.failed)).targetId, "F1")
      }).pipe(Effect.provide(Logger.layer([logger])))
    }))

  it.effect("lets a target whose set-up was held run once it ends, though the line saying it was held fails", () =>
    Effect.gen(function*() {
      // A logger that throws on that line alone.
      const logger = Logger.make((options) => {
        if (String(options.message).includes("is still held")) throw new Error("The log is full")
      })
      yield* Effect.gen(function*() {
        const { browser, follow } = yield* setUp()
        const gate = yield* Deferred.make<void>()
        yield* follow("C1", { setUp: () => Deferred.await(gate) })
        yield* nextCommands(browser, 2)
        yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
        yield* nextCommands(browser, 1)
        yield* TestClock.adjust(Duration.sum(Targets.setUpHeldAfter, Duration.minutes(1)))
        yield* Deferred.succeed(gate, undefined)
        assert.deepStrictEqual(yield* nextCommands(browser, 1), [["S1", "Runtime.runIfWaitingForDebugger", {}]])
      }).pipe(Effect.provide(Logger.layer([logger])))
    }))

  it.effect("logs what the browser said of a set-up it refused, unless a follower asks for none of the browser's text", () =>
    Effect.gen(function*() {
      const browserSaid = "a text the page could have chosen"
      // The line of a frame whose set-up the browser refused, with a follower that asks for the browser's text or not.
      const lineOf = (withoutBrowserText: boolean) =>
        Effect.gen(function*() {
          const lines: Array<ReadonlyArray<string>> = []
          const logger = Logger.make((options) => {
            lines.push([
              String(options.message),
              JSON.stringify(options.fiber.getRef(References.CurrentLogAnnotations)),
              Cause.pretty(options.cause),
              JSON.stringify(options.cause)
            ])
          })
          yield* Effect.gen(function*() {
            const { browser, follow } = yield* setUp()
            const followed = yield* follow("C1", {
              withoutBrowserText,
              setUp: (target) =>
                target.type === "iframe"
                  ? Effect.fail(
                    new CdpProtocolError({
                      method: "Emulation.setTimezoneOverride",
                      code: -32000,
                      message: browserSaid
                    })
                  )
                  : Effect.void
            })
            yield* nextCommands(browser, 2)
            yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
            yield* nextCommands(browser, 2)
            yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
            yield* Effect.flip(followed.failed)
          }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])))
          return lines.find(([message]) => message?.startsWith("Setting up the page's frame failed") === true) ?? []
        })
      const kept = yield* lineOf(false)
      assert.isTrue(kept.some((text) => text.includes(browserSaid)))
      const leftOut = yield* lineOf(true)
      assert.isNotEmpty(leftOut)
      for (const text of leftOut) assert.notInclude(text, browserSaid)
      // Which step failed, and how, by the Engine's own words: the error's tag.
      assert.isTrue(leftOut.some((text) => text.includes("CdpProtocolError")))
    }))

  it.effect("closes nothing for a set-up told only that its target has gone, which never runs", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp((command) =>
        command.method === "Page.enable"
          ? { error: { code: -32001, message: "Session with given id not found." } }
          : { result: {} }
      )
      const followed = yield* follow("C1", { setUp: (page) => Effect.asVoid(page.send("Page.enable")) })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), ["S1 Page.enable", "S1 Target.setAutoAttach"])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      assert.deepStrictEqual(yield* followed.targets, [])
    }))

  it.effect("holds a frame whose set-up takes past a command's usual time, logging it once by its id, and lets it run once the set-up ends", () =>
    Effect.gen(function*() {
      const url = "https://b.test/held"
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(
          `${String(options.message)} ${JSON.stringify(options.fiber.getRef(References.CurrentLogAnnotations))}`
        )
      })
      yield* Effect.gen(function*() {
        const { browser, connection, follow } = yield* setUp()
        const gate = yield* Deferred.make<void>()
        // A set-up the frame's renderer holds, as while a frame of its site runs a long task in that process.
        const followed = yield* follow("C1", {
          setUp: (target) => target.type === "iframe" ? Deferred.await(gate) : Effect.void
        })
        yield* nextCommands(browser, 2)
        yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
        yield* nextCommands(browser, 2)
        yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe", "C1", url))
        yield* nextCommands(browser, 1)
        yield* TestClock.adjust(Duration.sum(Targets.setUpHeldAfter, Duration.minutes(10)))
        // Neither closed nor let run: the next command is the marker.
        yield* marker(connection)
        assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
        const held = lines.filter((line) => line.startsWith("Setting up the page's frame is still held"))
        assert.lengthOf(held, 1)
        assert.include(held[0], `"targetId":"F1"`)
        assert.notInclude(held[0], url)
        yield* Deferred.succeed(gate, undefined)
        assert.deepStrictEqual(yield* nextCommands(browser, 1), [["S2", "Runtime.runIfWaitingForDebugger", {}]])
        assert.deepStrictEqual((yield* followed.targets).map((target) => target.targetId), ["P1", "F1"])
      }).pipe(Effect.provide(Logger.layer([logger])))
    }))

  it.effect("ends a held set-up, never letting its target run and closing nothing, when the target or the connection goes", () =>
    Effect.gen(function*() {
      // Its target, or its page with it, goes.
      for (const going of ["S2", "S1"]) {
        const { browser, connection, follow } = yield* setUp()
        const gate = yield* Deferred.make<void>()
        const followed = yield* follow("C1", {
          // A set-up that waits on what never comes, whose cleanup, which its interruption runs, opens the gate.
          setUp: (target) =>
            target.type === "iframe"
              ? Effect.never.pipe(Effect.ensuring(Deferred.succeed(gate, undefined)))
              : Effect.void
        })
        yield* nextCommands(browser, 2)
        yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
        yield* nextCommands(browser, 2)
        yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
        yield* nextCommands(browser, 1)
        yield* browser.emit("Target.detachedFromTarget", { sessionId: going }, going === "S2" ? "S1" : undefined)
        yield* Deferred.await(gate)
        yield* marker(connection)
        assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]], going)
        assert.isUndefined(Option.getOrUndefined(yield* Effect.flip(followed.failed).pipe(Effect.timeoutOption(0))))
      }
      // The connection closes.
      const { browser, follow } = yield* setUp()
      const gate = yield* Deferred.make<void>()
      yield* follow("C1", { setUp: () => Effect.never.pipe(Effect.ensuring(Deferred.succeed(gate, undefined))) })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 1)
      yield* browser.close
      yield* Deferred.await(gate)
    }))

  it.effect("closes every page it keeps when its scope closes, and leaves auto-attach on while a BrowserContext is followed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      // Followed beyond the module's scope, so that its own close is what closes the pages.
      yield* targets.follow({ id: "C1", connection })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* nextCommands(browser, 4)
      yield* Scope.close(scope, Exit.void)
      // Still followed: were auto-attach turned off, a page it opened meanwhile would run unset.
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("runs the closing of each follower that set a page up before asking the browser to close it, and only theirs", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      // Followed beyond the module's scope, so that its own close is what closes the page.
      yield* targets.follow({ id: "C1", connection }, {
        closing: (page) => Effect.ignore(page.send("Page.setWebLifecycleState", { state: "frozen" }))
      })
      yield* targets.follow({ id: "C1", connection })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      // Follows only once the page is set up, so it set nothing up there: never asked.
      yield* targets.follow({ id: "C1", connection }, {
        closing: (page) => Effect.ignore(page.send("Page.bringToFront"))
      })
      yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S1", "Page.setWebLifecycleState", { state: "frozen" }],
        [undefined, "Target.closeTarget", { targetId: "P1" }]
      ])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("leaves every attachment when a page does not go by the bound as its scope closes, closing what attaches meanwhile", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      yield* targets.follow({ id: "C1", connection })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      // Not set up while the scope closes, nor let run: its page is closing already.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(closing)
      // Nothing turned off: the page keeps its attachment, and the frame stays held.
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("closes a page that opens while its scope closes before it turns auto-attach off", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const followScope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* nextCommands(browser, 1)
      yield* Scope.close(followScope, Exit.void)
      // A pop-up opens meanwhile: its page is closed, and the close waits for it too.
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page", "C1", "", "P1"))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P2" }]])
      // So does a frame, which goes with its page and holds up nothing.
      yield* attach(browser, "S1", "S3", targetInfo("F1", "iframe"))
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      // Time for the module to take the first page's going in, and turn auto-attach off were it done.
      yield* settle
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S2" })
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
      yield* Fiber.join(closing)
    }))

  it.effect("keeps to its bound in closing its scope, whichever way the wall clock steps meanwhile", () =>
    Effect.gen(function*() {
      // The scope starts to close, a pop-up opens, the wall clock steps by
      // `stepMs`, and the first page goes: the close then waits for the
      // pop-up for what is left of its bound, which is read again then.
      const closingWith = (stepMs: number) =>
        Effect.gen(function*() {
          const { clock, step } = yield* steppableWallClock
          return yield* Effect.gen(function*() {
            const { browser, connection } = yield* closesNothing
            const scope = yield* Scope.make()
            const targets = yield* Scope.provide(Targets.make(connection), scope)
            const followScope = yield* Scope.make()
            yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
            yield* nextCommands(browser, 2)
            yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
            yield* nextCommands(browser, 2)
            const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
            assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", {
              targetId: "P1"
            }]])
            // No BrowserContext followed any longer, so that auto-attach can go off once the pages have gone.
            yield* Scope.close(followScope, Exit.void)
            yield* attach(browser, undefined, "S2", targetInfo("P2", "page", "C1", "", "P1"))
            assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", {
              targetId: "P2"
            }]])
            step(stepMs)
            yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
            yield* settle
            return { browser, connection, closing }
          }).pipe(Effect.provideService(Clock.Clock, clock))
        })

      // A step forward leaves the close its time: the pop-up goes, and auto-attach then goes off.
      const forward = yield* closingWith(hour)
      yield* forward.browser.emit("Target.detachedFromTarget", { sessionId: "S2" })
      yield* settle
      // Before the marker, so that a close that gave up, and sent nothing, fails here.
      yield* marker(forward.connection)
      assert.deepStrictEqual(yield* nextCommands(forward.browser, 1), turnedOff.slice(0, 1))
      assert.deepStrictEqual(yield* nextCommands(forward.browser, 2), [...turnedOff.slice(1), [
        undefined,
        "Browser.getVersion",
        {}
      ]])
      yield* Fiber.join(forward.closing)

      // A step back gives it no more: a pop-up that never goes ends the close at the bound, and not before.
      const back = yield* closingWith(-hour)
      let ended = false
      yield* Effect.forkChild(Effect.andThen(
        Fiber.await(back.closing),
        Effect.sync(() => {
          ended = true
        })
      ))
      yield* TestClock.adjust(Duration.subtract(Targets.closeBound, Duration.millis(1)))
      yield* settle
      assert.isFalse(ended)
      yield* TestClock.adjust(Duration.millis(1))
      yield* Fiber.join(back.closing)
      yield* settle
      assert.isTrue(ended)
      // Nothing turned off: the pop-up keeps its attachment.
      yield* marker(back.connection)
      assert.deepStrictEqual(yield* nextCommands(back.browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("keeps closing the pages of a BrowserContext whose follow ends while its scope closes", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      // Followed beyond the module's scope, as a Session outliving its pool's is.
      const followScope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* nextCommands(browser, 1)
      // The Session ends while the module still closes its pages.
      yield* Scope.close(followScope, Exit.void)
      // What attaches then is neither set up nor let run: a frame of the page closing,
      // and a pop-up, which is closed too.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* attach(browser, undefined, "S3", targetInfo("P2", "page", "C1", "", "P1"))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P2" }]])
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S3" })
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
      yield* Fiber.join(closing)
    }))

  it.effect("takes at most the bound in all to close its scope when the browser stops answering", () =>
    Effect.gen(function*() {
      // The browser answers until it has closed a page, then nothing more.
      let answering = true
      const browser = yield* makeFakeBrowser((command) => {
        const answered = answering ? { result: {} } : undefined
        if (command.method === "Target.closeTarget") answering = false
        return answered
      })
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const followScope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      // The follow's end closes the page; then the module turns auto-attach off, unanswered.
      yield* Scope.close(followScope, Exit.void)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        [undefined, "Target.closeTarget", { targetId: "P1" }],
        [undefined, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }]
      ])
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(closing)
    }))

  it.effect("waits for no page when its scope closes on a connection that has ended", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      yield* targets.follow({ id: "C1", connection })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      // As a Session Pool abandons a browser that stopped answering: no clock moves.
      yield* connection.abandon("It stopped answering")
      yield* Scope.close(scope, Exit.void)
    }))

  it.effect("closes a BrowserContext's pages when its last follow ends, and stays closing while one is open", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const targets = yield* Targets.make(connection)
      const scope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), scope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const ending = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      // Not set up while its pages close, nor let run: its page is closing already.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      // A pop-up opening meanwhile is closed too.
      yield* attach(browser, undefined, "S5", targetInfo("P3", "page", "C1", "", "P1"))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P3" }]])
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(ending)
      // Still closing, with the page open: nothing below it runs unset.
      yield* attach(browser, "S1", "S3", targetInfo("F2", "iframe"))
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      // Once its last page has gone, it is no longer followed: a new page of it runs unfollowed.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S5" })
      yield* attach(browser, undefined, "S4", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S4", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S4" }]
      ])
    }))

  it.effect("closes what attaches below a page closing for a follow that ended, even once followed again", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const targets = yield* Targets.make(connection)
      const first = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), first)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const ending = yield* Effect.forkChild(Scope.close(first, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      // Followed anew while that page still closes.
      const { follower, heard } = yield* recorder
      yield* targets.follow({ id: "C1", connection }, follower)
      // A frame of the closing page is neither set up by the new follower nor let run.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      // A new page is the new follow's, set up as any.
      yield* attach(browser, undefined, "S3", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S3", "Target.setAutoAttach", childFollowing],
        ["S3", "Runtime.runIfWaitingForDebugger", {}]
      ])
      assert.deepStrictEqual(heard, ["set up P2"])
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(ending)
      // Every page gone, so that the module's own close at the end waits for none. The new
      // follower hears nothing of the frame, which it never set up.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* settle
      assert.deepStrictEqual(heard, ["set up P2"])
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S3" })
    }))

  it.effect("turns nothing off when a page is still open at the deadline, though no BrowserContext is followed", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* closesNothing
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const followScope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      // The follow ends, its page still open, leaving its BrowserContext for the module's close.
      yield* Scope.close(followScope, Exit.void)
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(closing)
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("leaves auto-attach on for a follow that was starting when its scope began to close", () =>
    Effect.gen(function*() {
      // A browser that answers discovery only when the test does.
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Target.setDiscoverTargets" ? undefined : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const starting = yield* Effect.forkChild(targets.follow({ id: "C1", connection }))
      const discovery = yield* browser.nextSent
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* settle
      yield* browser.reply({ id: discovery.id, result: {} })
      yield* Fiber.join(starting)
      yield* Fiber.join(closing)
      // Auto-attach turned on for the follow, and left on.
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page" }, { exclude: true }]
      }]])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("closes a page whose set-up is held as its scope closes, and its scope closes, though a follower's cleanup stalls", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const gate = yield* Deferred.make<void>()
      // A set-up that never ends, whose cleanup, which its interruption runs, waits for the test.
      const followed = yield* targets.follow({ id: "C1", connection }, {
        setUp: () => Effect.never.pipe(Effect.ensuring(Deferred.await(gate)))
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 1)
      // The browser closes the page and reports it gone, which cuts the set-up short.
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      // A page closed with its scope, which no set-up failed.
      assert.isTrue(Option.isNone(yield* Effect.flip(followed.failed).pipe(Effect.timeoutOption(0))))
      yield* Deferred.succeed(gate, undefined)
    }))

  it.effect("turns the browser's auto-attach and discovery off when its own scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      yield* Scope.provide(targets.follow({ id: "C1", connection }), scope)
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
    }))

  it.effect("turns them off when its scope closes after a follow that failed to turn them on, its own scope still open", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId === undefined && autoAttaches(command.params)
          ? { error: { code: -32000, message: "Refused" } }
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      // In the test's scope, which outlasts the module's.
      const followed = yield* Effect.exit(targets.follow({ id: "C1", connection }))
      assert.isTrue(Exit.isFailure(followed))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true
      }]])
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        [undefined, "Target.setDiscoverTargets", { discover: false }],
        [undefined, "Browser.getVersion", {}]
      ])
    }))

  it.effect("refuses a follow that starts once its scope has begun to close, whose pages would run unset", () =>
    Effect.gen(function*() {
      // A browser that answers turning auto-attach off only when the test does.
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Target.setAutoAttach" && !autoAttaches(command.params) ? undefined : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const followScope = yield* Scope.make()
      yield* Scope.provide(targets.follow({ id: "C1", connection }), followScope)
      yield* nextCommands(browser, 2)
      yield* Scope.close(followScope, Exit.void)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      const turningOff = yield* browser.nextSent
      assert.deepStrictEqual([turningOff.sessionId, turningOff.method, turningOff.params], [
        undefined,
        "Target.setAutoAttach",
        { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }
      ])
      const refused = yield* Effect.forkChild(Effect.flip(targets.follow({ id: "C2", connection })))
      yield* settle
      yield* browser.reply({ id: turningOff.id, result: {} })
      yield* Fiber.join(closing)
      assert.strictEqual((yield* Fiber.join(refused))._tag, "CdpConnectionClosed")
    }))

  it.effect("closes its scope though a follower's notice never ends and its cleanup stalls", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const gate = yield* Deferred.make<void>()
      const navigating = yield* Deferred.make<void>()
      // A notice that never ends, whose cleanup, which its interruption runs, waits for the test.
      yield* targets.follow({ id: "C1", connection }, {
        navigated: () =>
          Effect.andThen(
            Deferred.succeed(navigating, undefined),
            Effect.never.pipe(Effect.ensuring(Deferred.await(gate)))
          )
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page", "C1", "about:blank"))
      yield* nextCommands(browser, 2)
      yield* browser.emit("Target.targetInfoChanged", { targetInfo: targetInfo("P1", "page", "C1", "http://a.test/") })
      yield* Deferred.await(navigating)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Target.closeTarget", { targetId: "P1" }]])
      const within = yield* Effect.forkChild(Fiber.await(closing).pipe(Effect.timeoutOption(Targets.closeBound)))
      yield* settle
      yield* TestClock.adjust(Targets.closeBound)
      assert.isTrue(Option.isSome(yield* Fiber.join(within)))
      yield* Deferred.succeed(gate, undefined)
    }))

  it.effect("closes its scope within the bound though a follower's closing never ends and its cleanup stalls", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const gate = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      // A closing that never ends, whose cleanup, which its interruption runs, waits for the test.
      yield* targets.follow({ id: "C1", connection }, {
        closing: () =>
          Effect.andThen(Deferred.succeed(started, undefined), Effect.never.pipe(Effect.ensuring(Deferred.await(gate))))
      })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* Deferred.await(started)
      const within = yield* Effect.forkChild(Fiber.await(closing).pipe(Effect.timeoutOption(Targets.closeBound)))
      yield* settle
      yield* TestClock.adjust(Targets.closeBound)
      assert.isTrue(Option.isSome(yield* Fiber.join(within)))
      yield* Deferred.succeed(gate, undefined)
    }))

  it.effect("tells a follower of a detachment only once its set-up has ended, though cut short as its target goes", () =>
    Effect.gen(function*() {
      const { browser, connection, follow } = yield* setUp()
      const gate = yield* Deferred.make<void>()
      const { follower, heard, until } = yield* recorder
      // A set-up that never ends, whose cleanup, which its interruption runs, waits for the test.
      yield* follow("C1", { ...follower, setUp: () => Effect.never.pipe(Effect.ensuring(Deferred.await(gate))) })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 1)
      // The page goes while its set-up is held.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1" })
      yield* marker(connection)
      yield* nextCommands(browser, 1)
      yield* settle
      assert.deepStrictEqual(heard, [])
      yield* Deferred.succeed(gate, undefined)
      yield* until(1)
      assert.deepStrictEqual(heard, ["detached P1"])
    }))
})
