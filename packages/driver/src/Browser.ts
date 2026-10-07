// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Fiber, FileSystem, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Connection from "./Connection.ts"
import type { Browser as BrowserDomain } from "./generated/protocol.ts"
import * as PipeTransport from "./PipeTransport.ts"
import { releaseOnFailure } from "./Scopes.ts"

/**
 * The browser could not be started, or did not answer once started. `stderr`
 * holds the browser's last lines of output, which usually say why (for
 * example, that the operating system offers no usable sandbox).
 */
export class BrowserLaunchError extends Schema.TaggedError<BrowserLaunchError>()("BrowserLaunchError", {
  message: Schema.String,
  stderr: Schema.String,
  cause: Schema.Defect()
}) {}

/**
 * Which network paths WebRTC may use. `disable_non_proxied_udp`
 * is for browsers whose Sessions go through proxies, so that WebRTC can never
 * reveal the host's own address.
 */
export type WebRtcPolicy = "default" | "disable_non_proxied_udp"

/** How to start a browser. */
export interface LaunchOptions {
  /** The browser to run: a build of Xrio Browser, or Chrome in tests. */
  readonly executablePath: string
  /** Run without windows. */
  readonly headless: boolean
  /** The screen and window size presented to pages. */
  readonly screen: { readonly width: number; readonly height: number }
  readonly webRtcPolicy: WebRtcPolicy
  /**
   * The browser's environment variables, exactly. Build them with
   * `environmentFrom`, so that the Engine's own secrets stay out.
   */
  readonly environment: Readonly<Record<string, string>>
  /** How long to wait for the browser to answer once started. Defaults to 30 seconds. */
  readonly startTimeout?: Duration.Input
}

/** A running browser and the connection that controls it. */
export interface Browser {
  readonly connection: Connection.Connection
  readonly version: BrowserDomain.GetVersionResult
}

/** How long the browser gets to exit by itself before it is killed. */
const closeTimeout = Duration.seconds(5)

/** How many of the browser's last stderr lines a launch error keeps. */
const stderrLines = 30

const inheritedVariables = new Set([
  // Everywhere: programs, the home and temporary directories, locale and time zone.
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "TZ",
  // Linux: the display for headed browsers, and fonts.
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "FONTCONFIG_FILE",
  "FONTCONFIG_PATH",
  // Windows: system and profile directories.
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMSPEC",
  "PATHEXT"
])

/**
 * Picks from an environment, usually the Engine's, only the variables a
 * browser needs. Everything else stays out: the Engine's environment holds
 * credentials, and a page that compromised a renderer process could read the
 * environment it inherited.
 */
export const environmentFrom = (source: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => {
      // Windows names are case-insensitive.
      const name = entry[0].toUpperCase()
      return entry[1] !== undefined
        && (inheritedVariables.has(name) || name.startsWith("XDG_") || name.startsWith("LC_"))
    })
  )

/**
 * The command-line switches Xrio starts the browser with. Each one is here for
 * a reason, because switches can change what pages observe:
 *
 * - `--remote-debugging-pipe`: control over private pipes, with no port that a
 *   page or another local process could reach.
 * - `--user-data-dir`: a fresh, temporary profile directory.
 * - `--no-first-run`, `--no-default-browser-check`: no first-run pages.
 * - `--disable-background-networking`, `--disable-component-update`:
 *   Chromium's switches against background requests to Google. They do not
 *   stop all of them: `requestSettings` below turns off more, and Xrio
 *   Browser removes the rest. Pages cannot observe either switch.
 * - `--password-store=basic`, `--use-mock-keychain`: never ask the operating
 *   system's keyring for access, which would stop a headed browser with a
 *   dialog. Pages cannot observe either.
 * Xrio Browser's own patch determines `navigator.webdriver`. A launch
 * switch must not hide a missing patch from the Engine or its tests.
 * - `--webrtc-ip-handling-policy`: Chrome's profile preference for
 *   `WebRtcPolicy`. The similarly named `--force-webrtc-ip-handling-policy`
 *   belongs to content_shell and is ignored by Chrome.
 * - `--window-size`, `--screen-info`: the screen pages see, instead of the
 *   800x600 headless default.
 */
export const switches = (options: LaunchOptions, userDataDir: string): ReadonlyArray<string> => {
  const { height, width } = options.screen
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--password-store=basic",
    "--use-mock-keychain",
    ...(options.webRtcPolicy === "default" ? [] : [`--webrtc-ip-handling-policy=${options.webRtcPolicy}`]),
    `--window-size=${width},${height}`,
    ...(options.headless ? ["--headless", `--screen-info={${width}x${height}}`] : []),
    "about:blank"
  ]
}

/** Features and sync settings that stop requests the browser makes on its own. */
export interface RequestSettings {
  readonly disabledFeatures: ReadonlyArray<string>
  /** Features to enable, each with its parameters, as `Name:parameter/value`. */
  readonly enabledFeatures: ReadonlyArray<string>
  readonly sync: boolean
}

