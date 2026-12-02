// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Blocked,
  errorInfo,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  MapResponse,
  maxDiscoveryRuleLength,
  maxDiscoveryRules,
  NavigationFailed,
  Timeout,
  toErrorBody,
  Unauthorized,
  type XrioError
} from "@xrio/contract"
import { exportedAt, isolated, makeCollector } from "@xrio/engine/test/Collector"
import { unusedPort } from "@xrio/engine/test/Servers"
import { Effect, Layer, Schema } from "effect"
import type { IncomingMessage, ServerResponse } from "node:http"
import { exitCodes, usageError } from "../src/ExitCode.ts"
import { namings } from "./BackendNames.ts"
import { mappedSite, mappingEngine, refusedSite, unreachableSite } from "./MappingEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerPort, listening } from "./RestClient.ts"
import { standIn } from "./StandInEngine.ts"
import { pressed, scriptedTerminal, typed, xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

/** Answers with `status` and `body` as JSON. */
const answering = (status: number, body: unknown) => (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

/** A Map's answer as the Engine's REST API gives it, with each way of finding a URL and a sitemap's date. */
const mapped = Schema.encodeSync(MapResponse)(
  Schema.decodeUnknownSync(MapResponse)({
    data: {
      urls: [
        { url: "https://example.com/", foundBy: "start" },
        {
          url: "https://example.com/a",
          foundBy: "sitemap",
          foundIn: "https://example.com/sitemap.xml",
          lastModified: "2026-11-30"
        },
        { url: "https://example.com/b", foundBy: "link", foundIn: "https://example.com/" },
        { url: "https://www.example.com/", foundBy: "redirect", foundIn: "https://example.com/b" }
      ],
      ended: "complete"
    },
    meta: {
      requestId: "the Engine's request",
      sitemaps: 1,
      pages: 2,
      timingsMs: { total: 900 },
      cost: { bytes: 1000, browserMs: 800 }
    }
  })
)

/** What `xrio map` writes of `mapped` without `--json`. */
const mappedLines = "https://example.com/\nhttps://example.com/a\nhttps://example.com/b\nhttps://www.example.com/\n"

/** `mapped`, ended by `ended`. */
const endedBy = (ended: string) => ({ ...mapped, data: { ...mapped.data, ended } })

describe("xrio map", () => {
  it.effect("writes the URLs one a line, or the envelope with --json", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, mapped))
      const ran = yield* xrio(["map", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, mappedLines)
      assert.strictEqual(ran.stderr, "")
      const json = yield* xrio(["map", "https://example.com/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout), mapped)
      assert.strictEqual(json.stderr, "")
    }))

  it.effect("sends the contract's JSON: the defaults filled in, and each flag as its field", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, mapped))
      const plain = yield* xrio(["map", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(plain.code, 0, plain.stderr)
      const every = yield* xrio([
        "map",
        "https://example.com/docs/",
        "--include",
        "/docs/",
        "--include",
        "/blog/*$",
        "--exclude",
        "/docs/old",
        "--max-depth",
        "0",
        "--scope",
        "path",
        "--sources",
        "sitemaps",
        "--ignore-robots-txt",
        "--limit",
        "5",
        "--timeout",
        "30"
      ], { engine: { url: engine.url, key } })
      assert.strictEqual(every.code, 0, every.stderr)
      assert.deepStrictEqual(engine.taken.map(({ method, path }) => [method, path]), [
        ["POST", "/v1/map"],
        ["POST", "/v1/map"]
      ])
      assert.deepStrictEqual(engine.taken.map(({ body }) => body), [
        {
          url: "https://example.com/",
          scope: "site",
          ignoreRobotsTxt: false,
          sources: "sitemapsAndLinks",
          limit: 1000,
          timeoutMs: 60_000
        },
        {
          url: "https://example.com/docs/",
          include: ["/docs/", "/blog/*$"],
          exclude: ["/docs/old"],
          maxDepth: 0,
          scope: "path",
          ignoreRobotsTxt: true,
          sources: "sitemaps",
          limit: 5,
          timeoutMs: 30_000
        }
      ])
    }))

  it.effect("refuses what the contract refuses before reaching any Engine, quoting neither the URL nor a rule", () =>
    Effect.gen(function*() {
      // Nothing answers at the URL, so a refusal with code 2 came before any request.
      const engine = { url: `http://127.0.0.1:${unusedPort}`, key }
      const site = "https://example.com/?token=URLSECRET4417"
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, RegExp]> = [
        [["map", "ftp://example.com/URLSECRET4417"], /at \["url"\]/u],
        [["map", "URLSECRET4417"], /at \["url"\]/u],
        [["map", "https://URLSECRET4417:URLSECRET4417@example.com/"], /at \["url"\]/u],
        [["map", site, "--include", "RULESECRET4417"], /at \["include"\]\[0\]/u],
        [["map", site, "--exclude", "/RULESECRET4417 with a space"], /at \["exclude"\]\[0\]/u],
        // One character past the bound.
        [
          ["map", site, "--include", "/RULESECRET4417".padEnd(maxDiscoveryRuleLength + 1, "x")],
          /at \["include"\]\[0\]/u
        ],
        [
          [
            "map",
            site,
            ...Array.from({ length: maxDiscoveryRules + 1 }, () => ["--exclude", "/RULESECRET4417"]).flat()
          ],
          /at \["exclude"\]/u
        ]
      ]
      for (const [args, field] of cases) {
        const ran = yield* xrio(args, { engine })
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.match(ran.stderr, /^xrio: invalid_request: /u)
        assert.match(ran.stderr, field)
        assert.notInclude(ran.stderr, "URLSECRET4417")
        assert.notInclude(ran.stderr, "RULESECRET4417")
      }
      // Out of the contract's bounds, as the parser reads them: a limit, a depth, and a timeout in seconds.
      for (
        const flag of [["--limit", "0"], ["--limit", "10001"], ["--max-depth", "-1"], ["--timeout", "0"], [
          "--timeout",
          "291"
        ]]
      ) {
        const ran = yield* xrio(["map", "https://example.com/", ...flag], { engine })
        assert.strictEqual(ran.code, usageError, `${flag.join(" ")}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "")
      }
      for (
        const accepted of [["--limit", "1"], ["--limit", "10000"], ["--max-depth", "0"], ["--timeout", "1"], [
          "--timeout",
          "290"
        ]]
      ) {
        // Read and sent: the Engine's absence, not the flag, ends it.
        const ran = yield* xrio(["map", "https://example.com/", ...accepted], { engine })
        assert.strictEqual(ran.code, 3, `${accepted.join(" ")}: ${ran.stderr}`)
      }
      // The rules at their bounds: as many rules of each list as the contract takes, and a rule of its longest.
      for (
        const rules of [
          Array.from({ length: maxDiscoveryRules }, (_, index) => ["--include", `/${index}`]).flat(),
          Array.from({ length: maxDiscoveryRules }, (_, index) => ["--exclude", `/${index}`]).flat(),
          ["--include", "/".padEnd(maxDiscoveryRuleLength, "x")]
        ]
      ) {
        const ran = yield* xrio(["map", "https://example.com/", ...rules], { engine })
        assert.strictEqual(ran.code, 3, `${rules.slice(0, 2).join(" ")}: ${ran.stderr}`)
      }
    }))

  it.effect("quotes none of the command line's values in the parser's refusals, a rule given where no value goes among them", () =>
    Effect.gen(function*() {
      const engine = { url: `http://127.0.0.1:${unusedPort}`, key }
      for (
        const { args, hint } of [
          // A rule given as a second operand, its flag left out.
          { args: ["map", "https://example.com/", "/RULESECRET8812"] },
          { args: ["map", "https://example.com/", "--RULESECRET8812"] },
          { args: ["map", "https://example.com/", "--include", "/a", "-RULESECRET8812"] },
          { args: ["map", "https://example.com/", "--no-json=/RULESECRET8812"] },
          { args: ["--log-level", "debug", "map", "https://example.com/", "/RULESECRET8812"] },
          // A rule before the command's name, which the parser takes for an unknown subcommand of xrio's, given as
          // two words and as one.
          { args: ["--include", "/RULESECRET8812", "map", "https://example.com/"] },
          { args: ["--include=/RULESECRET8812", "map", "https://example.com/"] },
          // And with a `--` between, which makes the command's name an operand too.
          { args: ["--include", "/RULESECRET8812", "--", "map", "https://example.com/"] },
          // A mistyped command's name, which no command's withheld values follow, but a rule's flag, which no other
          // command takes.
          { args: ["--include", "/RULESECRET8812", "mapp", "https://example.com/"] },
          { args: ["--exclude", "/RULESECRET8812", "mapp", "https://example.com/"] },
          {
            args: ["map", "https://example.com/", "--max-depth", "RULESECRET8812"],
            hint:
              `Invalid value for flag --max-depth: "(not shown)". Expected: what xrio map --help gives for --max-depth`
          },
          {
            args: ["map", "https://example.com/", "--scope", "RULESECRET8812"],
            hint: `Invalid value for flag --scope: "(not shown)". Expected: what xrio map --help gives for --scope`
          }
        ]
      ) {
        const ran = yield* xrio(args, { engine })
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.include(ran.stderr, "(not shown)", args.join(" "))
        assert.notInclude(ran.stderr, "RULESECRET8812", args.join(" "))
        if (hint !== undefined) assert.include(ran.stderr, hint, args.join(" "))
      }
      // Another command's refusal still names what it refused, cut of a URL's secrets alone, and so does a refusal at
      // xrio's own level of a command line that names no command whose values are withheld.
      const fetched = yield* xrio(["fetch", "--private-flag", "https://example.com/"], { engine })
      assert.strictEqual(fetched.code, usageError, fetched.stderr)
      assert.include(fetched.stderr, "--private-flag")
      const unknown = yield* xrio(["fetsh", "https://example.com/"], { engine })
      assert.strictEqual(unknown.code, usageError, unknown.stderr)
      assert.include(unknown.stderr, `Unknown subcommand "fetsh"`)
    }))

  it.effect("shows no rule or URL typed at the wizard's prompts in its previews of the command line", () =>
    Effect.gen(function*() {
      const prompts: Array<string> = []
      const ran = yield* xrio(["map", "--wizard"], {
        terminal: yield* scriptedTerminal((shown) => {
          prompts.push(shown)
          // How many include rules, asked before the rules themselves, whose prompt also names the flag: one.
          if (shown.includes("Include (--include) count")) return typed("1")
          // The include rule's own prompt.
          if (shown.includes("Include (--include)")) return typed("/RULESECRET3390")
          // The URL, asked after the flags.
          // A user name and password the URL parser takes, with a space a cut of the text would end the URL at.
          if (/\? Url\b/u.test(shown)) {
            return typed("https://user:URLSECRET3390 with space@example.com/?token=URLSECRET3390")
          }
          // No other rule, each other flag left unset, and the question whether to run the command quit.
          if (shown.includes(" count ")) return [pressed("enter")]
          if (shown.includes("Set ")) return [pressed("n", "n")]
          return undefined
        })
      })
      assert.include(
        ran.stderr,
        "$ xrio map --include '<redacted>' -- '<redacted>'",
        prompts.join("\n---\n")
      )
      assert.notInclude(ran.stdout + ran.stderr, "RULESECRET3390")
      assert.notInclude(ran.stdout + ran.stderr, "URLSECRET3390")
    }))

  it.effect("refuses the wizard for a command line with any other word than the command's name, which its previews could repeat", () =>
    Effect.gen(function*() {
      for (
        const args of [
          ["--include=/RULESECRET5517", "map", "--wizard"],
          ["--log-level", "debug", "map", "--wizard"],
          // After the command's name: the values of Effect's own flags, shown before they are checked, and the
          // command's own flags, which the wizard asks for.
          ["map", "--wizard", "--log-level", "/RULESECRET5517"],
          ["map", "--wizard", "--completions", "/RULESECRET5517"],
          ["map", "--include", "/RULESECRET5517", "--wizard"],
          ["search", "RULESECRET5517", "--no-wizard"],
          // Another command's name given as the value of Effect's own flag, which the parser passes over to find the
          // command, before a rule given before the command's name or after it.
          ["--log-level", "fetch", "--include=/RULESECRET5517", "map", "--wizard"],
          ["--log-level", "fetch", "map", "--wizard", "--completions", "/RULESECRET5517"],
          ["--completions", "fetch", "--RULESECRET5517", "search", "--wizard"]
        ]
      ) {
        // Refused before the wizard starts: a prompt it showed would be quit, and its preview found here.
        const ran = yield* xrio(args, { terminal: yield* scriptedTerminal(() => undefined) })
        assert.strictEqual(ran.code, usageError, args.join(" "))
        assert.strictEqual(ran.stdout, "", args.join(" "))
        assert.include(ran.stderr, "takes no other word than the command's name", args.join(" "))
        assert.notInclude(ran.stderr, "RULESECRET5517", args.join(" "))
        assert.notInclude(ran.stderr, "Current command", args.join(" "))
      }
      // A first word that names no command, which the parser takes for an unknown subcommand of xrio's, leaves the
      // command unselected: xrio's own wizard starts, asks for the command, and repeats only Effect's own flags and
      // their values, of which these lines give none.
      for (
        const args of [["--include", "/RULESECRET5517", "map", "--wizard"], ["RULESECRET5517", "search", "--wizard"]]
      ) {
        const ran = yield* xrio(args, { terminal: yield* scriptedTerminal(() => undefined) })
        assert.include(ran.stderr, "Current command\n  $ xrio\n", args.join(" "))
        assert.notInclude(ran.stdout + ran.stderr, "RULESECRET5517", args.join(" "))
      }
      // Help comes before the wizard, as it does for every command line, and quotes none of it.
      const help = yield* xrio(["--help", "map", "--wizard"])
      assert.strictEqual(help.code, 0, help.stderr)
      assert.include(help.stdout, "xrio map [flags] <url>")
      // `map` given to another command, or as the value of Effect's own flag, which the parser passes over to find the
      // command, leaves that command's wizard as it was.
      for (const args of [["fetch", "--wizard", "map"], ["--log-level", "map", "fetch", "--wizard"]]) {
        const prompts: Array<string> = []
        const fetched = yield* xrio(args, {
          terminal: yield* scriptedTerminal((shown) => {
            prompts.push(shown)
            if (/\? Url\b/u.test(shown)) return typed("https://example.com/")
            if (shown.includes(" count ")) return [pressed("enter")]
            if (shown.includes("Set ")) return [pressed("n", "n")]
            return undefined
          })
        })
        assert.notInclude(fetched.stderr, "takes no other word", args.join(" "))
        assert.include(fetched.stderr, "Current command", `${args.join(" ")}: ${prompts.join("\n---\n")}`)
      }
    }))

  it.effect("names each Search Backend in its help only in --search-backend's list, and none as the Engine's own", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["map", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      const searchBackendLine = help.stdout.split("\n").find((line) => line.trim().startsWith("--search-backend ")) ??
        ""
      assert.include(searchBackendLine, "without it, the Engine's own")
      // Each named once, in that line, and nowhere else.
      assert.deepStrictEqual(namings(searchBackendLine), [1, 1, 0])
      assert.deepStrictEqual(namings(help.stdout), [1, 1, 0])
    }))

  it.effect("says nothing in its help of a start URL's redirect, which only a Crawl's flags describe", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["map", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      assert.notInclude(help.stdout, "The start URL, and where it redirects")
      assert.notInclude(help.stdout, "Where the start URL redirects")
    }))

  it.effect("writes each URL as the URL parser writes it, a backslash in its query kept one, on a line of its own", () =>
    Effect.gen(function*() {
      const written = {
        ...mapped,
        data: {
          urls: [
            { url: "https://b\u00fccher.example/", foundBy: "start" },
            { url: "https://example.com/?q=a\\b", foundBy: "link", foundIn: "https://example.com/" },
            { url: "https://example.com/caf\u00e9\u202E", foundBy: "link", foundIn: "https://example.com/" }
          ],
          ended: "complete"
        }
      }
      const engine = yield* standIn(answering(200, written))
      const ran = yield* xrio(["map", "https://b\u00fccher.example/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        [
          "https://xn--bcher-kva.example/",
          "https://example.com/?q=a\\b",
          "https://example.com/caf%C3%A9%E2%80%AE",
          ""
        ].join("\n")
      )
    }))

  it.effect("says on standard error why a Map ended before it was complete, the URLs on standard output", () =>
    Effect.gen(function*() {
      for (
        const [ended, args, said] of [
          ["limit", ["--limit", "4"], /^xrio: The Map ended at its limit of 4 URLs, so the Site may have more/u],
          [
            "timeout",
            ["--timeout", "30"],
            /^xrio: The Map's time of 30 seconds ended before it was complete, so the Site may have more/u
          ],
          // A reason a newer Engine gives, on one line, its controls escaped.
          ["paused\nxrio: forged", [], /^xrio: The Map ended as paused\\u000axrio: forged, a reason this xrio/u]
        ] as const
      ) {
        const engine = yield* standIn(answering(200, endedBy(ended)))
        const ran = yield* xrio(["map", "https://example.com/", ...args], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stdout, mappedLines)
        assert.match(ran.stderr, said)
        assert.lengthOf(ran.stderr.trimEnd().split("\n"), 1, ran.stderr)
        // With --json, the envelope's data.ended says it, and nothing more is written.
        const json = yield* xrio(["map", "https://example.com/", "--json", ...args], {
          engine: { url: engine.url, key }
        })
        assert.strictEqual(json.code, 0, json.stderr)
        assert.strictEqual(JSON.parse(json.stdout).data.ended, ended)
        assert.strictEqual(json.stderr, "")
      }
    }))

  it.effect("writes nothing to standard output for a Map that found nothing", () =>
    Effect.gen(function*() {
      const none = { ...mapped, data: { urls: [], ended: "complete" } }
      const engine = yield* standIn(answering(200, none))
      const ran = yield* xrio(["map", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.strictEqual(ran.stderr, "")
    }))

  it.effect("reads a newer Engine's answer openly: a way of finding a URL it does not know is written as given, a field left out", () =>
    Effect.gen(function*() {
      const newer = {
        data: {
          urls: [
            { url: "https://example.com/", foundBy: "start", title: "Home" },
            { url: "https://example.com/feed", foundBy: "feed", foundIn: "https://example.com/rss.xml" }
          ],
          ended: "complete",
          sitemapsFound: 3
        },
        meta: mapped.meta
      }
      const engine = yield* standIn(answering(200, newer))
      const ran = yield* xrio(["map", "https://example.com/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "https://example.com/\nhttps://example.com/feed\n")
      const json = yield* xrio(["map", "https://example.com/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout).data, {
        urls: [
          { url: "https://example.com/", foundBy: "start" },
          { url: "https://example.com/feed", foundBy: "feed", foundIn: "https://example.com/rss.xml" }
        ],
        ended: "complete"
      })
    }))

  it.effect("exits with each error type's own code a Map can end with, the error written under the Engine's id", () =>
    Effect.gen(function*() {
      const errors: ReadonlyArray<XrioError> = [
        new InvalidRequest({ message: "invalid" }),
        new Unauthorized({ message: "no key" }),
        new ForbiddenTarget({ message: "private", url: "http://10.0.0.1/" }),
        new Blocked({ message: "refused", verdict: "captcha", status: 403, attempts: 1 }),
        new NavigationFailed({ message: "no robots.txt", reason: "ROBOTS_TXT_UNREACHABLE" }),
        new Timeout({ message: "late", timeoutMs: 1_000 }),
        new Internal({ message: "inside" })
      ]
      for (const error of errors) {
        const { status, type } = errorInfo[error._tag]
        const engine = yield* standIn(answering(status, toErrorBody(error, "the Engine's request")))
        const ran = yield* xrio(["map", "https://example.com/"], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, exitCodes[type], `${type}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "", type)
        assert.match(ran.stderr, new RegExp(`^xrio: ${type}: `), type)
        const json = yield* xrio(["map", "https://example.com/", "--json"], { engine: { url: engine.url, key } })
        assert.strictEqual(json.code, exitCodes[type], type)
        const body = JSON.parse(json.stdout)
        assert.deepStrictEqual([body.error.type, body.error.requestId], [type, "the Engine's request"])
      }
    }))

  it.effect("exports its client span with the route alone, and neither the URL's secrets nor a rule", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* standIn(answering(200, mapped))
      const ran = yield* xrio([
        "map",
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
      // The URL and the rules went to the Engine in the request's body, and the span names the route the body went to.
      assert.deepInclude(engine.taken[0]?.body, { include: ["/RULESECRET7741"], exclude: ["/RULESECRET6630"] })
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, `{"key":"url.path","value":{"stringValue":"/v1/map"}}`)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (
        const secret of ["URLSECRET5821", "FRAGSECRET5821", "RULESECRET7741", "RULESECRET6630", key]
      ) {
        assert.notInclude(everything, secret)
        assert.notInclude(ran.stderr, secret)
      }
    }).pipe(isolated))

  layer(listening.pipe(Layer.provideMerge(mappingEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("maps through the Engine's REST API, and exits with the error's code when the Map fails", () =>
      Effect.gen(function*() {
        const engine = { url: `http://127.0.0.1:${yield* listenerPort}`, key }
        const ran = yield* xrio(["map", `${mappedSite}/`], { engine })
        assert.strictEqual(ran.code, 0, ran.stderr)
        // Each once, in the order of their text, none that robots.txt disallows.
        assert.strictEqual(
          ran.stdout,
          [`${mappedSite}/`, `${mappedSite}/a`, `${mappedSite}/b`, `${mappedSite}/d`, ""].join("\n")
        )
        assert.strictEqual(ran.stderr, "")
        const limited = yield* xrio(["map", `${mappedSite}/`, "--limit", "2"], { engine })
        assert.strictEqual(limited.code, 0, limited.stderr)
        assert.lengthOf(limited.stdout.trimEnd().split("\n"), 2)
        assert.match(limited.stderr, /^xrio: The Map ended at its limit of 2 URLs/u)
        const refused = yield* xrio(["map", `${refusedSite}/`], { engine })
        assert.strictEqual(refused.code, exitCodes.blocked, refused.stderr)
        assert.strictEqual(refused.stdout, "")
        assert.match(refused.stderr, /^xrio: blocked: /u)
        const unreachable = yield* xrio(["map", `${unreachableSite}/`], { engine })
        assert.strictEqual(unreachable.code, exitCodes.navigation_failed, unreachable.stderr)
        assert.match(unreachable.stderr, /^xrio: navigation_failed: The robots\.txt of /u)
      }))
  })
})
