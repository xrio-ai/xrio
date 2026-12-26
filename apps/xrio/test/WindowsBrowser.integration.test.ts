// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, beforeEach, describe, it } from "@effect/vitest"
import { AccessList, SessionPool } from "@xrio-ai/engine"
import { maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { Effect, Option, Schema } from "effect"
import { cpSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, win32 } from "node:path"
import { ErrorBody, FetchResponse, isFullyQualifiedOn } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { nameTheBrowser } from "../src/Settings.ts"
import { ownLocalAppData } from "./OwnLocalAppData.ts"
import { xrio } from "./Xrio.ts"

/**
 * Chrome for Testing for Windows at the reference version, as
 * packages/engine/tools/fetch-chrome-for-testing.sh installs it: Xrio
 * Browser's Chromium version, or the one
 * packages/engine/tools/chrome-for-testing-references.txt gives in its place,
 * whose source is a release's Windows build's but for its version number.
 * Its executable, `chrome.exe`, sits at the top of its folder beside its
 * files, as in a release's archive.
 */
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** The build of Xrio Browser this release is made for, whose major version names the default file. */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)

/**
 * A page and the echo endpoint's answer, on 127.0.0.1, until the scope
 * closes: the Session reads the one, and the Engine's Exit IP lookup the
 * other, so that neither request leaves the machine.
 */
const site = Effect.acquireRelease(
  Effect.callback<{ readonly origin: string; readonly close: () => void }>((resume) => {
    const server = createServer((req, res) => {
      if (req.url === "/trace") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("ip=93.184.216.34\nloc=de\n")
        return
      }
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>The river runs to the sea.</p>")
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = address !== null && typeof address === "object" ? address.port : 0
      resume(Effect.succeed({
        origin: `http://127.0.0.1:${port}`,
        close: () => {
          server.closeAllConnections()
          server.close()
        }
      }))
    })
  }),
  ({ close }) => Effect.sync(close)
)

// On Windows alone, with Chrome for Testing named, which the Windows CI job fetches: the build's install and update
// are tested in BrowserCommand.test.ts with a stand-in, which no Session can start from.
describe.runIf(process.platform === "win32" && executablePath !== undefined)("a Session on Windows", () => {
  beforeEach(ownLocalAppData)

  it.live(
    "starts from the build the browser directory's default names, where no setting names a browser",
    ({ onTestFinished }) =>
      Effect.gen(function*() {
        // A file named by a fully qualified path, from a drive's root as the Windows job names it, or a share's, so
        // that a path that names no file, or one read from the working directory or the current drive's root, fails
        // here before its folder is copied.
        const browser = executablePath ?? assert.fail("no browser named")
        assert.isTrue(
          isFullyQualifiedOn("win32", browser) && statSync(browser, { throwIfNoEntry: false })?.isFile() === true,
          `XRIO_BROWSER_PATH, ${JSON.stringify(browser)}, names no file by a fully qualified path`
        )
        const scratch = mkdtempSync(join(tmpdir(), "xrio-windows-session-"))
        onTestFinished(() => rmSync(scratch, { recursive: true, force: true }))
        const { origin } = yield* site
        const directory = join(scratch, "browsers")
        const fetch = xrio([
          "fetch",
          `${origin}/article`,
          "--json",
          "--mode",
          "headless",
          "--browser-directory",
          directory,
          "--location-database",
          yield* temporaryFile(maxMindDb([])),
          "--allow",
          "127.0.0.1",
          "--echo-endpoint",
          `${origin}/trace`
        ], { env: { XRIO_BROWSER_PATH: undefined } })
        // Private, as an install makes the browser directory, which xrio refuses to run a build from otherwise.
        assert.isTrue(yield* AccessList.makePrivateFolder(directory))
        // With no build there, no browser to start, which --json says on standard output.
        const none = yield* fetch
        assert.notStrictEqual(none.code, 0)
        const refused = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(none.stdout.trim())
        assert.include(refused.error.message, nameTheBrowser)
        // The build as an install leaves it: its files in a folder named by its version, which inherits the
        // directory's access list, and the default file naming the executable the variable names.
        cpSync(dirname(browser), join(directory, library), { recursive: true })
        const defaultFile = BrowserBuilds.currentName(yield* SessionPool.runnableBuilds())
          ?? assert.fail("this release is made for no version")
        writeFileSync(
          join(directory, defaultFile),
          JSON.stringify({ version: library, executable: win32.basename(browser) })
        )
        const ran = yield* fetch
        assert.strictEqual(ran.code, 0, ran.stderr)
        const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
        assert.deepStrictEqual([response.meta.status, response.meta.verdict], [200, "ok"])
        assert.include(response.data.markdown ?? "", "The river runs to the sea.")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 300_000 }
  )
})
