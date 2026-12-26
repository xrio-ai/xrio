// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Connection } from "@xrio-ai/driver"
import { Clock, Context, Duration, Effect, Fiber, FileSystem, Layer } from "effect"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { DiagnosticOptions } from "../src/Diagnostic.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import * as Storage from "../src/Storage.ts"
import { page } from "./BlockSite.ts"
import { browserWith, headedOutOfSight, isXrioBrowserAt } from "./Browsers.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import {
  browserReadingThrough,
  engineLayer,
  executablePath,
  logging,
  outOfMemory,
  paragraph,
  request,
  site
} from "./Fetchers.ts"
import { unlearned } from "./Playbooks.ts"
import { eventually, listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of a Playbook the Engine cannot write,
// and a browser's crash. What they share with the other Fetcher files is in
// Fetchers.ts.

// Chrome for Testing of the reference version, where CI names it: Xrio Browser
// refuses a V8 heap limit for a Session with a Persona, which a test of a
// renderer's crash needs. Without it, the browser under test, unless that is
// Xrio Browser.
const crashingPath = process.env["XRIO_REFERENCE_PATH"] ?? executablePath

const crashingTakesHeapLimit = executablePath === undefined || crashingPath === undefined ||
    process.platform === "win32"
  ? false
  : !(await Effect.runPromise(isXrioBrowserAt(crashingPath).pipe(Effect.provide(NodeServices.layer))))

/** A command that creates a BrowserContext, a Session's own or its Exit IP check's, as a Perl pattern. */
const creatingAContext = String.raw`/"method":"(?:Target\.createBrowserContext|Xrio\.createSessionContext)"/`

/**
 * A site whose pages crash their renderer, by taking memory until its V8
 * heap runs out in a browser that gives it little: each path that starts with
 * `/crashes-once` the first time it is loaded, and is an article after, each
 * that starts with `/crashes-once-waiting` three seconds after its first
 * page's script runs, once the Fetch, done loading that page, checks its
 * wait condition or a diagnosis its assertion; `/crashes-once-busy` two
 * seconds after its first page's script runs, which leaves a request in
 * flight, `/never`, that is never answered; `/crashes-on-click` once its
 * button is clicked; and `/out-of-memory` every time. With how many requests
 * each path received.
 */
const makeCrashingSite = Effect.gen(function*() {
  const received = new Map<string, number>()
  const article = `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const count = (received.get(pathname) ?? 0) + 1
    received.set(pathname, count)
    // Asked for by `/crashes-once-busy`, and never answered.
    if (pathname === "/never") return
    const body = pathname.startsWith("/crashes-once-busy")
      ? page(
        count === 1
          ? `<p>Busy</p><script>fetch("/never"); setTimeout(() => { ${outOfMemory} }, 2000)</script>`
          : article
      )
      : pathname.startsWith("/crashes-once-waiting")
      ? page(count === 1 ? `<p>Waiting</p><script>setTimeout(() => { ${outOfMemory} }, 3000)</script>` : article)
      : pathname.startsWith("/crashes-once")
      ? page(count === 1 ? `<script>${outOfMemory}</script>` : article)
      : pathname === "/crashes-on-click"
      ? page(`${article}<button id="crash" onclick="${outOfMemory}">Crash</button>`)
      : pathname === "/out-of-memory"
      ? page(`<script>${outOfMemory}</script>`)
      : undefined
    response.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" })
      .end(body ?? page("<h1>Not found</h1>"))
  })
  return {
    origin: `http://127.0.0.1:${yield* listen(server, new Set())}`,
    received: (path: string) => received.get(path) ?? 0
  }
})

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("and a Playbook it cannot write, or a crash", (it) => {
    it.effect("logs a Playbook it cannot read or write, and returns the page, in headless or in a pin to headed, and reads none for a pin to http without httpInAuto", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const stateDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        // 127.0.0.1 pinned to http, where a Playbook that could be read would start it; localhost, the same server but
        // a Site of its own, pinned to headed, whose pin the settings hold where the attempts cannot be read.
        const engine = yield* Layer.build(engineLayer({
          echoEndpoint: `${origin}/trace`,
          stateDirectory,
          playbooks: { pinnedModes: { "127.0.0.1": "http", localhost: "headed" } }
        }))
        // Another connection to the Engine's database takes the Playbooks' table away.
        const other = yield* Storage.layer(stateDirectory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* other.sql`DROP TABLE playbook_attempts`
        const fetcher = Context.get(engine, Fetcher.Fetcher)
        const { value: { meta }, messages } = yield* logging(
          fetcher.fetch(yield* request({ url: `${origin}/article`, httpInAuto: true }))
        )
        assert.deepStrictEqual([meta.verdict, meta.mode], ["ok", "headless"])
        assert.include(messages, "The Site's Playbook could not be read, so the Fetch starts in headless")
        assert.include(messages, "The Site's Playbook could not learn from the attempt")
        // Without httpInAuto the attempts are not read: the pin to http, the Engine operator's choice, starts there.
        const pinned = yield* logging(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.deepStrictEqual([pinned.value.meta.verdict, pinned.value.meta.mode], ["ok", "http"])
        assert.notInclude(pinned.messages, "The Site's Playbook could not be read, so the Fetch starts in headless")
        if (!headedOutOfSight) return
        const headed = yield* logging(
          fetcher.fetch(
            yield* request({ url: `${origin.replace("127.0.0.1", "localhost")}/article`, httpInAuto: true })
          )
        )
        assert.deepStrictEqual([headed.value.meta.verdict, headed.value.meta.mode], ["ok", "headed"])
        assert.include(headed.messages, "The Site's Playbook could not be read, so the Fetch starts in headed")
      }))

    // Not under ASan, which scales the other tests' times: launching the
    // browser and preparing a Session there can take longer than this
    // test's 4 s, which stay shorter than a write's wait for the lock.
    it.effect.skipIf(timeScale > 1)(
      "returns a page whose Playbook another Engine's lock keeps from learning in the page's time, and logs it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const stateDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, stateDirectory }))
          // Another Engine holds the database's write lock for the whole
          // Fetch. The Fetch's time, shorter than a write's wait for the lock,
          // leaves its page's deadline 3.6 s after the load starts.
          const other = new DatabaseSync(join(stateDirectory, Storage.databaseFile))
          yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
          other.exec("BEGIN IMMEDIATE")
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const timeoutMs = Duration.toMillis(Storage.lockWait) - 1_000
          for (const mode of ["http", "headless"] as const) {
            const warnings = yield* unlearned
            const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, mode, timeoutMs })).pipe(
              Effect.provide(warnings.layer)
            )
            assert.deepStrictEqual([meta.verdict, meta.mode], ["ok", mode])
            // The Fetch returns without waiting for its recording, which
            // ends at the page's cut, within the Fetch's time and so before
            // the lock's 5 s wait, and is logged as it ends.
            assert.strictEqual(
              yield* warnings.next.pipe(Effect.timeout(Duration.millis(timeoutMs))),
              "the page's time ran out before the attempt was recorded"
            )
          }
          other.exec("ROLLBACK")
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the next attempt's Session cannot be prepared, as when its browser fails to launch",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          // A browser that launches once: its wrapper removes itself as it starts the browser.
          const wrapper = `${yield* folderForWrapper(executablePath ?? "")}/browser`
          yield* fileSystem.writeFileString(
            wrapper,
            `#!/bin/sh\nrm -f "$0"\nexec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"\n`
          )
          yield* fileSystem.chmod(wrapper, 0o755)
          // One Session per browser, so that the Session of the attempt after the first needs a browser launched.
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const { value: error, messages } = yield* logging(Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/refused-before-a-failed-launch`,
                retryRules: { blocked: ["new-session"] }
              })
            )
          ))
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.include(
            messages,
            "The next attempt's Session could not be prepared, so the Fetch ends without it"
          )
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the next attempt's Session is not prepared in the page's time, as when its browser never finishes launching",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          // A browser that launches once: its wrapper replaces itself, as it starts the browser, with one that
          // starts nothing and never ends, until the Engine stops it.
          const wrapper = `${yield* folderForWrapper(executablePath ?? "")}/browser`
          yield* fileSystem.writeFileString(
            wrapper,
            [
              "#!/bin/sh",
              `printf '#!/bin/sh\\nexec sleep 600\\n' > "$0.next" && chmod 755 "$0.next" && mv "$0.next" "$0"`,
              `exec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"`
            ].join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o755)
          // One Session per browser, so that the Session of the attempt after the first needs a browser launched.
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/refused-before-a-failed-launch`,
                timeoutMs,
                retryRules: { blocked: ["new-session"] }
              })
            )
          )
          // The refusal, within the request's time, where the Fetch's own timeout would have ended it with `Timeout`.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the browser does not answer the creation of the next attempt's BrowserContext",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          // A refusal that marks, as it is served, that the next BrowserContext the browser is asked for goes unanswered.
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // The second creation of a BrowserContext once the refusal was served is dropped, so that the browser never
          // answers it: the next Session's own, after its Exit IP check's, which would give up at the check's time.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $creations = 0;",
            "while (my $message = <STDIN>) {",
            `  if (-e $ARGV[0] && $message =~ ${creatingAContext} && ++$creations == 2) {`,
            "    next;",
            "  }",
            "  print $message;",
            "}"
          ], refused)
          // Every Session checks its Exit IP, so that the next one makes its check's BrowserContext first.
          const engine = yield* Layer.build(
            engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace`, directExitIpMaxAgeMs: 0 })
          )
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          // The refusal, within the request's time, though the browser holds the creation that the next Session
          // waits for, as long as any command's answer.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
        })
    )

    // The wrapper is a bash script, which Windows does not run.
    it.effect.skipIf(process.platform === "win32")(
      "ends a Fetch with Timeout, not its caller's error for a page its Site's limits hold, when opening its page takes the page's time",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const checked = `${directory}/checked`
          // The Exit IP check's endpoint, which marks that the check asked it, so that the next page the browser is
          // asked to open is the Fetch's own.
          const tracing = createServer((_, response) => {
            writeFileSync(checked, "")
            response.writeHead(200, { "content-type": "text/plain" }).end("ip=93.184.216.34\nloc=de\n")
          })
          const trace = `http://127.0.0.1:${yield* listen(tracing, new Set())}/trace`
          // 20 s, scaled for a slower build up to the time the browser is given to answer one command, which the
          // page's opening is held for: held past it, the opening would end the Fetch as the Engine's own failure.
          const fetchRequest = yield* request({
            url: `${origin}/article`,
            mode: "headless",
            timeoutMs: Math.min(20_000 * timeScale, Duration.toMillis(Connection.defaultTimeout)),
            screenshot: { area: "page" }
          })
          // The page's deadline, as the Fetcher sets it: the Fetch's time less what reading and rendering keep,
          // and less what a Screenshot of the whole page keeps, half the time up to a whole page's own time, which
          // no time scale changes: 8 s in at 20 s, and 15 s in at 30 s.
          const deadlineMs = Fetcher.pageTimeMs(fetchRequest)
          // The Fetch's page is opened only past that deadline, as a browser slow to answer would open it, and
          // within the Fetch's time, so that its turn among its Site's requests finds no time left, which no limit
          // of the Site's made.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $slowed = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  if (!$slowed && -e $ARGV[0] && $message =~ /"method":"Target\.createTarget"/) {`,
            "    $slowed = 1;",
            `    sleep ${Math.ceil(deadlineMs / 1_000) + timeScale};`,
            "  }",
            "  print $message;",
            "}"
          ], checked)
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: trace }))
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              fetchRequest,
              { pageHeld: (timeout) => ({ _tag: "HeldBySite" as const, timeout }) }
            )
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "Timeout" ? error.message.endsWith(": no time was left for the request") : ""],
            ["Timeout", true]
          )
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the browser holds the next Session once its BrowserContext is made, and disposes of it after",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // One Session per browser, so that the next Session's browser is a fresh one, whose first following of a
          // BrowserContext's targets asks it to discover them, once the Session's own BrowserContext is made. Once the
          // refusal was served, that command is dropped, which the browser never answers, so the Session's
          // preparation waits on it with its BrowserContext made; and the BrowserContext's disposal after it is
          // passed on only after 3 s, as a browser slow to answer would take. The filters mark when the command is
          // held, and when the browser has answered the disposal.
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "my $held = 0;",
              "while (my $message = <STDIN>) {",
              String
                .raw`  if (!$held && -e $ARGV[0] && $message =~ /"method":"Target\.setDiscoverTargets".*"discover":true/) {`,
              "    $held = 1;",
              "    mark(\"$ARGV[0].held\");",
              "    next;",
              "  }",
              String.raw`  if ($held && $message =~ /"method":"Target\.disposeBrowserContext"/) {`,
              String.raw`    my ($id) = $message =~ /"id":(\d+)/;`,
              "    sleep 3;",
              "    open(my $file, '>', \"$ARGV[0].disposal.$ARGV[1]\");",
              "    print $file $id;",
              "    close($file);",
              "  }",
              "  print $message;",
              "}"
            ],
            refused,
            executablePath,
            // This browser's answer to the disposal, by its command's id: a result, not an error.
            [
              "my $answered = 0;",
              "while (my $message = <STDIN>) {",
              "  if (!$answered && -e \"$ARGV[0].disposal.$ARGV[1]\") {",
              "    open(my $file, '<', \"$ARGV[0].disposal.$ARGV[1]\");",
              "    my $id = <$file>;",
              "    close($file);",
              String.raw`    if ($message =~ /^\{"id":\Q$id\E,"result":/) {`,
              "      $answered = 1;",
              "      mark(\"$ARGV[0].disposed\");",
              "    }",
              "  }",
              "  print $message;",
              "}"
            ]
          )
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          // A stopwatch on the monotonic clock, as the browser time's, started once a look, about every 10 ms, sees
          // that the command has been held.
          const sinceHeld = yield* Effect.forkChild(
            Effect.andThen(eventually(() => existsSync(`${refused}.held`), Duration.seconds(15)), Stopwatch.start)
          )
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          const heldMs = yield* Effect.flatten(Fiber.join(sinceHeld))
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
          // The next Session's preparation reached the held command, and the Fetch ended before the browser answered
          // the disposal of the Session's BrowserContext, which it then does, with a result.
          assert.isTrue(existsSync(`${refused}.held`))
          // The cost counts the next Session's browser time, which runs from before the command was held until the
          // Fetch ended, though the Session was never prepared and was still closing. The command is held seconds
          // before the page's time runs out, so a look that saw it only as the Fetch returned fails here.
          assert.isAtLeast(heldMs, 1_000)
          assert.isAtLeast(error._tag === "Blocked" ? error.meta?.cost.browserMs ?? 0 : 0, heldMs)
          assert.isFalse(existsSync(`${refused}.disposed`))
          yield* eventually(() => existsSync(`${refused}.disposed`), Duration.seconds(15))
        })
    )

    it.effect(
      "goes on to the next attempts when the browser holds the next Session's check, which it gives up on at its time, disposing of what the check made",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // Once the refusal was served, the next Session's Exit IP check creates its BrowserContext, whose first page
          // is then dropped, which the browser never answers. The filter marks when it holds the page and when the
          // disposal of a BrowserContext comes after it, which it passes on.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $created = 0;",
            "my $held = 0;",
            "while (my $message = <STDIN>) {",
            `  $created = 1 if -e $ARGV[0] && $message =~ ${creatingAContext};`,
            String.raw`  if ($created && !$held && $message =~ /"method":"Target\.createTarget"/) {`,
            "    $held = 1;",
            "    mark(\"$ARGV[0].held\");",
            "    next;",
            "  }",
            String.raw`  mark("$ARGV[0].disposed") if $held && $message =~ /"method":"Target\.disposeBrowserContext"/;`,
            "  print $message;",
            "}"
          ], refused)
          // Every Session checks its Exit IP, so that the next one's check is the one held.
          const engine = yield* Layer.build(
            engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace`, directExitIpMaxAgeMs: 0 })
          )
          // Time for all four attempts, each in a Session prepared anew, and the check given up on.
          const timeoutMs = 10_000 * timeScale
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          // Every attempt the request allows, each refused: the check given up on held none of them.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 4]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
          // The next Session's check reached the page that the browser holds, and its BrowserContext was disposed of
          // as the check gave up, before the Fetch ended, without waiting for the held command.
          assert.isTrue(existsSync(`${refused}.held`))
          assert.isTrue(existsSync(`${refused}.disposed`))
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit || process.platform === "win32")(
      "tries a page again on a new browser when its browser exits as the Session after a renderer's crash is prepared",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const crashed = `${directory}/crashed`
          // A page that crashes its renderer the first time it is loaded, which marks that it was served, and is an
          // article after.
          let served = 0
          const crashing = createServer((incoming, response) => {
            if (incoming.url !== "/crashes-once") {
              response.writeHead(404).end()
              return
            }
            served++
            if (served === 1) writeFileSync(crashed, "")
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                served === 1
                  ? `<script>${outOfMemory}</script>`
                  : `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`
              )
            )
          })
          const crashingOrigin = `http://127.0.0.1:${yield* listen(crashing, new Set())}`
          // The browser is killed as it is asked for the first BrowserContext once the crashing page was served:
          // the check's of the Session after the crash, in the same browser. Once only, so that the browser launched
          // in its place runs on.
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "while (my $message = <STDIN>) {",
              `  if (-e $ARGV[0] && !-e "$ARGV[0].killed" && $message =~ ${creatingAContext}) {`,
              "    mark(\"$ARGV[0].killed\");",
              "    kill 'KILL', $ARGV[1] if getppid() == $ARGV[1];",
              "    next;",
              "  }",
              "  print $message;",
              "}"
            ],
            crashed,
            yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"])
          )
          // Every Session checks its Exit IP, so that each makes its check's BrowserContext first.
          const engine = yield* Layer.build(
            engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace`, directExitIpMaxAgeMs: 0 })
          )
          const { meta } = yield* Context.get(engine, Fetcher.Fetcher).fetch(
            yield* request({ url: `${crashingOrigin}/crashes-once`, retryRules: { error: [], maxAttempts: 3 } })
          )
          // The crash takes a new Session in the same browser, and that browser's exit, the Fetch's first, another
          // in the browser launched in its place, where the page loads: a renderer's crash is no browser that could
          // not be kept running.
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 3])
          assert.isTrue(existsSync(`${crashed}.killed`))
          assert.strictEqual(served, 2)
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "takes no viewport capture of a diagnostic attempt whose renderer crashed, and one in the Session after it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const crashing = yield* makeCrashingSite
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          // Each capture the driver asks of the browser, a line each.
          const captures = `${directory}/captures`
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "while (my $message = <STDIN>) {",
              String.raw`  if ($message =~ /"method":"Page\.captureScreenshot"/) {`,
              "    open(my $log, '>>', $ARGV[0]);",
              String.raw`    print $log "capture\n";`,
              "    close($log);",
              "  }",
              "  print $message;",
              "}"
            ],
            captures,
            yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"])
          )
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const diagnosed = yield* Context.get(engine, Fetcher.Fetcher).diagnose(
            yield* request({ url: `${crashing.origin}/crashes-once-captured`, retryRules: { error: [] } }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
          )
          assert.strictEqual(diagnosed.verdict, "ok")
          assert.isDefined(diagnosed.screenshotBase64)
          // One capture, the next Session's page's: none of the crashed one's, which a browser could hold.
          assert.strictEqual(readFileSync(captures, "utf8"), "capture\n")
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "loads a page whose renderer crashed again in a new Session, whatever its rules say, and teaches its Playbook nothing of it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const crashing = yield* makeCrashingSite
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const learned = Effect.map(
            Context.get(engine, Playbooks).show(Site.Site.make("127.0.0.1")),
            (playbook) => playbook.modes
          )
          const succeededOnce = { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
          // The browser's failure, which the next Session does not meet: its page loads, though the request's
          // rule for an error takes nothing, and Sessions go Direct, so that none could take another exit.
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${crashing.origin}/crashes-once`, retryRules: { error: [] } })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
          assert.deepStrictEqual(yield* learned, succeededOnce)
          // A crash while the request's wait condition is waited for, which ends the wait at once, and is tried
          // again as any other crash is.
          const waited = yield* fetcher.fetch(
            yield* request({
              url: `${crashing.origin}/crashes-once-waiting`,
              waitFor: { type: "selector", selector: "h1" },
              retryRules: { error: [] }
            })
          )
          assert.deepStrictEqual([waited.meta.verdict, waited.meta.attempts], ["ok", 2])
          const succeededTwice = { headless: { attempts: 2, succeeded: 2, successRate: 1 } }
          assert.deepStrictEqual(yield* learned, succeededTwice)
          // A page that crashes every renderer that loads it, up to the attempt limit.
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${crashing.origin}/out-of-memory`, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          assert.strictEqual(crashing.received("/out-of-memory"), 2)
          assert.deepStrictEqual(yield* learned, succeededTwice)
          // A diagnosis does the same, and notes it.
          const diagnosed = yield* fetcher.diagnose(
            yield* request({ url: `${crashing.origin}/crashes-once-diagnosed`, retryRules: { error: [] } }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
          )
          assert.strictEqual(diagnosed.verdict, "ok")
          assert.match(
            diagnosed.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // A crash while a diagnosis waits for its assertion ends the wait at once, which the crashed page would
          // otherwise hold for the rest of its time, leaving another Session none, and a new Session reads the page.
          const asserted = yield* fetcher.diagnose(
            yield* request({
              url: `${crashing.origin}/crashes-once-waiting-diagnosed`,
              timeoutMs: 14_000,
              retryRules: { error: [] }
            }),
            new DiagnosticOptions({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 1_000,
              assertionTimeoutMs: 15_000,
              selector: "h1"
            })
          )
          assert.deepStrictEqual([asserted.verdict, asserted.error], ["ok", undefined])
          assert.match(
            asserted.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // So does a crash while a diagnosis waits for the network, which a request in flight keeps busy for good.
          const quieted = yield* fetcher.diagnose(
            yield* request({
              url: `${crashing.origin}/crashes-once-busy`,
              timeoutMs: 14_000,
              retryRules: { error: [] }
            }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 12_000, assertionTimeoutMs: 0 })
          )
          assert.deepStrictEqual([quieted.verdict, quieted.error], ["ok", undefined])
          assert.match(
            quieted.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // Once the request's input has begun, nothing is tried again, which would send that input again.
          const afterInput = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${crashing.origin}/crashes-on-click`,
                actions: [{ type: "click", selector: "#crash" }]
              })
            )
          )
          assert.deepStrictEqual(
            [afterInput._tag, afterInput._tag === "NavigationFailed" ? afterInput.reason : afterInput.message],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          assert.strictEqual(crashing.received("/crashes-on-click"), 1)
        }),
      { timeout: 120_000 * timeScale }
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "fails with PAGE_CRASHED at once when the renderer crashes after its page has loaded, while the Fetch waits",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/out-of-memory-after-load`,
                waitFor: { type: "time", ms: 3_000 },
                retryRules: { maxAttempts: 1 }
              })
            )
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          // Its read ends with the crash, not after a command's 30 seconds, or the request's 60.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 20_000 * timeScale)
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "fails with PAGE_CRASHED as soon as the renderer crashes while an action's input is sent, and teaches the Verdict before it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const timeoutMs = 60_000 * timeScale
          const took = yield* Stopwatch.start
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/out-of-memory-on-click`,
                timeoutMs,
                actions: [{ type: "click", selector: "#grow" }],
                // A rule that could run here, Direct, where the default `new-exit` cannot: no attempt follows input.
                retryRules: { error: ["new-session"] }
              })
            )
          )
          const tookMs = yield* took
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message, error.message],
            ["NavigationFailed", "PAGE_CRASHED", `The page's renderer crashed at ${origin}/out-of-memory-on-click`]
          )
          // The crash ends it, well before the page's time: a crashed renderer never answers the click.
          assert.isBelow(tookMs, timeoutMs / 2)
          // Its page was ok before the click, which is what the Playbook learns once input has begun.
          assert.deepStrictEqual(
            (yield* Context.get(engine, Playbooks).show(Site.Site.make("127.0.0.1"))).modes,
            { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
          )
        })
    )
  })
})
