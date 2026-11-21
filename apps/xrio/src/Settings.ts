// SPDX-License-Identifier: AGPL-3.0-only
import { HttpUrl } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import { Cost, Engine, Relay, type SessionPool, Telemetry } from "@xrio/engine"
import { Config, Effect, type Layer, Option, Redacted, Schema } from "effect"
import { type Command, Flag } from "effect/cli"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

/**
 * A per-user folder of the kind each system gives applications: on macOS,
 * `where.macOS` in `~/Library`; on Linux, and on any other system until it has
 * its own, the directory the XDG Base Directory Specification's variable
 * `where.variable` names, or `where.fallback` in the home folder when it is
 * unset, empty or relative, which the specification says to ignore.
 */
const userFolder = (
  platform: NodeJS.Platform,
  where: { readonly macOS: string; readonly variable: string; readonly fallback: string }
): Config.Config<string> =>
  platform === "darwin"
    ? Config.succeed(join(homedir(), "Library", where.macOS))
    : Config.option(Config.String(where.variable)).pipe(
      Config.map((value) => Option.getOrElse(Option.filter(value, isAbsolute), () => join(homedir(), where.fallback)))
    )

/**
 * Where the location database is by default, in the system's folder for an
 * application's caches, where packages/engine/tools/fetch-location-database.sh
 * saves DB-IP Lite City: `xrio/dbip-city-lite.mmdb` in `~/Library/Caches` on
 * macOS; on Linux, and on any other system until it has its own, in
 * `XDG_CACHE_HOME`, or in `~/.cache` when that is unset, empty or relative.
 */
export const defaultLocationDatabase = (platform: NodeJS.Platform): Config.Config<string> =>
  userFolder(platform, { macOS: "Caches", variable: "XDG_CACHE_HOME", fallback: ".cache" }).pipe(
    Config.map((cache) => join(cache, "xrio", "dbip-city-lite.mmdb"))
  )

/**
 * Where the Engine keeps its state by default, in the system's folder for an
 * application's data: `xrio` in `~/Library/Application Support` on macOS; on
 * Linux, and on any other system until it has its own, such as Windows, in
 * `XDG_DATA_HOME`, or in `~/.local/share` when that is unset, empty or
 * relative.
 */
export const defaultStateDirectory = (platform: NodeJS.Platform): Config.Config<string> =>
  userFolder(platform, { macOS: "Application Support", variable: "XDG_DATA_HOME", fallback: join(".local", "share") })
    .pipe(Config.map((data) => join(data, "xrio")))

/** A maximum age, in whole seconds, as many as milliseconds can count exactly. */
const MaxAgeSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1_000) })
)

/**
 * The settings of the Engine that `xrio` runs, as flags that fall back to
 * environment variables. The Proxy Source is read from the environment only
 * (see `proxySource`).
 */
