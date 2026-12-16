// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { makeArticleSite } from "@xrio-ai/engine/test/ArticleSite"
import { maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { Deferred, Duration, Effect, FileSystem, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createClient, isSucceededPage as isSucceededPageResult, XrioApiError } from "xrio-sdk"
import { isBatch, isSucceededPage, XrioClient } from "xrio-sdk/effect"
import { withoutShellProxies } from "./Proxies.ts"

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// The clients, given no key, read a key file only where no proxy could carry it: the cases run without one.
withoutShellProxies()

/** A port on this machine where nothing listens: a page there cannot be loaded. */
const nowhere = `http://127.0.0.1:${unusedPort}/`

/**
 * Starts `xrio serve` with `args` as a process of its own, on a new state
 * directory of the test's own, with the browser `XRIO_BROWSER_PATH` names,
 * a location database of the test's own named by a config file of its own,
 * the release check off, so that it reads no public release list, and no
 * other `XRIO_` or `OTEL_` variable of this process's, so that a
 * developer's own settings change nothing. Gives the URL it writes once it
 * listens and its state directory; it fails the test if the process ends
 * first, and is stopped when the scope closes.
 */
const serve = (args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const stateDirectory = join(folder, "state")
    const configFile = join(folder, "xrio.yaml")
    const locationDatabase = yield* temporaryFile(maxMindDb([]))
    yield* fileSystem.writeFileString(configFile, `locationDatabase: ${JSON.stringify(locationDatabase)}\n`)
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("XRIO_") && !name.startsWith("OTEL_"))
    )
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [main, "serve", ...args], {
        env: {
          ...environment,
          XRIO_STATE_DIRECTORY: stateDirectory,
          XRIO_CONFIG: configFile,
          XDG_CACHE_HOME: join(folder, "cache"),
          // With Node's compile cache off, which `xrio` would otherwise write in the developer's own folder for caches
          // on macOS and Windows.
          NODE_DISABLE_COMPILE_CACHE: "1",
          XRIO_BROWSER_PATH: executablePath ?? "",
          XRIO_CONTENT_WORKERS: "0",
          XRIO_RELEASE_CHECK: "false"
        }
      })
    )
    let stdout = ""
    let stderr = ""
    const listening = yield* Deferred.make<string>()
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.suspend(() => {
          stdout += text
          const [line, ...rest] = stdout.split("\n")
          return rest.length === 0 ? Effect.void : Deferred.succeed(listening, line ?? "")
        })
      ),
      Effect.forkScoped
    )
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderr += text
        })
      ),
      Effect.forkScoped
    )
    const ended = Effect.flatMap(
      handle.exitCode,
      (code) => Effect.die(`xrio serve exited with ${code} before it listened: ${stderr}`)
    )
    const url = yield* Effect.raceFirst(Deferred.await(listening), ended).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(60),
        orElse: () => Effect.die(`xrio serve wrote no URL in time: ${stderr}`)
      })
    )
    return { url, stateDirectory }
  })