/**
 * The settings `launch` adds against the browser's own requests to Google,
 * each measured in Xrio Browser and in Chrome of the same version, which
 * found no difference a page on a fresh profile can observe:
 *
 * - `NetworkTimeServiceQuerying` off: no network time queries. Certificate
 *   dates are then checked against the system clock alone, which must be
 *   accurate.
 * - `PreconnectToSearch` off: no connection opened ahead of time to the
 *   default search engine.
 * - `AimServerRequestOnStartupEnabled` off, and the cookie refresh of
 *   `AimEligibilityServiceIdentityImprovements` off: no AI Mode eligibility
 *   request at startup or when cookies change. The service still attributes
 *   its answers to the signed-in account; a fresh profile has none.
 * - Sync off: no spelling dictionary downloaded at startup. Xrio does not
 *   use Chrome sync.
 */
export const requestSettings: RequestSettings = {
  disabledFeatures: ["NetworkTimeServiceQuerying", "PreconnectToSearch", "AimServerRequestOnStartupEnabled"],
  enabledFeatures: ["AimEligibilityServiceIdentityImprovements:refresh_on_cookie_changes/false"],
  sync: false
}

/**
 * The switches for request settings: one `--disable-features` and one
 * `--enable-features`, since Chromium keeps only the last of each, and
 * `--disable-sync`, which no later switch can undo.
 */
export const requestSwitches = (settings: RequestSettings): ReadonlyArray<string> => [
  ...(settings.disabledFeatures.length === 0 ? [] : [`--disable-features=${settings.disabledFeatures.join(",")}`]),
  ...(settings.enabledFeatures.length === 0 ? [] : [`--enable-features=${settings.enabledFeatures.join(",")}`]),
  ...(settings.sync ? [] : ["--disable-sync"])
]

/** Connects over the browser's pipes and waits for it to answer. */
const connect = Effect.fn("Browser.connect")(function*(
  handle: ChildProcessSpawner.ChildProcessHandle,
  startTimeout: Duration.Input
) {
  const connection = yield* Connection.make(yield* PipeTransport.make(handle))
  const version = yield* connection.send("Browser.getVersion", {}, { timeout: startTimeout })
  const browser: Browser = { connection, version }
  return browser
})

const start = Effect.fnUntraced(function*(options: LaunchOptions) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-browser-" }).pipe(
    Effect.mapError((cause) =>
      new BrowserLaunchError({ message: "Could not create the browser's profile directory", stderr: "", cause })
    )
  )
  // Releasing the scope stops the browser's whole process group, waiting
  // `forceKillAfter` before it escalates to SIGKILL.
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      options.executablePath,
      [...requestSwitches(requestSettings), ...switches(options, userDataDir)],
      {
        env: options.environment,
        extendEnv: false,
        stdin: "ignore",
        stdout: "ignore",
        forceKillAfter: closeTimeout,
        additionalFds: {
          [`fd${PipeTransport.commandFd}`]: { type: "input" },
          [`fd${PipeTransport.eventFd}`]: { type: "output" }
        }
      }
    )
  ).pipe(
    Effect.mapError((cause) =>
      new BrowserLaunchError({ message: `Could not start the browser at ${options.executablePath}`, stderr: "", cause })
    )
  )

  // stderr must be read: a browser whose stderr pipe fills up stops working.
  const recentStderr = yield* Ref.make<ReadonlyArray<string>>([])
  const stderrReader = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.andThen(
        Ref.update(recentStderr, (lines) => [...lines.slice(1 - stderrLines), line]),
        Effect.logDebug(line).pipe(Effect.annotateLogs("source", "browser"))
      )
    ),
    Effect.ignore,
    Effect.forkScoped
  )

  const browser = yield* connect(handle, options.startTimeout ?? "30 seconds").pipe(
    Effect.catch((cause) =>
      Effect.gen(function*() {
        // A browser that failed to start has usually just exited: give its
        // last words a moment to arrive.
        yield* Fiber.await(stderrReader).pipe(Effect.timeout("1 second"), Effect.ignore)
        const stderr = (yield* Ref.get(recentStderr)).join("\n")
        return yield* new BrowserLaunchError({ message: "The browser did not answer after starting", stderr, cause })
      })
    )
  )

  // Added last, so it runs first: the browser closes itself while the
  // connection is still open.
  yield* Effect.addFinalizer(() =>
    browser.connection.send("Browser.close", {}, { timeout: closeTimeout }).pipe(
      Effect.ignore,
      Effect.andThen(browser.connection.closed),
      Effect.timeout(closeTimeout),
      Effect.ignore
    )
  )

  return browser
})

/**
 * Starts a browser and connects to it. The browser lives as long as the scope:
 * closing the scope asks the browser to close, kills it and its child
 * processes if they have not exited after `closeTimeout`, and removes the
 * temporary profile. If the launch fails, all of that happens before the
 * error is returned.
 */
export const launch = Effect.fn("Browser.launch")(function*(options: LaunchOptions) {
  return yield* releaseOnFailure(start(options))
})
