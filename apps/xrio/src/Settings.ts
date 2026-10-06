// SPDX-License-Identifier: AGPL-3.0-only
import { HttpUrl } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import type { Engine, SessionPool } from "@xrio/engine"
import { Config, Effect, Option, Redacted, Schema } from "effect"
import { type Command, Flag } from "effect/cli"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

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
  browserOwner: Flag.String("browser-owner").pipe(
    Flag.withFallbackConfig(Config.String("XRIO_BROWSER_OWNER_PATH")),
    Flag.optional,
    Flag.withDescription(
      "The native Browser owner (or XRIO_BROWSER_OWNER_PATH); xrio_browser_owner beside --browser by default"
    )
  ),
  stateDirectory: Flag.String("state-directory").pipe(
    Flag.withFallbackConfig(Config.String("XRIO_STORAGE_STATE_DIRECTORY")),
    Flag.withDescription("An existing private Browser ownership state directory (or XRIO_STORAGE_STATE_DIRECTORY)")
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

/**
 * The Proxy Source, `XRIO_PROXY`: a proxy URL whose user name holds
 * `-session-`, and `-country-` to choose countries. It is read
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

/** How to run the owned Linux Engine, from the settings and the Proxy Source. */
export const engineOptions = (
  settings: Settings,
  source: Option.Option<SessionPool.ProxySource>
): typeof Engine.OwnedOptions.Type => ({
  ownerPath: resolve(
    Option.getOrElse(settings.browserOwner, () => join(dirname(resolve(settings.browser)), "xrio_browser_owner"))
  ),
  browser: {
    executablePath: resolve(settings.browser),
    headless: true,
    screen: { width: 1920, height: 1080 },
    environment: Browser.environmentFrom(process.env)
  },
  locationDatabase: settings.locationDatabase,
  ...Option.match(source, { onNone: () => ({}), onSome: (found) => ({ proxySource: found }) }),
  ...Option.match(settings.echoEndpoint, { onNone: () => ({}), onSome: (echoEndpoint) => ({ echoEndpoint }) }),
  allow: settings.allow
})