describe.skipIf(executablePath === undefined)("The SDK's clients, through xrio serve", () => {
  it.live(
    "fetch one URL and several, fail with the Engine's errors and run a Batch, with the key the key file holds",
    () =>
      Effect.gen(function*() {
        const site = yield* makeArticleSite
        const { stateDirectory, url } = yield* serve([
          "--allow",
          "127.0.0.1",
          "--echo-endpoint",
          site.url("127.0.0.1", "/trace")
        ])
        assert.strictEqual(new URL(url).hostname, "127.0.0.1")
        // Neither client is given a key: each reads the one xrio serve wrote in its state directory.
        const client = yield* XrioClient.make({ url, stateDirectory }).pipe(Effect.provide(FetchHttpClient.layer))
        const promised = yield* Effect.promise(() => createClient({ url, stateDirectory }))
        const article = { url: site.url("127.0.0.1", "/article/rivers"), formats: ["markdown"] as const }

        const fetched = yield* client.fetch(article)
        assert.include(fetched.data.markdown, "About rivers")
        assert.strictEqual(fetched.meta.status, 200)
        const promisedFetch = yield* Effect.promise(() => promised.fetch(article))
        assert.include(promisedFetch.data.markdown, "About rivers")

        const several = {
          urls: [site.url("127.0.0.1", "/article/lakes"), site.url("127.0.0.1", "/gone"), nowhere] as const,
          timeoutMs: 30_000
        }
        const each = yield* client.fetchUrls(several)
        assert.deepStrictEqual(each.data.pages.map((page) => page.status), ["succeeded", "succeeded", "failed"])
        const promisedEach = yield* Effect.promise(() => promised.fetchUrls(several))
        assert.deepStrictEqual(promisedEach.data.pages.map((page) => page.status), [
          "succeeded",
          "succeeded",
          "failed"
        ])

        const failed = yield* Effect.flip(client.fetch({ url: nowhere, timeoutMs: 30_000 }))
        assert.strictEqual(failed._tag, "NavigationFailed")
        // A Fetch that ended after an attempt began carries how it ran, beside the error.
        assert.isAbove(failed._tag === "NavigationFailed" ? failed.meta?.attempts ?? 0 : 0, 0)
        const rejected = yield* Effect.promise(() =>
          promised.fetch({ url: nowhere, timeoutMs: 30_000 }).then(() => undefined, (error: unknown) => error)
        )
        assert.instanceOf(rejected, XrioApiError)
        if (rejected instanceof XrioApiError) {
          assert.deepStrictEqual([rejected.type, rejected.status, rejected.retryable], ["navigation_failed", 502, true])
          assert.isAbove(Number(rejected.meta?.["attempts"] ?? 0), 0)
          assert.isNotEmpty(rejected.requestId)
        }

        const urls = [site.url("127.0.0.1", "/article/first"), site.url("127.0.0.1", "/article/last")] as const
        const batch = yield* client.batch.submit({ urls })
        const events = yield* Stream.runCollect(client.jobs.events(batch.data.id))
        assert.deepStrictEqual(events.map((event) => event.data.type), ["pageEnded", "pageEnded", "batchEnded"])
        const ended = yield* client.jobs.get(batch.data.id)
        assert(isBatch(ended.data))
        assert.deepStrictEqual([ended.data.status, ended.data.pages.succeeded], ["completed", 2])
        // The Batch's pages, each with its content, in the order of its URLs, through both clients.
        const pages = yield* Stream.runCollect(client.jobs.everyPage(batch.data.id))
        assert.deepStrictEqual(pages.map((page) => [page.url, page.status]), urls.map((sent) => [sent, "succeeded"]))
        for (const page of pages) assert.include(isSucceededPage(page) ? page.data.markdown : "", "About")
        const promisedPages = yield* Effect.promise(() => promised.jobs.pages(batch.data.id))
        assert.deepStrictEqual(
          promisedPages.data.pages.map((page) => [page.url, page.status]),
          urls.map((sent) => [sent, "succeeded"])
        )
        for (const page of promisedPages.data.pages) {
          assert.include(isSucceededPageResult(page) ? page.data.markdown : "", "About")
        }
        assert.isUndefined(promisedPages.data.next)

        const other = yield* Effect.promise(() => promised.batch.submit({ urls }))
        const followed: Array<string> = []
        yield* Effect.promise(async () => {
          for await (const event of promised.jobs.events(other.data.id)) followed.push(event.data.type)
        })
        assert.deepStrictEqual(followed, ["pageEnded", "pageEnded", "batchEnded"])
        // Cancelling a Batch that ended leaves it as it was.
        const cancelled = yield* Effect.promise(() => promised.jobs.cancel(other.data.id))
        assert.strictEqual(cancelled.data.status, "completed")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
