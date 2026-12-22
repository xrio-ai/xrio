// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { exportedAt, isolated, makeCollector } from "@xrio-ai/engine/test/Collector"
import { macosOnLinux } from "@xrio-ai/engine/test/OsRefusals"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect"
import { Command, CommandSpec } from "effect/cli"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
  allCrawlWebhookEvents,
  CrawlPart,
  CrawlResponse,
  defaultCrawlLimit,
  ErrorBody,
  maxCrawlLimit,
  maxDiscoveryRuleLength,
  maxDiscoveryRules
} from "xrio-contract"
import { xrio as loadXrio } from "../src/Cli.ts"
import { Place } from "../src/ConfigFile.ts"
import { engineUnavailable, exitCodes, usageError } from "../src/ExitCode.ts"
import { type Reads, readSettings, settingsFlags, webhookSecretUnset } from "../src/Settings.ts"
import { namings } from "./BackendNames.ts"
import { commandsOf, settingsFlagNames, typed as typedNames } from "./CommandFlags.ts"
import { idleEngine } from "./IdleEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerEngine, listening } from "./RestClient.ts"
import { standIn } from "./StandInEngine.ts"
import { pressed, scriptedTerminal, typed, xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

const readCrawl = Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlResponse))
const readError = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))
// A part as the contract has a Crawl's.
const readPart = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: CrawlPart })))

/** The `xrio` command with all its subcommands. */
const xrioCommand = await Effect.runPromise(loadXrio)

/** A Crawl as the Engine answers its submission, its start URL's page queued. */
const queued = {
  data: {
    kind: "crawl",
    id: "c9",
    status: "running",
    submittedAt: "2026-12-02T09:00:00.000Z",
    limit: defaultCrawlLimit,
    pages: { total: 1, queued: 1, running: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 },
    dropped: 0
  },
  meta: { requestId: "the Engine's request" }
}

/** Answers every request with `queued`, as an Engine answers a Crawl's submission. */
const answeringQueued = (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(202, { "content-type": "application/json" })
  response.end(JSON.stringify(queued))
}

/** An Engine that nothing answers at, so that a refusal with code 2 came before any request. */
const absent = { url: `http://127.0.0.1:${unusedPort}`, key }

/**
 * `xrio crawl`'s own flags and the global ones, but the settings', each by
 * every name it is typed with: each read as taking no secret.
 */
const crawlFlagNames = [
  "--include --exclude --max-depth --scope --ignore-robots-txt --limit --format -f --full-page --country --os",
  "--referer --no-referer --timeout --mode --http-in-auto --blocked-page --wait-for-selector --wait-for-visible",
  "--wait-for-text --wait-ms --wait-for-network-quiet --action --no-humanize --webhook --webhook-event --json",
  "--help -h --version -v --wizard --completions --log-level"
].join(" ").split(" ")

/**
 * Every setting as `xrio` reads it with no flag, variable or file, each
 * with its names: its flag, if it has one, and whether its value is a
 * secret among them.
 */
const settingsAsRead = Effect.gen(function*() {
  const found: Array<Reads> = []
  const probe = Command.make(
    "probe",
    { settings: settingsFlags },
    ({ settings }) =>
      // No default build looked for, which would read the stand-in place's home on this host's file system.
      Effect.map(readSettings(Option.none(), settings, { resolveDefault: false }), ({ reads }) => {
        found.push(reads)
      })
  )
  yield* Command.runWith(probe, { version: "test" })([])
  const [reads] = found
  assert.isDefined(reads)
  return reads
}).pipe(
  Effect.provideService(Place, {
    workingDirectory: "/nonexistent-folder",
    platform: "linux",
    home: "/nonexistent-home"
  }),
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
  Effect.provide(NodeServices.layer)
)

