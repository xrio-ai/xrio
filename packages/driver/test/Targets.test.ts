// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Queue, Scope } from "effect"
import * as Connection from "../src/Connection.ts"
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

/** The next `count` commands, each as its channel, method and parameters. */
const nextCommands = (browser: FakeBrowser, count: number) =>
  Effect.map(
    Effect.replicateEffect(browser.nextSent, count),
    (commands) => commands.map((command) => [command.sessionId, command.method, command.params])
  )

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
 * Targets in a scope of its own, on a fake browser that answers as `answer`
 * does, and a BrowserContext followed there, or the error of following it.
 */
const inOwnScope = (answer: (command: SentCommand) => Answer) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser(answer)
    const connection = yield* Connection.make(browser.transport)
    const scope = yield* Scope.make()
    const targets = yield* Scope.provide(Targets.make(connection), scope)
    const followed = yield* Effect.exit(Scope.provide(targets.follow({ id: "C1", connection }), scope))
    return { browser, scope, followed }
  })

describe("Targets", () => {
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

  it.effect("lets a target run when a follower's set-up dies", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      yield* follow("C1", { setUp: () => Effect.die("A defect") })
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S1", "Target.setAutoAttach", childFollowing],
        ["S1", "Runtime.runIfWaitingForDebugger", {}]
      ])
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

  it.effect("stops following a BrowserContext when the scope closes, and lets its new targets run unfollowed", () =>
    Effect.gen(function*() {
      const { browser, follow } = yield* setUp()
      const scope = yield* Scope.make()
      yield* Scope.provide(follow("C1"), scope)
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      // A frame of a page attached while followed, and a new page.
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Runtime.runIfWaitingForDebugger", {}],
        ["S1", "Target.detachFromTarget", { sessionId: "S2" }]
      ])
      yield* attach(browser, undefined, "S3", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S3", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S3" }]
      ])
    }))

  it.effect("turns the browser's auto-attach and discovery off when its own scope closes", () =>
    Effect.gen(function*() {
      const { browser, followed, scope } = yield* inOwnScope(() => ({ result: {} }))
      assert.isTrue(Exit.isSuccess(followed))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
    }))

  it.effect("turns them off when its scope closes even if turning them on failed partway", () =>
    Effect.gen(function*() {
      const { browser, followed, scope } = yield* inOwnScope((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId === undefined && autoAttaches(command.params)
          ? { error: { code: -32000, message: "Refused" } }
          : { result: {} }
      )
      assert.isTrue(Exit.isFailure(followed))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
    }))
})
