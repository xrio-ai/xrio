// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createServer } from "node:http"
import { openPageIn } from "../SessionPage.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { killNetworkService } from "./NetworkService.ts"
import { sandboxedThreads } from "./Seccomp.ts"
import { listen, serveBlankPage } from "./Server.ts"
import { onLinux, skipAllUnless, withoutSeccomp } from "./Skips.ts"

const networkService = "network.mojom.NetworkService"

/** The network service could not be stopped. */
class NetworkServiceKillError extends Schema.TaggedError<NetworkServiceKillError>()("NetworkServiceKillError", {
  cause: Schema.Defect()
}) {}

/** A process's limit on processes could not be read or set. */
class ProcessLimitError extends Schema.TaggedError<ProcessLimitError>()("ProcessLimitError", {
  message: Schema.String
}) {}

/** Runs util-linux's `prlimit` on process `processId`, which Node cannot, and returns what it prints. */
const prlimit = Effect.fn("NetworkSandbox.prlimit")(function*(
  processId: number,
  ...limitArguments: ReadonlyArray<string>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make("prlimit", ["--pid", String(processId), ...limitArguments], {
      stdin: "ignore",
      stderr: "inherit"
    })
  )
  const [output, exitCode] = yield* Effect.all([
    handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
    handle.exitCode
  ])
  if (exitCode !== 0) return yield* new ProcessLimitError({ message: `prlimit exited with ${exitCode}` })
  return output.trim()
}, Effect.scoped)

/**
 * The soft limit of process `processId` on how many processes and threads
 * its user may have, which the kernel checks as the process forks or starts
 * a thread: a number, or `unlimited`.
 */
const softProcessLimit = Effect.fn("NetworkSandbox.softProcessLimit")(function*(processId: number) {
  return yield* prlimit(processId, "--nproc", "--raw", "--noheadings", "--output", "SOFT")
})

/** Sets that soft limit of process `processId` to `limit`, keeping its hard limit. */
const setSoftProcessLimit = Effect.fn("NetworkSandbox.setSoftProcessLimit")(function*(
  processId: number,
  limit: string
) {
  yield* prlimit(processId, `--nproc=${limit}:`)
})

/**
 * Runs `use` while the browser process `processId`'s soft limit on its
 * user's processes and threads is 1, which, for a user that is not root,
 * makes every fork and new thread of that process fail, and restores the
 * limit after.
 */
const withoutForks = Effect.fn("NetworkSandbox.withoutForks")(function*<A, E, R>(
  processId: number,
  use: Effect.Effect<A, E, R>
) {
  return yield* Effect.acquireUseRelease(
    softProcessLimit(processId).pipe(Effect.tap(() => setSoftProcessLimit(processId, "1"))),
    () => use,
    (limit) => setSoftProcessLimit(processId, limit).pipe(Effect.orDie)
  )
})

/**
 * Ends the network service `killed` names at once, as a crash would, only
 * while it is still its browser's, by the start read as `sandboxedThreads`
 * gave it (`killNetworkService`), so that an ID the system gave another
 * process once the service ended is not signalled.
 */
const kill = Effect.fn("NetworkSandbox.kill")(function*(
  killed: { readonly processId: number; readonly browserProcessId: number; readonly started: string | undefined }
) {
  yield* Effect.try({
    try: () => killNetworkService({ id: killed.processId, browser: killed.browserProcessId, started: killed.started }),
    catch: (cause) => new NetworkServiceKillError({ cause })
  }).pipe(
    Effect.filterOrFail(
      (signalled) => signalled,
      () => new NetworkServiceKillError({ cause: `process ${killed.processId} is not the browser's own` })
    )
  )
})

/**
 * Loads `url` in a new page of `session` once the browser has started a
 * network service in place of the killed one, `killedProcessId`, and checks
 * that every thread of the new one carries its system call filter. A page
 * loading while it starts can fail, as in Chrome.
 */