describe("xrio crawl", () => {
  it.effect("writes the Crawl's id, or with --json the Crawl as the Engine queued it", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answeringQueued)
      const ran = yield* xrio(["crawl", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "c9\n")
      assert.strictEqual(ran.stderr, "")
      const json = yield* xrio(["crawl", "https://example.com/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout), queued)
    }))

  it.effect("sends the contract's JSON: the defaults filled in, and each flag as its field", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answeringQueued)
      const plain = yield* xrio(["crawl", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(plain.code, 0, plain.stderr)
      const every = yield* xrio([
        "crawl",
        "https://example.com/docs/",
        "--include",
        "/docs/",
        "--include",
        "/blog/*$",
        "--exclude",
        "/docs/old",
        "--max-depth",
        "2",
        "--scope",
        "path",
        "--ignore-robots-txt",
        "--limit",
        "5",
        "--format",
        "links",
        "--mode",
        "http",
        "--timeout",
        "30"
      ], { engine: { url: engine.url, key } })
      assert.strictEqual(every.code, 0, every.stderr)
      // Each page's flag but those the two before take, and the one no other can be given with.
      const pageOptions = yield* xrio([
        "crawl",
        "https://example.com/",
        "--format",
        "markdown",
        "--format",
        "links",
        "--full-page",
        "--country",
        "us",
        "--os",
        "linux",
        "--referer",
        "https://example.org/results",
        "--http-in-auto",
        "--no-blocked-page",
        "--wait-for-selector",
        "#main",
        "--action",
        "{\"type\":\"click\",\"selector\":\"#more\"}",
        "--no-humanize"
      ], { engine: { url: engine.url, key } })
      assert.strictEqual(pageOptions.code, 0, pageOptions.stderr)
      const noReferer = yield* xrio(["crawl", "https://example.com/", "--no-referer"], {
        engine: { url: engine.url, key }
      })
      assert.strictEqual(noReferer.code, 0, noReferer.stderr)
      // The wait flags but --wait-for-selector, which the third gives: one each, as a request takes one wait at most.
      const waits = [
        [["--wait-for-visible", "#main"], { type: "selector", selector: "#main", visible: true }],
        [["--wait-for-text", "Rivers"], { type: "text", text: "Rivers" }],
        [["--wait-for-network-quiet"], { type: "networkQuiet" }],
        [["--wait-ms", "250"], { type: "time", ms: 250 }]
      ] as const
      for (const [flags] of waits) {
        const ran = yield* xrio(["crawl", "https://example.com/", ...flags], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, 0, `${flags.join(" ")}: ${ran.stderr}`)
      }
      assert.deepStrictEqual(
        engine.taken.map(({ method, path }) => [method, path]),
        Array.from({ length: 4 + waits.length }, () => ["POST", "/v1/crawl"])
      )
      for (const [index, [flags, waitFor]] of waits.entries()) {
        assert.deepInclude(engine.taken[4 + index]?.body, { waitFor }, flags.join(" "))
      }
      const [first, second, third, fourth] = engine.taken.map(({ body }) => body)
      assert.deepInclude(first, {
        url: "https://example.com/",
        scope: "site",
        ignoreRobotsTxt: false,
        limit: defaultCrawlLimit,
        formats: ["markdown"],
        mode: "auto",
        timeoutMs: 60_000
      })
      assert.notProperty(first, "include")
      assert.notProperty(first, "maxDepth")
      assert.deepInclude(second, {
        url: "https://example.com/docs/",
        include: ["/docs/", "/blog/*$"],
        exclude: ["/docs/old"],
        maxDepth: 2,
        scope: "path",
        ignoreRobotsTxt: true,
        limit: 5,
        formats: ["links"],
        mode: "http",
        timeoutMs: 30_000
      })
      assert.deepInclude(third, {
        formats: ["markdown", "links"],
        fullPage: true,
        country: "US",
        referer: "https://example.org/results",
        mode: "auto",
        httpInAuto: true,
        blockedPage: false,
        humanize: false
      })
      assert.nestedInclude(third, {
        "persona.os": "linux",
        "waitFor.type": "selector",
        "waitFor.selector": "#main",
        "actions[0].type": "click",
        "actions[0].selector": "#more"
      })
      // A refused page is kept by default.
      assert.deepInclude(fourth, { referer: null, humanize: true, fullPage: false, blockedPage: true })
      assert.notProperty(first, "referer")
    }))

  it.effect("sends --webhook and --webhook-event as the Crawl's webhook, signed with the settings' secret, which it never writes", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answeringQueued)
      const secret = `whsec_${Buffer.alloc(32, 6).toString("base64")}`
      const run = (args: ReadonlyArray<string>) =>
        xrio(["crawl", "https://example.com/", ...args], {
          engine: { url: engine.url, key },
          env: { XRIO_WEBHOOK_SECRET: secret }
        })
      const every = yield* run(["--webhook", "https://hooks.example/xrio?token=t", "--log-level", "all"])
      const some = yield* run([
        "--webhook",
        "https://hooks.example/xrio",
        "--webhook-event",
        "jobEnded",
        "--webhook-event",
        "crawlPageEnded",
        "--json",
        "--log-level",
        "all"
      ])
      const none = yield* run([])
      for (const ran of [every, some, none]) {
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.notInclude(ran.stdout + ran.stderr, secret.slice("whsec_".length))
        // Nor the webhook URL's query, at every log level.
        assert.notInclude(ran.stdout + ran.stderr, "token=t")
      }
      const [first, second, third] = engine.taken.map(({ body }) => body)
      assert.deepInclude(first, {
        webhook: { url: "https://hooks.example/xrio?token=t", events: allCrawlWebhookEvents, secret }
      })
      assert.deepInclude(second, {
        webhook: { url: "https://hooks.example/xrio", events: ["jobEnded", "crawlPageEnded"], secret }
      })
      assert.notProperty(third, "webhook")
    }))

  it.effect("takes the webhook's secret by no flag of any name, which a process list or a shell's history would keep", () =>
    Effect.gen(function*() {
      const crawl = Option.getOrThrow(CommandSpec.resolve(xrioCommand, [xrioCommand.name, "crawl"])).flags.flatMap(
        typedNames
      )
      // The command's own flags and the global ones, each by every name it is typed with, so that one added for the
      // secret fails here, whatever it is called, unless it takes a name of the settings' flags. One added for anything
      // else is added to `crawlFlagNames` once it is seen to take no secret.
      assert.sameMembers(crawl.filter((name) => !settingsFlagNames.has(name)), crawlFlagNames)
      // The settings' flags as they are defined, `--config` among them, which every command that reads the settings
      // takes: each one a setting's own, and no setting whose value is a secret has one, so that none can be added
      // there either. A command's own flag that takes one of their names is not theirs, and is not held here.
      const reads = yield* settingsAsRead
      const flagged = Object.values(reads).flatMap(({ names }) => names.flag === undefined ? [] : [names])
      assert.sameMembers([...settingsFlagNames], ["--config", ...flagged.map(({ flag }) => `--${flag}`)])
      assert.deepStrictEqual([...settingsFlagNames].filter((name) => !crawl.includes(name)), [])
      assert.deepStrictEqual(flagged.filter(({ secret }) => secret).map(({ flag }) => flag), [])
      // The webhook's secret is one of them, so that a flag given it would have to say it takes no secret.
      assert.isTrue(reads.webhookSecret.names.secret)
    }))

  it.effect("refuses a webhook with no secret set, or out of the contract's form, before reaching any Engine, quoting neither", () =>
    Effect.gen(function*() {
      const secret = `whsec_${Buffer.alloc(32, 6).toString("base64")}`
      const short = `whsec_${Buffer.alloc(16, 6).toString("base64")}`
      const start = "https://example.com/"
      const cases: ReadonlyArray<
        readonly [ReadonlyArray<string>, Readonly<Record<string, string | undefined>>, string]
      > = [
        // No secret set: none in the variable, and the run's own empty config file.
        [["--webhook", "https://hooks.example/"], { XRIO_WEBHOOK_SECRET: undefined }, webhookSecretUnset],
        [["--webhook-event", "jobEnded"], { XRIO_WEBHOOK_SECRET: secret }, "Give --webhook-event with --webhook"],
        // The contract's refusals of the webhook, naming its field and quoting none of its URL.
        [
          ["--webhook", "https://user:URLSECRET4417@hooks.example/"],
          { XRIO_WEBHOOK_SECRET: secret },
          `at ["webhook"]["url"]`
        ],
        [
          ["--webhook", "https://hooks.example/", "--webhook-event", "jobEnded", "--webhook-event", "jobEnded"],
          { XRIO_WEBHOOK_SECRET: secret },
          `at ["webhook"]["events"]`
        ],
        // A secret out of the form, refused as the setting it is, naming where it came from.
        [
          ["--webhook", "https://hooks.example/"],
          { XRIO_WEBHOOK_SECRET: short },
          "XRIO_WEBHOOK_SECRET cannot be used: it is not a webhook's secret"
        ]
      ]
      for (const [args, env, said] of cases) {
        const ran = yield* xrio(["crawl", start, ...args], { engine: absent, env })
        assert.strictEqual(ran.code, exitCodes.invalid_request, `${args.join(" ")}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "")
        assert.include(ran.stderr, said)
        for (const hidden of ["URLSECRET4417", secret.slice("whsec_".length), short.slice("whsec_".length)]) {
          assert.notInclude(ran.stderr, hidden)
        }
      }
    }))

  it.effect("names each Search Backend in its help only in --search-backend's list, and none as the Engine's own", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["crawl", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      const searchBackendLine = help.stdout.split("\n").find((line) => line.trim().startsWith("--search-backend ")) ??
        ""
      assert.include(searchBackendLine, "without it, the Engine's own")
      // Each named once, in that line, and nowhere else; Google once more, in --referer's line alone, as the page a
      // fetch arrives from by default, which is no Search Backend.
      assert.deepStrictEqual(namings(searchBackendLine), [1, 1, 0])
      const refererLine = help.stdout.split("\n").find((line) => line.trim().startsWith("--referer ")) ?? ""
      assert.deepStrictEqual(namings(refererLine), [0, 0, 1])
      assert.deepStrictEqual(namings(help.stdout), [1, 1, 1])
    }))

  it.effect("says in its help how the rules and --scope take the start URL, in each of their lines, and that a redirect to another Site ends the Crawl", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["crawl", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      const lineOf = (flag: string) => help.stdout.split("\n").find((line) => line.trim().startsWith(`${flag} `)) ?? ""
      for (const flag of ["--include", "--exclude"]) {
        assert.include(
          lineOf(flag),
          "The start URL, and where it redirects within its Site, are not judged by the rules, only by their Site and, unless --ignore-robots-txt is given, robots.txt",
          flag
        )
      }
      assert.include(
        lineOf("--scope"),
        "Where the start URL redirects within its Site, the Crawl goes on from the page it leads to, which sets the host and the path the Crawl keeps to; where it, or the page it so leads to, redirects to another Site, the Crawl ends at that page"
      )
      const urlLine = lineOf("url string")
      assert.include(
        urlLine,
        "A redirect to another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that page, skipped, its target never requested, or, as any page, failed when its result would pass the bytes the job keeps; xrio job pages --json gives the target of the skipped page in its redirectedTo, unless the target is no http or https URL, has a user name or password, or is longer than 8000 UTF-16 code units. To crawl that other Site, start a Crawl at the page's redirectedTo when it gives one"
      )
    }))

  it.effect("refuses what the contract refuses before reaching any Engine, quoting neither the URL nor a rule", () =>
    Effect.gen(function*() {
      const site = "https://example.com/?token=URLSECRET4417"
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, RegExp]> = [
        [["crawl", "ftp://example.com/URLSECRET4417"], /at \["url"\]/u],
        [["crawl", "URLSECRET4417"], /at \["url"\]/u],
        [["crawl", "https://URLSECRET4417:URLSECRET4417@example.com/"], /at \["url"\]/u],
        [["crawl", site, "--include", "RULESECRET4417"], /at \["include"\]\[0\]/u],
        [["crawl", site, "--exclude", "/RULESECRET4417 with a space"], /at \["exclude"\]\[0\]/u],
        [
          ["crawl", site, "--include", "/RULESECRET4417".padEnd(maxDiscoveryRuleLength + 1, "x")],
          /at \["include"\]\[0\]/u
        ],
        [
          [
            "crawl",
            site,
            ...Array.from({ length: maxDiscoveryRules + 1 }, () => ["--exclude", "/RULESECRET4417"]).flat()
          ],
          /at \["exclude"\]/u
        ]
      ]
      for (const [args, field] of cases) {
        const ran = yield* xrio(args, { engine: absent })
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.match(ran.stderr, /^xrio: invalid_request: /u)
        assert.match(ran.stderr, field)
        assert.notInclude(ran.stderr, "URLSECRET4417")
        assert.notInclude(ran.stderr, "RULESECRET4417")
      }
      // What every page shares and no page could be fetched with, refused as xrio batch refuses it, under the
      // command's own id.
      const httpWait = yield* xrio(["crawl", site, "--mode", "http", "--wait-ms", "10", "--json"], { engine: absent })
      assert.strictEqual(httpWait.code, exitCodes.invalid_request, httpWait.stderr)
      const body = yield* readError(httpWait.stdout.trim())
      assert.strictEqual(body.error.type, "invalid_request")
      assert.isString(body.error.requestId)
      assert.notInclude(httpWait.stdout, "URLSECRET4417")
      // On Linux, macOS, which no Session there presents, with why.
      if (process.platform === "linux") {
        const macos = yield* xrio(["crawl", site, "--os", "macos", "--json"], { engine: absent })
        assert.strictEqual(macos.code, exitCodes.invalid_request, macos.stderr)
        assert.strictEqual(
          (yield* readError(macos.stdout.trim())).error.message,
          `Cannot present macos: ${macosOnLinux}`
        )
      }
      // Out of the contract's bounds, as the parser reads them: a limit, a depth, and a timeout in seconds.
      for (
        const flag of [["--limit", "0"], ["--limit", String(maxCrawlLimit + 1)], ["--max-depth", "-1"], [
          "--timeout",
          "0"
        ]]
      ) {
        const ran = yield* xrio(["crawl", "https://example.com/", ...flag], { engine: absent })
        assert.strictEqual(ran.code, usageError, `${flag.join(" ")}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "")
      }
      for (const accepted of [["--limit", "1"], ["--limit", String(maxCrawlLimit)], ["--max-depth", "0"]]) {
        // Read and sent: the Engine's absence, not the flag, ends it.
        const ran = yield* xrio(["crawl", "https://example.com/", ...accepted], { engine: absent })
        assert.strictEqual(ran.code, engineUnavailable, `${accepted.join(" ")}: ${ran.stderr}`)
      }
    }))

  it.effect("quotes none of the command line's values in the parser's refusals, a rule given where no value goes among them", () =>
    Effect.gen(function*() {
      for (
        const args of [
          ["crawl", "https://example.com/", "/RULESECRET8812"],
          ["crawl", "https://example.com/", "--RULESECRET8812"],
          ["crawl", "https://example.com/", "--max-depth", "RULESECRET8812"],
          ["--include", "/RULESECRET8812", "crawl", "https://example.com/"],
          ["--include", "/RULESECRET8812", "crawll", "https://example.com/"]
        ]
      ) {
        const ran = yield* xrio(args, { engine: absent })
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.include(ran.stderr, "(not shown)", args.join(" "))
        assert.notInclude(ran.stderr, "RULESECRET8812", args.join(" "))
      }
    }))

  it.effect("shows no rule or URL typed at the wizard's prompts in its previews, and refuses the wizard with other words", () =>
    Effect.gen(function*() {
      const prompts: Array<string> = []
      const ran = yield* xrio(["crawl", "--wizard"], {
        terminal: yield* scriptedTerminal((shown) => {
          prompts.push(shown)
          if (shown.includes("Include (--include) count")) return typed("1")
          if (shown.includes("Include (--include)")) return typed("/RULESECRET3390")
          if (/\? Url\b/u.test(shown)) {
            return typed("https://user:URLSECRET3390 with space@example.com/?token=URLSECRET3390")
          }
          if (shown.includes(" count ")) return [pressed("enter")]
          if (shown.includes("Set ")) return [pressed("n", "n")]
          return undefined
        })
      })
      assert.include(ran.stderr, "$ xrio crawl --include '<redacted>' -- '<redacted>'", prompts.join("\n---\n"))
      assert.notInclude(ran.stdout + ran.stderr, "RULESECRET3390")
      assert.notInclude(ran.stdout + ran.stderr, "URLSECRET3390")
      for (
        const args of [["crawl", "--include", "/RULESECRET5517", "--wizard"], [
          "--include=/RULESECRET5517",
          "crawl",
          "--wizard"
        ]]
      ) {
        const refused = yield* xrio(args, { terminal: yield* scriptedTerminal(() => undefined) })
        assert.strictEqual(refused.code, usageError, args.join(" "))
        assert.include(
          refused.stderr,
          "--wizard with xrio search or xrio map or xrio crawl takes no other word than the command's name",
          args.join(" ")
        )
        assert.notInclude(refused.stderr, "RULESECRET5517", args.join(" "))
      }
    }))

  it.effect("exports its client span with the route alone, and neither the URL's secrets nor a rule", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* standIn(answeringQueued)
      const ran = yield* xrio([
        "crawl",
        "https://example.com/?token=URLSECRET5821#FRAGSECRET5821",
        "--include",
        "/RULESECRET7741",
        "--exclude",
        "/RULESECRET6630",
        "--log-level",
        "debug"
      ], {
        engine: { url: engine.url, key },
        env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepInclude(engine.taken[0]?.body, { include: ["/RULESECRET7741"], exclude: ["/RULESECRET6630"] })
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, `{"key":"url.path","value":{"stringValue":"/v1/crawl"}}`)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (const secret of ["URLSECRET5821", "FRAGSECRET5821", "RULESECRET7741", "RULESECRET6630", key]) {
        assert.notInclude(everything, secret)
        assert.notInclude(ran.stderr, secret)
      }
    }).pipe(isolated))

  // An Engine whose job queue runs no page, so that a Crawl stays queued until it is cancelled.
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("submits a Crawl through the Engine's REST API, which xrio job then shows and cancels", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const submitted = yield* xrio(["crawl", "https://a.test/", "--limit", "3", "--json"], options)
        assert.strictEqual(submitted.code, 0, submitted.stderr)
        const crawl = (yield* readCrawl(submitted.stdout.trim())).data
        assert.deepStrictEqual([crawl.kind, crawl.status, crawl.limit, crawl.pages.total], ["crawl", "running", 3, 1])
        const shown = yield* xrio(["job", "show", crawl.id], options)
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.strictEqual(
          shown.stdout,
          `${crawl.id} running: 1 pages, 0 succeeded, 0 failed, 0 skipped, 0 cancelled, 0 running, 1 queued\n`
        )
        // Its pages, the start URL's alone, queued at depth 0: a line each, and the part whole with --json.
        const pages = yield* xrio(["job", "pages", crawl.id], options)
        assert.strictEqual(pages.code, 0, pages.stderr)
        assert.strictEqual(pages.stdout, "queued https://a.test/\n")
        assert.strictEqual(pages.stderr, "")
        const part = yield* xrio(["job", "pages", crawl.id, "--json"], options)
        assert.strictEqual(part.code, 0, part.stderr)
        const read = yield* readPart(part.stdout.trim())
        assert.deepStrictEqual(
          [read.data.kind, read.data.pages.map((page) => [page.url, page.status, page.depth])],
          ["crawl", [["https://a.test/", "queued", 0]]]
        )
        assert.notProperty(read.data, "next")
        const cancelled = yield* xrio(["job", "cancel", crawl.id], options)
        assert.strictEqual(cancelled.code, 0, cancelled.stderr)
        assert.match(cancelled.stdout, new RegExp(`^${crawl.id} cancelled: 1 pages, `, "u"))
        const id = yield* xrio(["crawl", "https://a.test/"], options)
        assert.strictEqual(id.code, 0, id.stderr)
        assert.match(id.stdout, /^\S+\n$/u)
        yield* xrio(["job", "cancel", id.stdout.trim()], options)
      }))
  })
})

describe("xrio's commands", () => {
  it("take the webhook's secret by no flag of any command, xrio mcp's and xrio serve's own among them", () => {
    // The MCP server's crawl tool signs with the same secret. Every command's flags as the command tree gives them,
    // but those named as the settings' are, whose definitions the crawl case above holds, so that a flag added to any
    // command for the secret fails here, unless it takes a name another command already takes, or a name of the
    // settings' flags. One list for the whole tree, not one for each command: a flag added for anything else is added
    // here once it is seen to take no secret, and one no command takes any longer leaves it.
    const taken = new Set(
      commandsOf(xrioCommand).flatMap(([, spec]) =>
        spec.flags.flatMap(typedNames).filter((name) => !settingsFlagNames.has(name))
      )
    )
    assert.sameMembers([...taken], [
      ...crawlFlagNames,
      ..."--screenshot --screenshot-area --fresh --in-process --language --backend --sources --urls-file --after"
        .split(" "),
      "--cursor",
      ..."--host --port --cdp-port --no-authentication --log-file --tool --project --force".split(" "),
      ..."--check --browser-only".split(" ")
    ])
  })
})
