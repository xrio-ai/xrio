// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Page } from "@xrio-dev/driver"
import { ByteSize, Effect, FileSystem } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn, openSessionPage } from "../SessionPage.ts"
import { browserEventBound, closeBrowser, launch } from "./Launch.ts"
import { listen } from "./Server.ts"

/** A response larger than an HTTP cache kept in memory holds, which one on disk keeps. */
const largeSize = 8 * 1024 * 1024

/**
 * Serves a page that stores a marker in each kind of storage a page has:
 * a cookie, `localStorage`, an IndexedDB blob, Cache Storage, an OPFS file and
 * the HTTP cache, which keeps the large response that holds it.
 */
const fixture = Effect.fn("SessionStorage.fixture")(function*(marker: string) {
  const server = createServer((request, response) => {
    if (request.url === "/large") {
      const body = Buffer.alloc(largeSize, "x")
      body.write(marker)
      response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "max-age=3600" })
        .end(body)
      return
    }
    response.writeHead(200, {
      "content-type": "text/html",
      "cache-control": "no-store",
      "set-cookie": `marker=${marker}; Max-Age=3600`
    }).end(`<!doctype html><script>
      const marker = ${JSON.stringify(marker)}
      window.store = async () => {
        localStorage.setItem("marker", marker)
        const database = await new Promise((resolve, reject) => {
          const opening = indexedDB.open("probe", 1)
          opening.onupgradeneeded = () => opening.result.createObjectStore("values")
          opening.onsuccess = () => resolve(opening.result)
          opening.onerror = () => reject(opening.error)
        })
        await new Promise((resolve, reject) => {
          const transaction = database.transaction("values", "readwrite")
          transaction.objectStore("values").put(new Blob([marker.repeat(1024)]), "marker")
          transaction.oncomplete = resolve
          transaction.onerror = () => reject(transaction.error)
        })
        database.close()
        await (await caches.open("probe")).put("/marker", new Response(marker))
        const file = await (await navigator.storage.getDirectory()).getFileHandle("marker", { create: true })
        const writable = await file.createWritable()
        await writable.write(marker)
        await writable.close()
        await (await fetch("/large")).arrayBuffer()
        return "stored"
      }
      window.found = async () => ({
        cookie: document.cookie.includes(marker),
        localStorage: localStorage.getItem("marker") === marker,
        cacheStorage: await caches.has("probe"),
        indexedDb: (await indexedDB.databases()).length > 0,
        opfs: await (await navigator.storage.getDirectory()).getFileHandle("marker").then(() => true, () => false)
      })
    </script>`)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

/** Evaluates `expression` in the page and returns its value, once its promise settles. */
const evaluate = Effect.fn("SessionStorage.evaluate")(function*(page: Page.Page, expression: string) {
  const evaluation = yield* page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return evaluation.result.value
})

/** Stores the marker in each kind of storage of the page's Session. */
const store = Effect.fn("SessionStorage.store")(function*(page: Page.Page) {
  assert.strictEqual(yield* evaluate(page, "window.store()"), "stored")
})

/** Where Xrio Browser keeps a Session's storage: a directory named by its BrowserContext's id. */
const sessionDirectory = (userDataDir: string, context: BrowserContext.BrowserContext) =>
  `${userDataDir}/Xrio Sessions/${context.id}`

/** Whether the tests run on Windows, where a Session's storage differs as the cases below say. */
const windows = process.platform === "win32"

/**
 * The files under `directory` that hold `marker`, by their paths relative to
 * it, with `/` between folders, which Windows names with `\`.
 */
const filesHolding = Effect.fn("SessionStorage.filesHolding")(function*(directory: string, marker: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const needle = Buffer.from(marker)
  const found: Array<string> = []
  for (const entry of yield* fileSystem.readDirectory(directory, { recursive: true })) {
    const info = yield* fileSystem.stat(`${directory}/${entry}`).pipe(Effect.option)
    if (info._tag === "None" || info.value.type !== "File") continue
    const contents = yield* fileSystem.readFile(`${directory}/${entry}`).pipe(Effect.option)
    if (contents._tag === "Some" && Buffer.from(contents.value).includes(needle)) {
      found.push(windows ? entry.replaceAll("\\", "/") : entry)
    }
  }
  return found
})

/**
 * The directories of a Session's storage whose files hold a page's data as
 * the page wrote it: IndexedDB's blobs, Cache Storage, OPFS and the HTTP
 * cache. Cookie values are encrypted on disk, so none of their files would.
 */
const storageDirectories = ["IndexedDB", "Service Worker/CacheStorage", "File System", "Cache/Cache_Data"]

/**
 * Waits until a file in each of the storage directories under `directory`
 * holds `marker`, which fails after the suite's `browserEventBound`. Some are
 * written just after the page's promise settles, as the HTTP cache closes its
 * entry.
 */
const untilStored = Effect.fn("SessionStorage.untilStored")(function*(directory: string, marker: string) {
  while (true) {
    const files = yield* filesHolding(directory, marker)
    if (storageDirectories.every((storage) => files.some((file) => file.startsWith(`${storage}/`)))) return
    yield* Effect.sleep("100 millis")
  }
}, Effect.timeout(browserEventBound))

/** Whether a Session's directory has ended: deleted, with an empty file left at its path. */
const ended = Effect.fn("SessionStorage.ended")(function*(directory: string) {
  const info = yield* (yield* FileSystem.FileSystem).stat(directory).pipe(Effect.option)
  return info._tag === "Some" && info.value.type === "File" && ByteSize.toBigInt(info.value.size) === 0n
})

/**
 * Waits until a Session's directory has ended, which fails after the suite's
 * `browserEventBound`: the browser deletes it once the BrowserContext is
 * gone, which `Target.disposeBrowserContext` does not wait for.
 */
const untilEnded = Effect.fn("SessionStorage.untilEnded")(function*(directory: string) {
  while (!(yield* ended(directory))) yield* Effect.sleep("50 millis")
}, Effect.timeout(browserEventBound))

/**
 * Waits until nothing is at a Session's path, which fails after the suite's
 * `browserEventBound`: a browser deletes what earlier runs left of their
 * Sessions as it starts, on a task of its own.
 */
const untilGone = Effect.fn("SessionStorage.untilGone")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  while (yield* fileSystem.exists(path)) yield* Effect.sleep("50 millis")
}, Effect.timeout(browserEventBound))