const loadThroughSandboxedReplacement = Effect.fn("NetworkSandbox.loadThroughSandboxedReplacement")(function*(
  connection: Connection.Connection,
  session: BrowserContext.BrowserContext,
  url: string,
  killedProcessId: number
) {
  const page = yield* Page.open(session)
  const navigation = yield* Page.navigate(page, url, { until: "load", maxWait: browserEventBound }).pipe(
    Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 25 })
  )
  assert.isTrue(navigation.loaded, "the page loaded through the new network service")
  const replacement = yield* sandboxedThreads(connection, networkService)
  assert.notStrictEqual(replacement.processId, killedProcessId, "another network service serves the page")
})

/** The ids of the browser's network services. */
const networkServiceIds = Effect.fn("NetworkSandbox.networkServiceIds")(function*(
  connection: Connection.Connection
) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
  return processInfo.filter((info) => info.type === networkService).map((info) => info.id)
})

/**
 * Serves a page on 127.0.0.1 whose server asks for Negotiate authentication,
 * and counts the requests it answers.
 */
const serveNegotiateChallenge = Effect.fn("NetworkSandbox.serveNegotiateChallenge")(function*() {
  let requests = 0
  const server = createServer((_, response) => {
    requests += 1
    response.writeHead(401, { "content-type": "text/html", "www-authenticate": "Negotiate" }).end(
      "<!doctype html><body>"
    )
  })
  return { url: `http://127.0.0.1:${yield* listen(server)}/`, requests: () => requests }
})

layer(NodeServices.layer, { excludeTestServices: true })("NetworkSandbox", (it) => {
  skipAllUnless(onLinux, withoutSeccomp)
  // The driver's NetworkServiceSandbox, which Chromium leaves off on Linux,
  // and its Local State without Negotiate authentication, whose first
  // challenge would make Chromium restart the network service without the
  // sandbox. Without the feature, the network service carries no filter
  // beyond the browser process's; without the Local State, it is restarted.
  it.effect("the network service keeps every thread under its system call filter when a server asks a Session for Negotiate", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const session = yield* BrowserContext.make(connection)
      const blankPage = yield* serveBlankPage()
      yield* openPageIn(session, blankPage)
      const before = yield* sandboxedThreads(connection, networkService)

      const challenge = yield* serveNegotiateChallenge()
      yield* openPageIn(session, challenge.url)
      assert.isAbove(challenge.requests(), 0, "the challenge reached its server")
      // A restart for the challenge would come before the network service serves another page.
      yield* openPageIn(session, blankPage)
      const after = yield* sandboxedThreads(connection, networkService)
      assert.strictEqual(after.processId, before.processId, "the same network service serves both pages")
    }).pipe(Effect.scoped))

  // An exploit that crashes the network service reaches the one the browser
  // starts in its place. Chromium starts it sandboxed again, since a crash
  // after the process started is not a failed launch.
  it.effect("the network service that replaces a killed one runs every thread under its system call filter", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const session = yield* BrowserContext.make(connection)
      const blankPage = yield* serveBlankPage()
      yield* openPageIn(session, blankPage)
      const killed = yield* sandboxedThreads(connection, networkService)
      yield* kill(killed)
      yield* loadThroughSandboxedReplacement(connection, session, blankPage, killed.processId)
    }).pipe(Effect.scoped))

  // A browser that cannot fork the network service, as at its process limit,
  // has failed to launch it. Chromium's RestartNetworkServiceUnsandboxedForFailedLaunch
  // then starts every later network service of that browser unsandboxed; the
  // driver turns it off, so the browser keeps starting it sandboxed.
  it.effect("the network service that starts after the browser failed to start one runs every thread under its system call filter", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const session = yield* BrowserContext.make(connection)
      const blankPage = yield* serveBlankPage()
      yield* openPageIn(session, blankPage)
      const killed = yield* sandboxedThreads(connection, networkService)

      yield* withoutForks(
        killed.browserProcessId,
        Effect.gen(function*() {
          yield* kill(killed)
          // The browser tries again at once, and fails each time until it can fork.
          yield* Effect.sleep("1 second")
          assert.deepStrictEqual(
            yield* networkServiceIds(connection),
            [],
            "the browser could not start a network service"
          )
        })
      )
      yield* loadThroughSandboxedReplacement(connection, session, blankPage, killed.processId)
    }).pipe(Effect.scoped))
})