export const settingsFlags = {
  browser: Flag.String("browser").pipe(
    Flag.withFallbackConfig(Config.String("XRIO_BROWSER_PATH")),
    Flag.withDescription("The browser to run, a build of Xrio Browser (or XRIO_BROWSER_PATH)")
  ),
  locationDatabase: Flag.String("location-database").pipe(
    Flag.withFallbackConfig(
      Config.String("XRIO_LOCATION_DATABASE").pipe(Config.orElse(() => defaultLocationDatabase(process.platform)))
    ),
    Flag.withDescription(
      "The location database, a MaxMind DB file (or XRIO_LOCATION_DATABASE; by default xrio/dbip-city-lite.mmdb "
        + "in ~/Library/Caches on macOS and in XDG_CACHE_HOME or ~/.cache on Linux, where "
        + "packages/engine/tools/fetch-location-database.sh saves it)"
    )
  ),
  stateDirectory: Flag.String("state-directory").pipe(
    Flag.withFallbackConfig(
      Config.String("XRIO_STATE_DIRECTORY").pipe(Config.orElse(() => defaultStateDirectory(process.platform)))
    ),
    Flag.withDescription(
      "Where the Engine keeps its state, such as Playbooks, cached pages and jobs, private to this user "
        + "(or XRIO_STATE_DIRECTORY; by "
        + "default xrio in ~/Library/Application Support on macOS and in XDG_DATA_HOME or ~/.local/share on Linux)"
    )
  ),
  maxAge: Flag.Int("max-age").pipe(
    Flag.withSchema(MaxAgeSeconds),
    Flag.withFallbackConfig(Config.schema(MaxAgeSeconds, "XRIO_MAX_AGE").pipe(Config.withDefault(0))),
    Flag.withDescription(
      "How many seconds old a cached result may be to be returned instead of fetching the page live, and whether "
        + "results are cached: 0, the default, fetches every page live and caches nothing (or XRIO_MAX_AGE)"
    )
  ),
  contentWorkers: Flag.Int("content-workers").pipe(
    Flag.withSchema(Engine.ContentWorkers),
    Flag.withFallbackConfig(Config.schema(Engine.ContentWorkers, "XRIO_CONTENT_WORKERS")),
    Flag.optional,
    Flag.withDescription(
      "How many worker processes turn pages into Formats, from 0 to 64, each with a heap of 2 GiB; by default one "
        + "for each processor but one, at most 4, and no more than fit in half the memory the process may use, its "
        + "container's limit when it has one, each counted at 4 GiB, one at least. A number given is kept, with a "
        + "warning when those workers could take more than half that memory. With 0, pages are read on the Engine's "
        + "own thread, where nothing bounds what reading a page takes but the Engine's own memory, and nothing ends a "
        + "page's reading once it has started, even past its Fetch's time; a small page is read there too when its "
        + "worker is busy or starting, but for the render of a page a worker inspected "
        + "(or XRIO_CONTENT_WORKERS)"
    )
  ),
  maxBodyMiB: Flag.Int("max-body-mib").pipe(
    Flag.withSchema(Engine.MaxBodyMiB),
    Flag.withFallbackConfig(Config.schema(Engine.MaxBodyMiB, "XRIO_MAX_BODY_MIB")),
    Flag.optional,
    Flag.withDescription(
      "The longest body, in MiB, a Fetch reads whole of one response, from 1 to 100: 100 by default. A response "
        + "read whole whose Content-Length is longer, or whose body is once its content encoding is undone, fails as "
        + "an invalid request, and nothing of it is kept. In http Mode every page's body is read whole; in a browser "
        + "Mode, only one that may be a PDF: sent without a type, with an unknown one, or as a PDF, or as a file to "
        + "save that starts as a PDF does. The browser loads any other itself, an HTML page included. One read to be "
        + "handed to the browser, sent without a type, with an unknown one, or as a PDF the browser shows, of over 72 "
        + "MiB within the bound may be read as http Mode reads it, without running, its result's mode then saying "
        + "http. The Fetch request's actions give the cases (or XRIO_MAX_BODY_MIB)"
    )
  ),
  echoEndpoint: Flag.String("echo-endpoint").pipe(
    Flag.withSchema(HttpUrl),
    Flag.withFallbackConfig(Config.schema(HttpUrl, "XRIO_ECHO_ENDPOINT")),
    Flag.optional,
    Flag.withDescription(
      "The IP echo endpoint that tells each Session its Exit IP, an http or https URL (or XRIO_ECHO_ENDPOINT)"
    )
  ),
  nameResolver: Flag.String("name-resolver").pipe(
    Flag.withSchema(Relay.NameResolverUrl),
    Flag.withFallbackConfig(Config.schema(Relay.NameResolverUrl, "XRIO_NAME_RESOLVER")),
    Flag.optional,
    Flag.withDescription(
      "The DNS-over-HTTPS server, an https URL, that the Relay asks through the Proxy Source for the addresses of a "
        + "name the browser must not look up on the machine, which the browser sends the Relay in a name request; "
        + "without it, such a request gets no address through a Proxy Source (or XRIO_NAME_RESOLVER)"
    )
  ),
  allow: Flag.String("allow").pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      "A private destination to let through: a host name, an IP address or a CIDR range; may be repeated"
    )
  ),
  pricePerGigabyte: Flag.Finite("price-per-gigabyte").pipe(
    Flag.withSchema(Cost.Rate),
    Flag.withFallbackConfig(Config.schema(Cost.Rate, "XRIO_PRICE_PER_GIGABYTE")),
    Flag.optional,
    Flag.withDescription(
      "What a gigabyte (1,000,000,000 bytes) of the Proxy Source's traffic costs, in any currency, to estimate "
        + "each result's price, meta.cost.price, with --price-per-browser-hour in the same currency; without "
        + "either, no result has a price, and without a Proxy Source, no traffic is priced "
        + "(or XRIO_PRICE_PER_GIGABYTE)"
    )
  ),
  pricePerBrowserHour: Flag.Finite("price-per-browser-hour").pipe(
    Flag.withSchema(Cost.Rate),
    Flag.withFallbackConfig(Config.schema(Cost.Rate, "XRIO_PRICE_PER_BROWSER_HOUR")),
    Flag.optional,
    Flag.withDescription(
      "What an hour of browser time costs, in any currency, to estimate each result's price, meta.cost.price, "
        + "with --price-per-gigabyte in the same currency; without either, no result has a price "
        + "(or XRIO_PRICE_PER_BROWSER_HOUR)"
    )
  ),
  otlpEndpoint: Flag.String("otlp-endpoint").pipe(
    Flag.withSchema(HttpUrl),
    Flag.withFallbackConfig(Config.schema(HttpUrl, "XRIO_OTLP_ENDPOINT")),
    Flag.optional,
    Flag.withDescription(
      "The OpenTelemetry collector to send the Engine's traces, metrics and logs to, the http or https URL of its "
        + "OTLP/HTTP receiver, such as http://127.0.0.1:4318; without it, no traces, metrics or logs are exported "
        + "(or XRIO_OTLP_ENDPOINT)"
    )
  )
}

