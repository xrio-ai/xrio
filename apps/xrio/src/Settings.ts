// SPDX-License-Identifier: AGPL-3.0-only
import { CountryCode, HttpUrl } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import type { Engine, SessionPool } from "@xrio/engine"
import { Config, Effect, Option, Redacted, Schema } from "effect"
import { type Command, Flag } from "effect/cli"
import { homedir } from "node:os"
import { join } from "node:path"

// Where packages/engine/tools/fetch-location-database.sh saves DB-IP Lite City.
const defaultLocationDatabase = Config.String("XDG_CACHE_HOME").pipe(
  Config.withDefault(join(homedir(), ".cache")),
  Config.map((cache) => join(cache, "xrio", "dbip-city-lite.mmdb"))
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
    Flag.withFallbackConfig(Config.String("XRIO_LOCATION_DATABASE").pipe(Config.orElse(() => defaultLocationDatabase))),
    Flag.withDescription(
      "The location database, a MaxMind DB file (or XRIO_LOCATION_DATABASE; by default "
        + "~/.cache/xrio/dbip-city-lite.mmdb, where packages/engine/tools/fetch-location-database.sh saves it)"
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
  allow: Flag.String("allow").pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      "A private destination to let through: a host name, an IP address or a CIDR range; may be repeated"
    )
  )
}

/** The settings read from the flags. */
export type Settings = Command.Command.Config.Infer<typeof settingsFlags>

/** A setting in the environment cannot be used. */
class SettingProblem extends Schema.TaggedError<SettingProblem>()("SettingProblem", {
  message: Schema.String
}) {}

const decodeCountry = Schema.decodeUnknownOption(CountryCode)

/** A variable of the environment, unless it is missing or empty. */
const read = (name: string) =>
  Effect.gen(function*() {
    const value = yield* Config.option(Config.Redacted(name))
    return Option.filter(Option.map(value, Redacted.value), (text) => text.trim() !== "")
  }).pipe(Effect.mapError((error) => new SettingProblem({ message: `${name} cannot be read: ${error.message}` })))

/**
 * The Proxy Source, from the environment only, since a command line, with
 * the password in it, is visible to every user of the machine:
 * `XRIO_PROXY_SOURCE`, a gateway's address with `{session}` and `{country}`
 * in its user name, and `XRIO_PROXY_SOURCE_COUNTRY`, the country of Sessions
 * that ask for none. Without the first, or with it empty, Sessions go Direct.
 */
export const proxySource = Effect.gen(function*() {
  const url = yield* read("XRIO_PROXY_SOURCE")
  const country = yield* read("XRIO_PROXY_SOURCE_COUNTRY")
  if (Option.isNone(url)) return Option.none<SessionPool.ProxySource>()
  if (Option.isNone(country)) return Option.some<SessionPool.ProxySource>({ url: url.value })
  const defaultCountry = decodeCountry(country.value.trim().toUpperCase())
  if (Option.isNone(defaultCountry)) {
    return yield* new SettingProblem({
      message: "XRIO_PROXY_SOURCE_COUNTRY is not a two-letter country code, such as US"
    })
  }
  return Option.some<SessionPool.ProxySource>({ url: url.value, defaultCountry: defaultCountry.value })
})

/** How to run the Engine, from the settings and the Proxy Source. */
export const engineOptions = (
  settings: Settings,
  source: Option.Option<SessionPool.ProxySource>
): Engine.EngineOptions => ({
  browser: {
    executablePath: settings.browser,
    headless: true,
    screen: { width: 1920, height: 1080 },
    environment: Browser.environmentFrom(process.env)
  },
  locationDatabase: settings.locationDatabase,
  ...Option.match(source, { onNone: () => ({}), onSome: (found) => ({ proxySource: found }) }),
  ...Option.match(settings.echoEndpoint, { onNone: () => ({}), onSome: (echoEndpoint) => ({ echoEndpoint }) }),
  allow: settings.allow
})