/** The quota the browser enforces for the page's origin, which can differ from what the page is told. */
const quotaOf = Effect.fn("SessionStorage.quotaOf")(function*(page: Page.Page, url: string) {
  return (yield* page.send("Storage.getUsageAndQuota", { origin: new URL(url).origin })).quota
})

layer(NodeServices.layer, { excludeTestServices: true })("Session storage", (it) => {
  it.effect("a Session keeps its storage on disk in a directory of its own, deleted with the Session", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-storage-" })
      const marker = `xrio-storage-${randomUUID()}`
      const url = yield* fixture(marker)
      const connection = yield* launch([], userDataDir)
      const context = yield* BrowserContext.make(connection)
      const directory = sessionDirectory(userDataDir, context)
      yield* store(yield* openPageIn(context, url))
      // Off the record, a Session kept all of it in memory, and nothing at all
      // reached the disk.
      yield* untilStored(directory, marker)
      // Chrome keeps the network service's files at the top of a profile's
      // directory on Linux, and in its Network folder on Windows, and so in a
      // Session's.
      assert.isTrue(
        yield* fileSystem.exists(`${directory}/${windows ? "Network/" : ""}Cookies`),
        "the Session's cookie database"
      )
      assert.deepEqual(
        (yield* filesHolding(userDataDir, marker)).filter((file) => !file.startsWith("Xrio Sessions/")),
        [],
        "nothing of the Session's outside its directory"
      )

      yield* connection.send("Target.disposeBrowserContext", { browserContextId: context.id })
      yield* untilEnded(directory)
      // The network service saves its state for the Session after its
      // BrowserContext is gone, which put the directory back before the file
      // took its place.
      yield* Effect.sleep("3 seconds")
      assert.isTrue(yield* ended(directory))
      assert.deepEqual(yield* filesHolding(userDataDir, marker), [])
      yield* closeBrowser(connection)
    }))

  it.effect("each Session keeps its storage to itself, and ending one leaves the others'", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-storage-" })
      const marker = `xrio-storage-${randomUUID()}`
      const url = yield* fixture(marker)
      const connection = yield* launch([], userDataDir)
      const first = yield* BrowserContext.make(connection)
      const second = yield* BrowserContext.make(connection)
      yield* store(yield* openPageIn(first, url))
      const other = yield* openPageIn(second, url)
      // The page's own load set the cookie in this Session too.
      assert.deepEqual(yield* evaluate(other, "window.found()"), {
        cookie: true,
        localStorage: false,
        cacheStorage: false,
        indexedDb: false,
        opfs: false
      })
      // The first Session's IndexedDB blob, which repeats the marker.
      assert.deepEqual(yield* filesHolding(sessionDirectory(userDataDir, second), `${marker}${marker}`), [])

      yield* store(other)
      yield* connection.send("Target.disposeBrowserContext", { browserContextId: first.id })
      yield* untilEnded(sessionDirectory(userDataDir, first))
      assert.deepEqual(yield* evaluate(other, "window.found()"), {
        cookie: true,
        localStorage: true,
        cacheStorage: true,
        indexedDb: true,
        opfs: true
      })
      yield* untilStored(sessionDirectory(userDataDir, second), marker)
      yield* closeBrowser(connection)
    }))

  it.effect("a browser that closes with a Session open deletes the Session's storage, on Windows as it next starts", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-storage-" })
      const marker = `xrio-storage-${randomUUID()}`
      const url = yield* fixture(marker)
      const connection = yield* launch([], userDataDir)
      const context = yield* BrowserContext.make(connection)
      const directory = sessionDirectory(userDataDir, context)
      yield* store(yield* openPageIn(context, url))
      yield* untilStored(directory, marker)
      yield* closeBrowser(connection)
      if (windows) {
        // A closing browser deletes the Session's directory while its own
        // processes still hold files in it, which Windows does not allow, so
        // the directory stays until the next start of the same user data
        // directory deletes it.
        const next = yield* launch([], userDataDir)
        yield* untilGone(directory)
        yield* closeBrowser(next)
      } else {
        assert.isTrue(yield* ended(directory))
      }
      assert.deepEqual(yield* filesHolding(userDataDir, marker), [])
    }))

  it.effect("a browser's start deletes what earlier runs left of their Sessions", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-storage-" })
      const marker = `xrio-storage-${randomUUID()}`
      const sessions = `${userDataDir}/Xrio Sessions`
      // As a browser killed with a Session open leaves it, one ended while it
      // was moved aside to be deleted, and an ended Session's file.
      const left = [`${sessions}/LEFT`, `${sessions}/LEFT.0`, `${sessions}/ENDED`]
      yield* fileSystem.makeDirectory(`${sessions}/LEFT/Network`, { recursive: true })
      yield* fileSystem.writeFileString(`${sessions}/LEFT/Network/Cookies`, marker)
      yield* fileSystem.makeDirectory(`${sessions}/LEFT.0`)
      yield* fileSystem.writeFileString(`${sessions}/ENDED`, "")

      const connection = yield* launch([], userDataDir)
      const context = yield* BrowserContext.make(connection)
      yield* store(yield* openPageIn(context, yield* fixture(marker)))
      for (const path of left) yield* untilGone(path)
      // The Session of this run keeps its own.
      yield* untilStored(sessionDirectory(userDataDir, context), marker)
      yield* closeBrowser(connection)
    }))

  it.effect("a Session's storage has the quota of the disk it is on, as a regular profile's does", () =>
    Effect.gen(function*() {
      const url = yield* fixture(`xrio-storage-${randomUUID()}`)
      const connection = yield* launch()
      const regular = yield* quotaOf(yield* openRegularPage(connection, url), url)
      const session = yield* quotaOf(yield* openSessionPage(connection, url), url)
      // Off the record, the quota is a share of memory, picked at random
      // between 15 and 20 percent and split in three; on disk it is a share of
      // the disk, less what is already used, which changes as the tests write.
      assert.approximately(session, regular, regular / 100)
      yield* closeBrowser(connection)
    }))
})