/** The settings read from the flags. */
export type Settings = Command.Command.Config.Infer<typeof settingsFlags>

/** A setting in the environment cannot be used. */
class SettingProblem extends Schema.TaggedError<SettingProblem>()("SettingProblem", {
  message: Schema.String
}) {}

/**
 * The Proxy Source, `XRIO_PROXY`: an `http:` or `socks5:` proxy URL whose
 * user name holds `-session-`, and `-country-` to choose countries. It is read
 * from the environment only, since a command line, with the password in it,
 * is visible to every user of the machine. Without it, or with it empty,
 * Sessions go Direct.
 */
export const proxySource = Effect.gen(function*() {
  const value = yield* Config.option(Config.Redacted("XRIO_PROXY"))
  return value.pipe(
    Option.map(Redacted.value),
    Option.filter((url) => url.trim() !== ""),
    Option.map((url): SessionPool.ProxySource => ({ url }))
  )
}).pipe(Effect.mapError((error) => new SettingProblem({ message: `XRIO_PROXY cannot be read: ${error.message}` })))

/**
 * Provides the export of traces, metrics and logs to the collector the
 * settings name, and nothing without one (`Telemetry`).
 */
export const telemetry = (settings: Settings): Layer.Layer<never> =>
  Telemetry.layer(Option.getOrUndefined(settings.otlpEndpoint))

/** The rates the settings give, each one left out unset. */
const ratesOf = (settings: Settings): Cost.RatesSettings => ({
  ...Option.match(settings.pricePerGigabyte, { onNone: () => ({}), onSome: (perGigabyte) => ({ perGigabyte }) }),
  ...Option.match(settings.pricePerBrowserHour, {
    onNone: () => ({}),
    onSome: (perBrowserHour) => ({ perBrowserHour })
  })
})

/** How to run the Engine for one command, from the settings and the Proxy Source. */
export const engineOptions = (
  settings: Settings,
  source: Option.Option<SessionPool.ProxySource>
): Engine.EngineOptions => ({
  browser: {
    executablePath: settings.browser,
    screen: { width: 1920, height: 1080 },
    environment: Browser.environmentFrom(process.env)
  },
  locationDatabase: settings.locationDatabase,
  stateDirectory: settings.stateDirectory,
  maxAgeMs: settings.maxAge * 1_000,
  ...Option.match(settings.contentWorkers, { onNone: () => ({}), onSome: (contentWorkers) => ({ contentWorkers }) }),
  ...Option.match(settings.maxBodyMiB, { onNone: () => ({}), onSome: (maxBodyMiB) => ({ maxBodyMiB }) }),
  // A command that answers one Fetch leaves jobs to an Engine that serves them.
  jobs: { concurrency: 0 },
  ...Option.match(source, { onNone: () => ({}), onSome: (found) => ({ proxySource: found }) }),
  ...Option.match(settings.echoEndpoint, { onNone: () => ({}), onSome: (echoEndpoint) => ({ echoEndpoint }) }),
  ...Option.match(settings.nameResolver, { onNone: () => ({}), onSome: (nameResolver) => ({ nameResolver }) }),
  allow: settings.allow,
  rates: ratesOf(settings)
})
