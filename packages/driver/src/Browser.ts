// SPDX-License-Identifier: AGPL-3.0-only
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  PlatformError,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomBytes } from "node:crypto"
import { access, constants, open } from "node:fs/promises"
import { connect as connectSocket, type Socket } from "node:net"
import { basename, posix, win32 } from "node:path"
import * as CallerText from "./CallerText.ts"
import * as Connection from "./Connection.ts"
import { CdpTimeout } from "./Errors.ts"
import type { Browser as BrowserDomain } from "./generated/protocol.ts"
import * as PipeTransport from "./PipeTransport.ts"
import { oneAtATime, releaseOnFailure, type StepsLeftBehind } from "./Scopes.ts"
import * as Seccomp from "./Seccomp.ts"
import * as UserDataDir from "./UserDataDir.ts"
import * as UserNamespaces from "./UserNamespaces.ts"

/**
 * The browser could not be started, or did not answer once started. `stderr`
 * holds the browser's last lines of output, which usually say why; it is
 * empty where the message names the cause itself, as for a host that
 * restricts the user namespaces the browser's sandbox needs.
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
  /**
   * The browser to run: a build of Xrio Browser, or Chrome in tests. On Linux,
   * Chrome runs without WebGL or WebGPU in the driver's launches: see
   * `switches`.
   */
  readonly executablePath: string
  /**
   * Run without windows. With windows on Linux, the browser gets an X server
   * of its own: see `virtualDisplay`.
   */
  readonly headless: boolean
  /** The screen and window size presented to pages. */
  readonly screen: { readonly width: number; readonly height: number }
  readonly webRtcPolicy: WebRtcPolicy
  /**
   * The browser's environment variables, exactly, but for those a launch sets:
   * on Linux `TMPDIR` and on macOS `MAC_CHROMIUM_TMPDIR`
   * (`temporaryEnvironment`), and the X server's for a browser with windows
   * (`virtualDisplay`). The X server itself starts with only their `PATH`.
   * Build them with `environmentFrom`, so that the Engine's own secrets stay
   * out.
   */
  readonly environment: Readonly<Record<string, string>>
  /**
   * How long to wait for the browser's file, where `executablePath` names it
   * by a folder, to be opened and its first byte read before it is started,
   * and, the same again, for the browser to answer once started. Defaults to
   * 30 seconds.
   */
  readonly startTimeout?: Duration.Input
  /**
   * A file to keep the browser's stderr in, which the launch otherwise keeps
   * only to explain a failed start: see `keepStderrIn`. Closing the browser
   * then waits for its stderr to end, as `keepStderrIn` says, before killing
   * it.
   */
  readonly stderrFile?: string
  /**
   * The longest message its connection reads from the browser
   * (`Connection.ConnectionOptions`): `Connection.defaultMaxMessageBytes`
   * unless given. An answer longer fails its command, and an event longer
   * ends the connection.
   */
  readonly maxMessageBytes?: Connection.MessageBytes
  /**
   * How the browser's file is read before it is started, where
   * `executablePath` names it by a folder: `readProgramFile` unless given.
   * Another is for tests of a read that never answers, as one of a share
   * that stalls, which no file the tests make can be.
   */
  readonly readProgramFile?: typeof readProgramFile
  /**
   * The folder of a Widevine module the user supplied, by its absolute path,
   * laid out as Chromium's component updater lays one out: its
   * `manifest.json`, and its library under `_platform_specific`. The launch
   * names it in the new user data directory's hint file before the browser
   * starts (`writeWidevineHint`), so that a build with Widevine support loads
   * it from its first start. Without it, nothing is named, and pages see
   * Widevine as unavailable. The caller checks the folder: the browser loads
   * whatever library it holds.
   */
  readonly widevineModule?: string
}

/** A running browser and the connection that controls it. */
export interface Browser {
  readonly connection: Connection.Connection
  readonly version: BrowserDomain.GetVersionResult
  /**
   * The browser's temporary user data directory: its profile, its Sessions'
   * storage, downloads and crash database. It is in a directory of the launch's
   * own (`UserDataDir.make`), beside, on Linux and macOS, the browser's
   * temporary directory (`temporaryEnvironment`). Closing the browser's scope
   * removes the launch's directory, and should the process that launched the
   * browser be killed first, on Linux and macOS a later launch does, where the
   * launch could bind its own socket in that directory: see `launch` and
   * `UserDataDir.make`.
   */
  readonly userDataDir: string
}

/** How long the browser gets to exit by itself before it is killed. */
const closeTimeout = Duration.seconds(5)

/**
 * How long a kept stderr waits for every one of the browser's processes to
 * close it, once the browser has exited or the `closeTimeout` it gets for
 * that has run out. They exit only once the browser's shutdown
 * has synced its profile's files to disk, and on a host whose disk other
 * writes keep busy, each sync waits for the file system's journal. On the
 * build server, whose disk builds write to, shutdowns took a tenth of a
 * second at the median, up to 4.3 seconds beside builds, and up to 9.8 under
 * heavier writes.
 */
const stderrEndTimeout = Duration.seconds(30)

/** How many of the browser's last stderr lines a launch error keeps. */
const stderrLines = 30

/**
 * Chromium's line for a sandbox it cannot start, up to its first sentence:
 * its log prefix, which names it fatal, and the sentence right after it. A
 * line that only holds the words, as a loader's error naming a folder so
 * called does, is not it.
 */
const noUsableSandbox = /^\[[^\]]*:FATAL:[^\]]*\] No usable sandbox!/u

/**
 * The launch error's message for a browser whose sandbox could not start
 * because the host restricts unprivileged user namespaces with AppArmor
 * (`UserNamespaces.restrictedByAppArmor`). It names no path and no setting's
 * value, since the REST API and the MCP server give it to callers who may
 * not be on the host; the command it names prints the profile, with the
 * browser's path, when run on the host with the browser the Engine runs.
 */
export const userNamespacesRestricted = "The browser's sandbox could not start: this host restricts unprivileged "
  + "user namespaces, which the sandbox needs. An administrator can allow them for the browser with an AppArmor "
  + "profile: xrio browser apparmor-profile, run on this host with the Engine's browser settings, prints it and the "
  + "commands that install it"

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
 * The search path `environment` gives a launch, by its variable's name as
 * `platform` reads it: on Windows in any letter case, since Windows reads a
 * variable's name so and gives it as `Path` by default, and elsewhere as
 * `PATH` alone. `environmentFrom` keeps each name as it was spelled, so a
 * lookup of `PATH` alone there finds none.
 */
export const searchPathOf = (
  environment: Readonly<Record<string, string>>,
  platform: NodeJS.Platform
): string | undefined =>
  platform === "win32"
    ? Object.entries(environment).find(([name]) => name.toUpperCase() === "PATH")?.[1]
    : environment["PATH"]

/**
 * How a system's Chromium is given its temporary directory: the variable it
 * reads, and the room the socket its ProcessSingleton makes there takes.
 */
interface TemporaryVariable {
  readonly name: string
  /**
   * How many bytes longer than the directory's path is the socket's:
   * `/<name>.XXXXXX/SingletonSocket`, where the name is
   * `org.chromium.Chromium` on Linux, and on macOS the app's bundle
   * identifier.
   */
  readonly socketSuffix: number
  /** The longest path Chromium binds that socket to, in bytes. */
  readonly longestSocketPath: number
}

/**
 * The systems where a launch gives the browser a temporary directory of its
 * own, each with what its Chromium reads. Windows' Chromium reads `TMP` and
 * `TEMP`, and is given none yet.
 */
const temporaryVariables: Partial<Record<NodeJS.Platform, TemporaryVariable>> = {
  // A Unix socket's `sun_path`, 108 bytes, less the NUL that ends it.
  linux: {
    name: "TMPDIR",
    socketSuffix: "/org.chromium.Chromium.XXXXXX/SingletonSocket".length,
    longestSocketPath: 107
  },
  // The longest bundle identifier of Xrio Browser's (`org.chromium.Chromium`),
  // Chrome's and Chrome for Testing's. Chromium gives the socket's path all of
  // the longest address the kernel takes, `SOCK_MAXADDRLEN`'s 255 bytes less
  // the two before the path, with no NUL, since macOS's own `sun_path` is too
  // short for a path in the per-user temporary directory.
  darwin: {
    name: "MAC_CHROMIUM_TMPDIR",
    socketSuffix: "/com.google.chrome.for.testing.XXXXXX/SingletonSocket".length,
    longestSocketPath: 253
  }
}

/**
 * The environment a launch adds for the browser's temporary directory, given
 * `temporaryDirectory`, a directory of the launch's own beside the user data
 * directory (`UserDataDir.make`). On Linux, that directory as `TMPDIR`, and
 * on macOS as `MAC_CHROMIUM_TMPDIR`, which Chromium reads there in place of
 * the system's per-user temporary directory, so that what Chromium keeps in
 * its temporary directory goes with the launch's other files, by the
 * launch's scope or, should the launching process be killed, by a later
 * launch, where the launch could bind its own socket in its directory
 * (`UserDataDir.make`): on macOS, a `TMPDIR` of 69 bytes or fewer, which the
 * per-user temporary directory is. Chromium writes a download's first file
 * there when the download's directory, a Session's storage, cannot take it,
 * as when it cannot be written to, and that file holds the response's first
 * bytes until Chromium deletes it. A browser killed in the meantime left it,
 * with the page's data, in the system's temporary directory.
 *
 * Nothing, so that the browser keeps the temporary directory it would
 * otherwise use, with a warning, when the socket Chromium's ProcessSingleton
 * makes in that directory would have a path too long, which stops Chromium
 * as it starts; and nothing on other systems, Windows among them, whose
 * Chromium reads other variables (`temporaryVariables`).
 */
export const temporaryEnvironment = Effect.fn("Browser.temporaryEnvironment")(function*(
  temporaryDirectory: string,
  platform: NodeJS.Platform = process.platform
) {
  const none: Record<string, string> = {}
  const variable = temporaryVariables[platform]
  if (variable === undefined) return none
  if (Buffer.byteLength(temporaryDirectory) + variable.socketSuffix > variable.longestSocketPath) {
    yield* Effect.logWarning(
      "The browser keeps the temporary directory it would otherwise use, where a killed browser can leave a download's first bytes"
    ).pipe(
      Effect.annotateLogs({
        directory: temporaryDirectory,
        reason: "its path is too long for the socket Chromium makes in it"
      })
    )
    return none
  }
  return { [variable.name]: temporaryDirectory }
})

/**
 * The path functions of `platform`, for a path the driver hands the browser,
 * so that the path is in that system's own form. On Windows, Chromium does not
 * take a `/` everywhere it takes a `\`: while the download folder in the
 * profile's preferences held one, the first move of each download's file, from
 * the name it is written under to the download's own name, failed with
 * `E_INVALIDARG`, and the download ended interrupted.
 */
const pathsOn = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix)

/** Whether the browser runs on an X server of its own: with windows, on Linux, where a server has no screen. */
const onVirtualDisplay = (options: LaunchOptions, platform: NodeJS.Platform) =>
  !options.headless && platform === "linux"

/**
 * The command-line switches Xrio starts the browser with. Each one is here for
 * a reason, because switches can change what pages observe:
 *
 * - `--remote-debugging-pipe`: control over private pipes, with no port that a
 *   page or another local process could reach.
 * - `--user-data-dir`: a fresh, temporary profile directory.
 * - `--breakpad-dump-location`: Crashpad's crash database in that directory,
 *   so that it goes with it. On Linux and macOS, Chromium otherwise keeps
 *   every launch's database in its default profile's directory, whatever
 *   `--user-data-dir` says. Xrio Browser writes no dumps into it; Chrome
 *   does, and a dump holds the memory of the process it was taken of, pages'
 *   data included. Besides crashes, Chromium takes one when some internal
 *   checks fail, without crashing. On Windows, where Chromium ignores the
 *   switch, the database is already in the user data directory. Pages cannot
 *   observe it.
 * - `--no-first-run`, `--no-default-browser-check`: no first-run pages.
 * - `--disable-background-networking`, `--disable-component-update`:
 *   Chromium's switches against background requests to Google. They do not
 *   stop all of them: `requestSettings` below turns off more, and Xrio
 *   Browser removes the rest. Pages cannot observe either switch.
 * - `--no-proxy-server`: the browser's default context, and a context that
 *   DevTools' own command makes without a proxy, connect directly, whatever
 *   proxy the operating system names. Otherwise, at Windows's default setting
 *   to detect a proxy automatically, Chromium asks the local network for a
 *   proxy file as it starts and again later, by DHCP and by a lookup of
 *   `wpad`: a request of the browser's own, and a host that answers it could
 *   name a proxy for the browser's own requests. A context given its own proxy
 *   over DevTools keeps it. One that Xrio Browser's Session command,
 *   `Xrio.createSessionContext`, makes without a proxy connects directly with
 *   or without the switch, and the Engine makes every Session with that
 *   command, so no page of the Engine's sees a change. A page in a context
 *   the switch takes off the system's proxy can tell, where the two routes
 *   answer differently.
 * - `--password-store=basic`, `--use-mock-keychain`: never ask the operating
 *   system's keyring for access, which would stop a headed browser with a
 *   dialog. Pages cannot observe either.
 * - `--disable-backgrounding-occluded-windows`: a page whose window another
 *   window covers stays visible. A BrowserContext's first page the driver
 *   opens gets a window of its own, a later one joining it as a tab, and
 *   every window opens at the same place, so Sessions' windows overlap.
 *   Where Chromium follows windows' occlusion, as on macOS, headless too, it
 *   counts a window opened where another is open as covered, and that
 *   window's page otherwise turns `hidden` about a second after it loads,
 *   and gets no more animation frames. A real user's foreground tab is not
 *   covered like that. The switch keeps such a page as an uncovered window's
 *   is, in what it reads of its visibility, its animation frames and its
 *   timers. It leaves a page hidden as before where Chromium hides it for
 *   another reason, as in a minimized window. A launch with windows gets it
 *   too, since its windows also open at one place, so there a page whose
 *   window another application covers reads `visible`, where Chrome's reads
 *   `hidden`.
 *   That is the smaller difference: without the switch, the browser's own
 *   windows would hide each other's pages, and a page cannot tell what
 *   covers its window.
 * Xrio Browser's own patch determines `navigator.webdriver`. A launch
 * switch must not hide a missing patch from the Engine or its tests.
 * - `--gpu-sandbox-failures-fatal`: a GPU process whose sandbox cannot start
 *   stops, rather than going on without it. Chromium reads it only on Linux,
 *   where Xrio Browser's GPU sandbox starts in every launch the driver makes.
 *   Pages see it only when that sandbox fails, as it does in Chrome on Linux
 *   in both of the driver's launches: the GPU process stops three times, and
 *   the browser then runs it without GL, so pages get no WebGL and no WebGPU
 *   adapter.
 * - `--webrtc-ip-handling-policy`: Chrome's profile preference for
 *   `WebRtcPolicy`. The similarly named `--force-webrtc-ip-handling-policy`
 *   belongs to content_shell and is ignored by Chrome.
 * - `--window-size`, `--screen-info`: the screen pages see, instead of the
 *   800x600 headless default.
 * - `--use-angle=swiftshader-webgl`, on Linux, headless and with windows:
 *   WebGL on SwiftShader, as every desktop Chrome a Session presents has
 *   WebGL. Without it, headless Chrome turns the GPU off from Chromium 159
 *   unless given `--enable-unsafe-swiftshader`, and Chrome on an X server
 *   without a GPU turns WebGL off, so pages would get no WebGL and no WebGPU
 *   adapter.
 * - With windows on Linux, on the X server `virtualDisplay` starts, as
 *   headless Chrome has it, so that pages read the same either way (the
 *   switch for the X server itself comes with it):
 *   - `--ui-toolkit=fallback`: neither GTK nor Qt, which headless Chrome
 *     does not load. Where the host has one, it would give pages the X
 *     server's keyboard layout, and its desktop settings to the browser.
 */
export const switches = (
  options: LaunchOptions,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform
): ReadonlyArray<string> => {
  const { height, width } = options.screen
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    `--breakpad-dump-location=${pathsOn(platform).join(userDataDir, "Crash Reports")}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--no-proxy-server",
    "--password-store=basic",
    "--use-mock-keychain",
    "--disable-backgrounding-occluded-windows",
    "--gpu-sandbox-failures-fatal",
    ...(options.webRtcPolicy === "default" ? [] : [`--webrtc-ip-handling-policy=${options.webRtcPolicy}`]),
    `--window-size=${width},${height}`,
    ...(options.headless ? ["--headless", `--screen-info={${width}x${height}}`] : []),
    ...(platform === "linux" ? ["--use-angle=swiftshader-webgl"] : []),
    ...(onVirtualDisplay(options, platform) ? ["--ui-toolkit=fallback"] : []),
    "about:blank"
  ]
}

/**
 * An X authority file with one cookie, for any address and display, since
 * Xvfb chooses its display only once started.
 */
export const xauthority = (cookie: Uint8Array): Uint8Array =>
  Uint8Array.from([
    // FamilyWild: any address.
    0xff,
    0xff,
    ...field(new Uint8Array()),
    // No display number: any display.
    ...field(new Uint8Array()),
    ...field(new TextEncoder().encode("MIT-MAGIC-COOKIE-1")),
    ...field(cookie)
  ])

/** A field of an X authority file: its two-byte big-endian length, then its bytes. */
const field = (bytes: Uint8Array) => [bytes.length >> 8, bytes.length & 0xff, ...bytes]

/** Bytes padded with zeros to a multiple of four, as X messages are. */
const padded = (bytes: Uint8Array) => [...bytes, ...Array.from({ length: (4 - bytes.length % 4) % 4 }, () => 0)]

/**
 * What an X client sends first, its connection setup: little-endian,
 * protocol 11.0, with an MIT-MAGIC-COOKIE-1 cookie, or no authorization.
 * The server's answer starts with 1 when it accepts the client.
 */
export const connectionSetup = (cookie?: Uint8Array): Uint8Array => {
  const name = cookie === undefined ? new Uint8Array() : new TextEncoder().encode("MIT-MAGIC-COOKIE-1")
  const data = cookie ?? new Uint8Array()
  return Uint8Array.from([
    0x6c,
    0,
    11,
    0,
    0,
    0,
    name.length,
    0,
    data.length,
    0,
    0,
    0,
    ...padded(name),
    ...padded(data)
  ])
}

/**
 * How `virtualDisplay` starts Xvfb, each argument for a reason:
 *
 * - `-displayfd 3`: the first free display, which Xvfb writes to the pipe.
 * - `-screen 0 <width>x<height>x24`: the screen pages see, 24 bits deep as
 *   headless Chrome reports it. Pages read Xvfb's depth: at 30, `colorDepth`
 *   is 30.
 * - `-auth`: only clients with the cookie connect. Xvfb otherwise accepts
 *   every local user, who could then watch and type into the browser's windows.
 * - `-nolisten tcp`: no listener on the network.
 * - `-terminate`: the server ends once its last client disconnects, rather
 *   than resetting. `virtualDisplay` connects as soon as the server reports
 *   its display and stays connected, so the last client is the launching
 *   process or its browser, whichever ends later: a launching process killed
 *   with SIGKILL, which stops nothing it started, leaves no X server behind
 *   once its browser has gone, except in the moment `virtualDisplay` names.
 */
export const xvfbArguments = (screen: LaunchOptions["screen"], authority: string): ReadonlyArray<string> => [
  "-displayfd",
  "3",
  "-screen",
  "0",
  `${screen.width}x${screen.height}x24`,
  "-auth",
  authority,
  "-nolisten",
  "tcp",
  "-terminate"
]

/** A launch error caused by `cause`. */
const failed = (message: string, stderr = "") => (cause: unknown) => new BrowserLaunchError({ message, stderr, cause })

/**
 * Why the system would not start the browser, as Effect names the reason of
 * its `PlatformError`, such as `PermissionDenied` for a file that may not be
 * run, or `NotFound` for one gone since it was found or whose `#!`
 * interpreter is missing, after a colon: the reason's name alone, never the
 * system's message, which repeats the path.
 */
const launchReason = (cause: PlatformError.PlatformError): string => `: ${cause.reason._tag}`

/**
 * How a browser whose exit code the spawner could not give ended, from its
 * error: by the signal it names, as Node's `exit` event gives one with no
 * code, as `: it was ended by SIGTERM`; nothing for any other error. The
 * signal's name alone, never the error's message, which names the command.
 */
const endedBy = (error: PlatformError.PlatformError): string => {
  const cause = error.reason.cause
  // The spawner's own wording, "Process interrupted due to receipt of signal: 'SIGTERM'", which a test pins, so that
  // an update of Effect that changes it is told.
  const signal = /signal: '(SIG[A-Z0-9]+)'/u.exec(cause instanceof Error ? cause.message : "")?.[1]
  return signal === undefined ? "" : `: it was ended by ${signal}`
}

/** How long a launch waits for the browser's file, and then for the browser to answer, unless told otherwise. */
export const defaultStartTimeout = Duration.seconds(30)

/** How long a browser that did not answer is waited for to give its exit code, should it have exited. */
const exitCodeWait = Duration.millis(100)

/** How long Xvfb gets to tell its display, and then to accept `virtualDisplay`'s connection. */
const displayTimeout = Duration.seconds(10)

/**
 * Reads a process's stderr, which must be read, logging it, keeping its last
 * lines and appending it to `file`, if given. A failed write leaves the
 * reading going, and `writeFailure` says what failed first; `readFailure`
 * says why the reading stopped before the end, if it did.
 */
const keepStderr = Effect.fnUntraced(function*(
  stderr: Stream.Stream<Uint8Array, unknown>,
  source: string,
  file?: FileSystem.File
) {
  const recent = yield* Ref.make<ReadonlyArray<string>>([])
  const writeFailure = yield* Ref.make<string | undefined>(undefined)
  const readFailure = yield* Ref.make<string | undefined>(undefined)
  // Noted as it passes: Chromium follows the line with its stack and crash keys, more lines than `recent` keeps.
  const sandboxUnusable = yield* Ref.make(false)
  const append = (chunk: Uint8Array) =>
    file === undefined ? Effect.void : file.writeAll(chunk).pipe(
      Effect.catch((error) => Ref.update(writeFailure, (first) => first ?? error.message))
    )
  const reader = yield* stderr.pipe(
    Stream.tap(append),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      // Chromium's line for a sandbox it cannot start is kept and logged up to its first sentence. The rest points to
      // Chromium's page on the restriction, which offers lifting it for the whole host, and ends by suggesting the
      // browser run without its sandbox, which no launch does.
      const unusable = noUsableSandbox.exec(line)?.[0]
      const kept = unusable ?? line
      return Effect.all([
        unusable === undefined ? Effect.void : Ref.set(sandboxUnusable, true),
        Ref.update(recent, (lines) => [...lines.slice(1 - stderrLines), kept]),
        Effect.logDebug(kept).pipe(Effect.annotateLogs("source", source))
      ], { discard: true })
    }),
    Effect.catchCause((cause) => Ref.set(readFailure, String(Cause.squash(cause)))),
    Effect.forkScoped
  )
  return {
    // A process that failed has usually just exited: its last words get a moment to arrive.
    lastWords: Effect.andThen(
      Fiber.await(reader).pipe(Effect.timeout("1 second"), Effect.ignore),
      Ref.get(recent).pipe(Effect.map((lines) => lines.join("\n")))
    ),
    /** Whether a line read so far said Chromium's sandbox could not start: read after `lastWords`. */
    sandboxUnusable: Ref.get(sandboxUnusable),
    /** Waits until every process that holds the stderr has closed it. */
    ended: Effect.asVoid(Fiber.await(reader)),
    writeFailure: Ref.get(writeFailure),
    readFailure: Ref.get(readFailure)
  }
})

/**
 * The last line of a stderr file that holds every line the browser's
 * processes wrote. A file that ends otherwise may be missing some.
 */
export const stderrKeptInFull = "[xrio] stderr kept in full"

/**
 * Keeps a browser's stderr, which must be read, in the file at `path`, as it
 * arrives: the native log lines of all its processes, renderers included. A
 * failed write leaves the reading going. Returns the browser's last lines on
 * stderr, for a launch error, whether it said its sandbox could not start
 * (`sandboxUnusable`), and `finish`, to run once the browser has exited, or
 * `closeTimeout` has run out without it, and before
 * it is killed: it waits up to `stderrEndTimeout` for the last lines, an
 * assertion while shutting down among them, then ends the file with
 * `stderrKeptInFull`, or with what may be missing.
 */
export const keepStderrIn = Effect.fn("Browser.keepStderrIn")(function*(
  stderr: Stream.Stream<Uint8Array, unknown>,
  path: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const file = yield* fileSystem.open(path, { flag: "a" }).pipe(
    Effect.mapError(failed(`Could not open ${path} for the browser's stderr`))
  )
  const { ended, lastWords, readFailure, sandboxUnusable, writeFailure } = yield* keepStderr(stderr, "browser", file)
  const finish = Effect.gen(function*() {
    const complete = yield* ended.pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: stderrEndTimeout, orElse: () => Effect.succeed(false) })
    )
    const unread = yield* readFailure
    const unwritten = yield* writeFailure
    const last = unread !== undefined
      ? `[xrio] stderr incomplete: reading failed: ${unread}`
      : unwritten !== undefined
      ? `[xrio] stderr incomplete: a write failed: ${unwritten}`
      : complete
      ? stderrKeptInFull
      : `[xrio] stderr incomplete: still open ${Duration.format(stderrEndTimeout)} after the browser closed`
    // Should this write fail too, the file ends without `stderrKeptInFull` all the same.
    yield* Effect.ignore(file.writeAll(new TextEncoder().encode(`\n${last}\n`)))
  })
  return { lastWords, sandboxUnusable, finish }
})

/** An X server for a browser, and what puts a browser on it. */
export interface VirtualDisplay {
  readonly environment: { readonly DISPLAY: string; readonly XAUTHORITY: string }
  /**
   * `--ozone-platform=x11`: the X server, even in a Wayland session. Chromium
   * would otherwise choose Wayland there, from `XDG_SESSION_TYPE` or a
   * `wayland-0` socket in `XDG_RUNTIME_DIR`, before it considers `DISPLAY`.
   */
  readonly switches: ReadonlyArray<string>
}

/** A client of the X server listening on `socket`, accepted with `cookie`. */
const connectDisplay = Effect.fn("Browser.connectDisplay")((socket: string, cookie: Uint8Array) =>
  Effect.callback<Socket, Error | string>((resume) => {
    const client = connectSocket(socket, () => client.write(connectionSetup(cookie)))
    client.once("data", (reply) => {
      if (reply[0] === 1) return resume(Effect.succeed(client.unref()))
      client.destroy()
      resume(Effect.fail(`answered ${reply[0]} to the cookie`))
    })
    // Kept for the connection's life, not once: Node throws an `error` no
    // listener handles, which would end this process when the server ends.
    client.on("error", (error) => resume(Effect.fail(error)))
    client.once("close", () => resume(Effect.fail("closed the connection without answering")))
    return Effect.sync(() => void client.destroy())
  })
)

/** Whether nothing listens on a socket, so that its server may listen on another. */
const unreachable = (error: Error | string) =>
  typeof error !== "string" && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED")

/**
 * Connects to the X server of `display` with `cookie`, and stays connected
 * until the scope closes. Nothing is asked of the server: the connection is
 * there to be counted among its clients. It connects as libxcb does on
 * Linux, to the server's abstract socket, or, if nothing listens there, to
 * its socket in `/tmp/.X11-unix`, which a server cannot make where that
 * directory is not its to write. It fails if the server has not accepted it
 * within `displayTimeout`.
 */
const holdDisplay = Effect.fn("Browser.holdDisplay")(function*(display: string, cookie: Uint8Array) {
  const socket = `/tmp/.X11-unix/X${display}`
  return yield* Effect.acquireRelease(
    connectDisplay(`\0${socket}`, cookie).pipe(
      Effect.catchIf(unreachable, () => connectDisplay(socket, cookie)),
      Effect.timeoutOrElse({
        duration: displayTimeout,
        orElse: () => Effect.fail(`no answer within ${Duration.format(displayTimeout)}`)
      })
    ),
    (client) => Effect.sync(() => void client.destroy())
  )
})

/**
 * The environment Xvfb starts with: of the browser's `environment`, only
 * `PATH`, by which it is found. Xvfb needs no other variable, and the
 * Engine's environment holds credentials, which would outlive the browser
 * in a record of Xvfb's crash: on Linux, a crash collector such as
 * systemd-coredump records the crashing process's environment, where its
 * user can read it.
 */
const xvfbEnvironment = (environment: LaunchOptions["environment"]): Record<string, string> => {
  const path = environment["PATH"]
  return path === undefined ? {} : { PATH: path }
}

/**
 * The directories in which a program run by name is looked for with no
 * `PATH`: the C library's defaults, as glibc's `execvp` has them.
 */
const defaultPath = "/bin:/usr/bin"

/**
 * Whether this process's user may run the file at `path`. Node's own
 * `access`, since the `FileSystem` service checks reading and writing but
 * not running.
 */
const executable = (path: string) =>
  Effect.tryPromise(() => access(path, constants.X_OK)).pipe(Effect.as(true), Effect.orElseSucceed(() => false))

/**
 * Whether a browser with windows can start here with the X server of its own
 * that `virtualDisplay` starts: on Linux, with Xvfb in a directory of the
 * `PATH` of `environment`, the browser's, or of the C library's defaults
 * without one, as a file this process's user may run, as `virtualDisplay`
 * runs it. Elsewhere, where the browser's windows open on the user's own
 * display, false.
 */
export const virtualDisplayAvailable = Effect.fn("Browser.virtualDisplayAvailable")(function*(
  environment: LaunchOptions["environment"],
  platform: NodeJS.Platform = process.platform
) {
  if (platform !== "linux") return false
  const fileSystem = yield* FileSystem.FileSystem
  // An empty entry is the working directory, as `execvp` reads it.
  const directories = (environment["PATH"] ?? defaultPath).split(":").map((directory) => directory || ".")
  for (const directory of directories) {
    const info = yield* fileSystem.stat(`${directory}/Xvfb`).pipe(Effect.option)
    if (info._tag === "Some" && info.value.type === "File" && (yield* executable(`${directory}/Xvfb`))) return true
  }
  return false
})

/**
 * Whether no process is left in the process group numbered `processId`,
 * asked with signal 0, which delivers nothing: the system answers ESRCH only
 * when no process is in that group. Any other answer, success or EPERM, is a
 * group that still holds the number.
 */
const groupEnded = (processId: number): boolean => {
  try {
    process.kill(-processId, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

/**
 * Starts an X server for a browser with windows on Linux: Xvfb, with a screen
 * of the given size (`xvfbArguments`), and its cookie in `directory`, which
 * only this process's user may read and the browser's network service
 * cannot reach, removed with the browser's files: such as a launch's
 * directory, beside the browser's user data directory. Xvfb is found by the
 * `PATH` of `environment`, the browser's, and starts with that variable
 * alone (`xvfbEnvironment`); with no `PATH` there, it is looked for only in
 * the C library's default directories, `/usr/bin` and `/bin` with glibc,
 * and starts with none. The server stops when the scope closes. Until then
 * this process stays connected to it, from the moment it reports its
 * display, so that, should this process be killed, the server ends by
 * itself once the browser has gone too, or at once if no browser had
 * connected. Killed while the server starts, this process leaves none
 * either: a server that cannot report its display stops. Only a kill in the
 * moment between the report and this process's connection leaves it
 * running. A server that ends before the scope closes, as one that
 * crashes, is released at once rather than with the scope, when no other
 * process is left in its process group: Effect's spawner starts it as the
 * leader of a process group whose number is its process id, and releasing
 * it signals that group by the number, also after the server has ended,
 * when the system may already have given the number to another process.
 */
export const virtualDisplay = Effect.fn("Browser.virtualDisplay")(function*(
  screen: LaunchOptions["screen"],
  directory: string,
  environment: LaunchOptions["environment"]
) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cookie = randomBytes(16)
  const authority = `${directory}/Xauthority`
  yield* fileSystem.writeFile(authority, xauthority(cookie), { mode: 0o600 }).pipe(
    Effect.mapError(failed("Could not write the X server's cookie"))
  )
  // In a scope of its own, closed with the caller's, in its place there, or
  // as soon as the server's group has ended (below).
  const own = yield* Scope.fork(yield* Effect.scope)
  const handle = yield* spawner.spawn(
    ChildProcess.make("Xvfb", xvfbArguments(screen, authority), {
      env: xvfbEnvironment(environment),
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      forceKillAfter: closeTimeout,
      additionalFds: { fd3: { type: "output" } }
    })
  ).pipe(
    Scope.provide(own),
    Effect.mapError(failed("Could not start Xvfb, which a browser with windows needs on Linux"))
  )
  // Released as soon as its end has been collected, when no other process is
  // left in its group: its number is then free, and the release would
  // otherwise wait for the scope. A process still in the group keeps the
  // number, and the server is released with the scope, in its place, so that
  // neither a server a wrapper started and left running nor a helper still
  // writing why a start failed is signaled early. With no input to fail, its
  // exit code settles only once its end has been collected. Its stderr and
  // its display are still read after the release, which closes neither.
  yield* handle.exitCode.pipe(
    Effect.ignore,
    Effect.andThen(Effect.sync(() => groupEnded(handle.pid))),
    Effect.flatMap((ended) => ended ? Scope.close(own, Exit.void) : Effect.void),
    Effect.forkScoped
  )
  const { lastWords } = yield* keepStderr(handle.stderr, "xvfb")

  const display = yield* handle.getOutputFd(3).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.timeoutOrElse({ duration: displayTimeout, orElse: () => Effect.fail("no display within 10 seconds") }),
    Effect.flatMap((line) =>
      line._tag === "Some" ? Effect.succeed(line.value.trim()) : Effect.fail("exited without a display")
    ),
    Effect.catch((cause) =>
      Effect.flatMap(lastWords, (stderr) => Effect.fail(failed("Xvfb did not start", stderr)(cause)))
    )
  )
  yield* holdDisplay(display, cookie).pipe(
    Effect.catch((cause) =>
      Effect.flatMap(lastWords, (stderr) => Effect.fail(failed("Could not connect to Xvfb", stderr)(cause)))
    )
  )
  const virtual: VirtualDisplay = {
    environment: { DISPLAY: `:${display}`, XAUTHORITY: authority },
    switches: ["--ozone-platform=x11"]
  }
  return virtual
})

/**
 * Features and sync settings the browser starts with, most of them against
 * requests it makes on its own.
 */
export interface RequestSettings {
  readonly disabledFeatures: ReadonlyArray<string>
  /** Features to enable, each with its parameters, as `Name:parameter/value`. */
  readonly enabledFeatures: ReadonlyArray<string>
  readonly sync: boolean
}

/**
 * The settings `launch` adds on `platform`, each measured in Xrio Browser and
 * in Chrome of the same version, which found no difference a page on a fresh
 * profile can observe. All but the omnibox popups and the network service's
 * sandbox settings stop requests the browser makes to Google on its own:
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
 * - `AutofillServerCommunication` off: Autofill neither asks Google's server
 *   about the forms of a page, which it did for any page with a form field,
 *   nor uploads votes on a submitted form. Autofill classifies fields by its
 *   own heuristics, as when that server cannot be reached.
 * - `WebUIOmniboxPopup` and `WebUIOmniboxAimPopup` off: a window no longer
 *   loads the omnibox's two popups as it opens. They are pages of Chrome's
 *   own, loaded in a renderer of their own for each profile, so a Session
 *   costs one process less. Should its omnibox ever show suggestions, Chrome
 *   draws them in its earlier popup, in the browser process, and offers no
 *   AI Mode popup. With them on, a browser closed seconds after launch could
 *   see that renderer stop on an assertion: it asks the browser process for
 *   the shared memory it reads their resources into.
 * - Sync off: no spelling dictionary downloaded at startup. Xrio does not
 *   use Chrome sync. Xrio Browser downloads no dictionary at all, so this is
 *   for browsers without its patches, such as Google Chrome.
 * - On Linux, `NetworkServiceSandbox` on: the network service, which makes
 *   every request of the browser and its pages, runs in its sandbox, as it
 *   does by default on macOS; Chromium leaves it out on Linux. With
 *   `NetworkServiceSyscallFilter` and `NetworkServiceFileAllowlist` on, as
 *   they are by default, a seccomp filter limits its system calls, socket
 *   types and socket options, and it opens files only through its broker:
 *   under the user data directory, and the name resolution files in `/etc`
 *   and the targets of their links. Without the first, the filter allows
 *   every system call; without the second, the broker allows every path.
 *   The parity test, which counts filters, cannot tell either from the fine
 *   policy, so both are named here rather than left to their defaults. It
 *   shares the browser's namespaces, and stays in its sandbox only with
 *   `writeLocalState`'s settings. A host can still keep it out, which
 *   `launch` warns of: see `checkNetworkServiceSandbox`.
 * - On Linux and macOS, `RestartNetworkServiceUnsandboxedForFailedLaunch`
 *   off: with it on, once a sandboxed network service fails to start, as
 *   when the browser cannot fork it at its process limit, Chrome silently
 *   starts every later one of that browser without the sandbox. Without the
 *   feature, it starts each one sandboxed, so pages have no network until
 *   one starts. Measured on Linux: a release build that could not fork the
 *   network service retried about a thousand times a second on one core,
 *   with the feature or without it; without it, the first network service
 *   the browser started once it could fork was sandboxed. On Windows, where
 *   the driver also leaves the network service's sandbox to Chrome, the
 *   feature stays on.
 */
export const requestSettingsFor = (platform: NodeJS.Platform): RequestSettings => ({
  disabledFeatures: [
    "NetworkTimeServiceQuerying",
    "PreconnectToSearch",
    "AimServerRequestOnStartupEnabled",
    "AutofillServerCommunication",
    "WebUIOmniboxPopup",
    "WebUIOmniboxAimPopup",
    ...(platform === "linux" || platform === "darwin" ? ["RestartNetworkServiceUnsandboxedForFailedLaunch"] : [])
  ],
  enabledFeatures: [
    "AimEligibilityServiceIdentityImprovements:refresh_on_cookie_changes/false",
    ...(platform === "linux"
      ? ["NetworkServiceSandbox", "NetworkServiceSyscallFilter", "NetworkServiceFileAllowlist"]
      : [])
  ],
  sync: false
})

/** The settings `launch` adds on the platform the driver runs on (`requestSettingsFor`). */
export const requestSettings: RequestSettings = requestSettingsFor(process.platform)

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

/**
 * Writes the `Local State` of a user data directory the browser has not used
 * yet, which it reads as it starts, with the browser-wide settings no switch
 * sets. Nothing on platforms other than Linux. On Linux:
 *
 * - `auth.schemes` is `basic,digest,ntlm`, Chromium's default without
 *   `negotiate`. There, the first server to ask for Negotiate authentication
 *   makes Chromium restart the network service, so that it can load the
 *   Kerberos library, and without its sandbox (`requestSettingsFor`) for the
 *   rest of the browser's life; the restart ends every page's connections.
 *   Chromium answers Negotiate only with the host's own Kerberos credentials,
 *   which it offers a server only on an administrator's allowlist, and the
 *   driver sets none: on a host without credentials, servers saw the same
 *   requests either way.
 */
export const writeLocalState = Effect.fn("Browser.writeLocalState")(function*(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform
) {
  if (platform !== "linux") return
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.writeFileString(
    `${userDataDir}/Local State`,
    JSON.stringify({ auth: { schemes: "basic,digest,ntlm" } })
  )
})

/**
 * The `Preferences` that `writePreferences` writes for the default profile of
 * `userDataDir` on `platform`, with the download folder, `Downloads` in that
 * directory, as that system's path (`pathsOn`).
 */
export const profilePreferences = (userDataDir: string, platform: NodeJS.Platform = process.platform) => {
  const downloads = pathsOn(platform).join(userDataDir, "Downloads")
  return {
    profile: { password_manager_leak_detection: false },
    alternate_error_pages: { enabled: false },
    download: { default_directory: downloads },
    savefile: { default_directory: downloads }
  }
}

/**
 * Writes the `Preferences` of the default profile of a user data directory
 * the browser has not used yet, with the profile's settings no switch sets:
 *
 * - Downloads and saved pages go in that directory, so they leave with the
 *   browser instead of remaining in the host's Downloads folder
 *   (`profilePreferences`). The directory exists before launch because
 *   downloads first write a temporary file there.
 * - `profile.password_manager_leak_detection` off: once a page's password
 *   form is submitted, the password manager no longer sends the credential's
 *   lookup to Google's leak-check server, which it did from the default
 *   profile, from the host's own address. Only this preference and an
 *   enterprise policy decide whether the check runs, whatever Safe
 *   Browsing's protection level. Off-the-record profiles, a Session's among
 *   them, never check. Measured headless against Chrome of the same version,
 *   a page saw the same form, submission and landing page with and without
 *   it.
 * - `alternate_error_pages.enabled` off: Chromium's "use a web service to
 *   help resolve navigation errors", which decides two requests to Google.
 *   After an HTTPS page fails with a protocol error, a certificate error or
 *   a timeout, or takes over 30 seconds to load, the captive portal check
 *   asks `http://connectivitycheck.gstatic.com/generate_204` through the
 *   profile's proxy, in the regular profile and in every off-the-record one,
 *   a Session's among them. After a page's name fails to resolve, the DNS
 *   probes look `google.com` up with the machine's settings and with Google
 *   Public DNS, outside any proxy. Off, neither is sent, and the captive
 *   portal check counts the network as connected, as it would had a check
 *   been answered. A page and the error a navigation reports are the
 *   same either way. Only the browser's own behavior differs: it opens no
 *   login tab for a network that intercepts plain HTTP, and its error page
 *   names the load's own error rather than what the probes found.
 *
 * With the file there before the first start, Chromium no longer counts the
 * profile as new. Measured on Linux, the profile then records no
 * `profile.created_by_version` and marks preinstalled extensions as never to
 * be installed, of which Xrio Browser ships none; its other settings, as it
 * writes them back, are the same. On Windows, from source, it also leaves
 * spellcheck's first language as it is rather than turning it on, and takes
 * two registry values it would otherwise ignore: a profile reset another
 * program asked for, and the incidents Safe Browsing's extended reporting,
 * off by default, has sent.
 */
export const writePreferences = Effect.fn("Browser.writePreferences")(function*(userDataDir: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const preferences = profilePreferences(userDataDir)
  yield* fileSystem.makeDirectory(`${userDataDir}/Default`)
  yield* fileSystem.makeDirectory(preferences.download.default_directory)
  yield* fileSystem.writeFileString(`${userDataDir}/Default/Preferences`, JSON.stringify(preferences))
})

/**
 * Names `module`, a Widevine module's folder, in the hint file of a user
 * data directory the browser has not used yet: `WidevineCdm/latest-
 * component-updated-widevine-cdm`, `{"Path": module}`, the file Chromium's
 * component updater writes once it has installed a module. A build with
 * Widevine support reads it as it starts, on Linux before its zygote, and
 * loads the module it names, whether or not the component updater runs;
 * the driver's launches turn the updater off (`switches`). Read only as the
 * browser starts, so it is written before.
 */
export const writeWidevineHint = Effect.fn("Browser.writeWidevineHint")(function*(
  userDataDir: string,
  module: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.makeDirectory(`${userDataDir}/WidevineCdm`)
  yield* fileSystem.writeFileString(
    `${userDataDir}/WidevineCdm/latest-component-updated-widevine-cdm`,
    JSON.stringify({ Path: module })
  )
}, (written, userDataDir) =>
  // Cut within the span, which the Engine's traces export: the directory is in the system's temporary folder, whose
  // path, as its variable gives it, can read as a URL.
  written.pipe(Effect.mapError((error) => CallerText.withoutPathSecrets(error, userDataDir))))

/**
 * Writes what a user data directory the browser has not used yet starts with:
 * its `Local State` (`writeLocalState`), its default profile's `Preferences`
 * (`writePreferences`), and, where `widevineModule` names a Widevine
 * module's folder, the hint file that names it (`writeWidevineHint`). Every
 * launch that stands for the Engine's calls this.
 */
export const prepareUserDataDir = Effect.fn("Browser.prepareUserDataDir")(function*(
  userDataDir: string,
  widevineModule?: string
) {
  yield* writeLocalState(userDataDir)
  yield* writePreferences(userDataDir)
  if (widevineModule !== undefined) yield* writeWidevineHint(userDataDir, widevineModule)
})

/**
 * How long reading the browser's child processes may take, apart from the
 * `closeTimeout` its close and exit get, so that a browser slow to list them
 * still gets all of that.
 */
const childListTimeout = Duration.seconds(1)

/**
 * Adds the ids of the browser's child processes, as `SystemInfo.getProcessInfo`
 * gives them, to `ids`; adds none if the browser does not answer within
 * `childListTimeout`.
 */
const readChildProcesses = Effect.fn("Browser.readChildProcesses")(
  function*(connection: Connection.Connection, ids: Set<number>) {
    const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {}, { timeout: childListTimeout })
    for (const info of processInfo) if (info.type !== "browser") ids.add(info.id)
  },
  (effect) => Effect.ignore(effect)
)

/**
 * Whether a process has not ended, on Windows: whether it has its exit code
 * yet, asked of Windows with no file read (Node's signal 0).
 */
const childRunning = Effect.fn("Browser.childRunning")(function*(id: number) {
  return yield* Effect.sync(() => {
    try {
      process.kill(id, 0)
      return true
    } catch (error) {
      // EPERM: another user's, still running.
      return error instanceof Error && "code" in error && error.code === "EPERM"
    }
  })
})

/**
 * Waits up to `timeout` for each process `ids` names to end, on Windows, as
 * a closed browser's child processes do once it has ended. Windows ends no
 * process with its parent, and `taskkill.exe`'s kill of the browser's tree
 * reaches none once the browser has exited. Those still running then, by the
 * last look, are logged and left; the removal of the launch's directory,
 * which comes next, logs what they still hold. An id given to another
 * process meanwhile counts as running, which costs at most the wait. On
 * Linux and macOS the spawner's release ends the browser's process group,
 * its child processes with it, so nothing is waited for there.
 */
const childProcessesEnded = Effect.fn("Browser.childProcessesEnded")(
  function*(ids: ReadonlyArray<number>, timeout: Duration.Input) {
    if (ids.length === 0) return
    let left = ids
    yield* Effect.gen(function*() {
      const found = yield* Effect.forEach(left, (id) => Effect.map(childRunning(id), (running) => ({ id, running })))
      left = found.flatMap(({ id, running }) => running ? [id] : [])
      return left.length === 0
    }).pipe(
      Effect.repeat({ until: (ended) => ended, schedule: Schedule.spaced("50 millis") }),
      Effect.timeoutOption(timeout)
    )
    if (left.length > 0) {
      yield* Effect.logWarning("Child processes of the browser were still running after it ended").pipe(
        Effect.annotateLogs({ processes: left.join(", "), waited: Duration.format(Duration.fromInputUnsafe(timeout)) })
      )
    }
  }
)

/** What `SystemInfo.getProcessInfo` calls the network service's process. */
const networkService = "network.mojom.NetworkService"

/**
 * Warns when a thread of the browser's network service, which makes every
 * request of the browser and its pages, runs outside its seccomp filter, by
 * `Seccomp.filtered`. On Linux, where `requestSettingsFor` turns its sandbox
 * on, a host can still keep it out, and Chromium says nothing: a managed
 * policy setting `NetworkServiceSandboxEnabled` to false starts it
 * unsandboxed, and a host without seccomp-BPF starts it without a filter.
 * Either is the host administrator's choice, so the browser keeps running.
 * A network service in its sandbox, and what the check cannot judge, as
 * threads on a kernel before 5.9 inside a container, or cannot read or
 * parse, it logs at debug level only.
 *
 * It reads the network service once the service has answered the browser,
 * as it does when the browser reads the regular profile's cookies: Chromium
 * starts the sandbox before the service's other threads and its connection
 * to the browser. Read as soon as the browser answered, a network service
 * was still starting in one launch of twenty, with one thread and no filter.
 *
 * It sees only the network service the browser starts with: a managed
 * `AuthSchemes` that lists `negotiate` keeps that one sandboxed, and makes
 * Chromium restart it unsandboxed once a server asks for Negotiate.
 */
const checkNetworkServiceSandbox = Effect.fn("Browser.checkNetworkServiceSandbox")(
  function*(connection: Connection.Connection, timeout: Duration.Input) {
    yield* connection.send("Storage.getCookies", {}, { timeout })
    const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {}, { timeout })
    const browserProcess = processInfo.find((info) => info.type === "browser")
    const threads = yield* Effect.forEach(
      processInfo.filter((info) => info.type === networkService),
      (service) => Seccomp.threads(service.id)
    )
    const baseline = browserProcess === undefined ? undefined : yield* Seccomp.ofProcess(browserProcess.id)
    const judged = baseline === undefined ? [] : threads.flat().map((thread) => Seccomp.filtered(baseline, thread))
    const unfiltered = judged.filter((verdict) => verdict === false).length
    const unjudged = judged.filter((verdict) => verdict === undefined).length
    if (unfiltered > 0) {
      yield* Effect.logWarning("The network service runs without its sandbox").pipe(
        Effect.annotateLogs({
          threads: `${unfiltered} of ${judged.length} outside its system call filter`,
          reason:
            "the host keeps it out, as a managed policy setting NetworkServiceSandboxEnabled to false or a host without seccomp-BPF does"
        })
      )
    } else if (judged.length === 0 || unjudged > 0) {
      yield* Effect.logDebug("Could not tell whether the network service runs in its sandbox").pipe(
        Effect.annotateLogs({ threads: `${unjudged} of ${judged.length} unjudged` })
      )
    } else {
      yield* Effect.logDebug("The network service runs in its sandbox").pipe(
        Effect.annotateLogs({ threads: `${judged.length} of ${judged.length} under its system call filter` })
      )
    }
  },
  Effect.catch((error) => Effect.logDebug("Could not check whether the network service runs in its sandbox", error))
)

/**
 * The browser's version from its product, as `Browser.getVersion` gives it,
 * such as `HeadlessChrome/156.0.8078.80`: the part after the name and its
 * slash.
 */
export const versionOfProduct = (product: string): string => product.replace(/^[^/]*\//u, "")

/** Connects over the browser's pipes and waits for it to answer. */
const connect = Effect.fn("Browser.connect")(function*(
  handle: ChildProcessSpawner.ChildProcessHandle,
  startTimeout: Duration.Input,
  maxMessageBytes: Connection.MessageBytes | undefined
) {
  const connection = yield* Connection.make(
    yield* PipeTransport.make(handle),
    maxMessageBytes === undefined ? {} : { maxMessageBytes }
  )
  const version = yield* connection.send("Browser.getVersion", {}, { timeout: startTimeout })
  return { connection, version }
})

/**
 * Whether `path` names its file by a folder, as an absolute or a relative
 * path does, read as this system reads it, rather than by a bare name, which
 * a spawn looks up on the `PATH` it is given.
 */
const namesFolder = (path: string): boolean => basename(path) !== path

/** Effect's reasons for a failure of the file system, by Node's error code, as its own file system gives them. */
const reasonsByCode: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EEXIST: "AlreadyExists",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource",
  ELOOP: "BadResource",
  EBUSY: "Busy"
}

/** A call of Node's file system on `path`, its failure a `PlatformError` with Effect's reason for Node's code. */
const fileCall = <A>(method: string, path: string, call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      PlatformError.systemError({
        _tag: (cause instanceof Error && "code" in cause && typeof cause.code === "string"
          ? reasonsByCode[cause.code]
          : undefined) ?? "Unknown",
        module: "Browser",
        method,
        pathOrDescriptor: path,
        cause
      })
  })

/**
 * Whether the file at `path` is a regular one, read as starting it would:
 * opened, then, where the open file shows it is a regular one, its first
 * byte read. It is opened without waiting, so that a named pipe or a device
 * in its place, even one put there after any earlier look, holds up
 * nothing: Node's `open` takes the flag that does this, which the platform's
 * `FileSystem` does not.
 */
export const readProgramFile = Effect.fn("Browser.readProgramFile")((path: string) =>
  Effect.acquireUseRelease(
    // Undefined where the system has no such flag, as on Windows, where no named pipe is opened by a file's path.
    fileCall("open", path, () => open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))),
    (handle) =>
      Effect.gen(function*() {
        if (!(yield* fileCall("stat", path, () => handle.stat())).isFile()) return false
        yield* fileCall("read", path, () => handle.read(Buffer.alloc(1), 0, 1, 0))
        return true
      }),
    (handle) => Effect.ignore(Effect.tryPromise(() => handle.close()))
  )
)

/**
 * The launch error of a start of the browser at `executablePath` that was
 * refused, since earlier reads of browsers' files, which `refusal` names,
 * were left behind without an answer (`Scopes.oneAtATime`).
 */
export const refusedForReadsLeftBehind = (executablePath: string, refusal: StepsLeftBehind) =>
  new BrowserLaunchError({
    message: `Could not start the browser at ${
      CallerText.withoutPlainTextSecrets(executablePath)
    }: earlier reads of browser files have not answered: ${refusal.steps.join("; ")}`,
    stderr: "",
    cause: undefined
  })

/** The program reads `launch` waits for, one a path at a time (`Scopes.oneAtATime`). */
const programReads = oneAtATime<boolean, PlatformError.PlatformError>()

const start = Effect.fnUntraced(function*(options: LaunchOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const startTimeout = options.startTimeout ?? defaultStartTimeout

  // Where `make` puts the launch's directory, and so where earlier ones are.
  const launchFolder = yield* UserDataDir.launchFolder().pipe(
    Effect.mapError((error) =>
      new BrowserLaunchError({
        message: `A launch on Windows makes its directory in LOCALAPPDATA's Temp folder, and has none: ${error.reason}`,
        stderr: "",
        cause: error
      })
    )
  )
  yield* UserDataDir.removeAbandoned(launchFolder)

  const { launchDirectory, temporaryDirectory, userDataDir } = yield* UserDataDir.make(launchFolder).pipe(
    Effect.mapError((cause) =>
      new BrowserLaunchError({ message: "Could not create the launch's directory", stderr: "", cause })
    )
  )
  const display = onVirtualDisplay(options, process.platform)
    ? yield* virtualDisplay(options.screen, launchDirectory, options.environment)
    : undefined
  yield* prepareUserDataDir(userDataDir, options.widevineModule).pipe(
    Effect.mapError(failed("Could not write the browser's Local State, Preferences and Widevine hint"))
  )
  // The path, as a caller gave it, can name a URL, and the cause's message repeats it, so both are cut as a caller's
  // text is.
  const notStarted = (cause: PlatformError.PlatformError) =>
    new BrowserLaunchError({
      message: `Could not start the browser at ${CallerText.withoutPlainTextSecrets(options.executablePath)}${
        launchReason(cause)
      }`,
      stderr: "",
      cause: CallerText.withoutPathSecrets(cause, options.executablePath)
    })
  // The program's file is opened and read first, within the start's limit:
  // Node's spawn opens it before it returns, with nothing that can stop it,
  // so a file on a share that stalls would hold the launch past any limit.
  // The read runs apart from the launch, so that a read or a close that
  // never answers is left behind, not waited for, and one a path at a time,
  // so that launches of a browser on a share that stalls hold no more than
  // one of Node's threads for files. A file this user may run
  // but not read, and a bare name, which the spawn looks up on the browser's
  // `PATH`, are left to the spawn. A share that stalls between this read and
  // the spawn, or only once the system maps the program, still holds it.
  if (namesFolder(options.executablePath)) {
    const read = options.readProgramFile ?? readProgramFile
    const isFile = yield* programReads(
      options.executablePath,
      `the browser's file at ${CallerText.withoutPlainTextSecrets(options.executablePath)}`,
      read(options.executablePath)
    ).pipe(
      Effect.catchTag(
        "StepsLeftBehind",
        (refusal) => Effect.fail(refusedForReadsLeftBehind(options.executablePath, refusal))
      ),
      Effect.catchTag(
        "PlatformError",
        (cause) => cause.reason._tag === "PermissionDenied" ? Effect.succeed(true) : Effect.fail(notStarted(cause))
      ),
      Effect.timeoutOrElse({
        duration: startTimeout,
        orElse: () =>
          Effect.fail(
            new BrowserLaunchError({
              message: `Could not start the browser at ${
                CallerText.withoutPlainTextSecrets(options.executablePath)
              }: its file could not be read within ${Duration.format(Duration.fromInputUnsafe(startTimeout))}`,
              stderr: "",
              cause: undefined
            })
          )
      })
    )
    if (!isFile) {
      return yield* new BrowserLaunchError({
        message: `Could not start the browser at ${
          CallerText.withoutPlainTextSecrets(options.executablePath)
        }: it is not a file`,
        stderr: "",
        cause: undefined
      })
    }
  }
  // The browser's child processes, read once it answers and again as it
  // closes, so that those known before a lost connection are still waited
  // for. One that starts after the first read, as a network service started
  // again does, is not known once the connection is lost
  // (`UserDataDir.make`'s removal says what that leaves).
  const children = new Set<number>()
  // On Windows, waits for them once the browser has ended
  // (`childProcessesEnded`): its network service has held the profile's
  // files after the browser's exit. Added before the spawn, so that, in
  // reverse order, it runs after the spawner's release, which kills a browser
  // still running with its tree and does nothing to one that has exited, and
  // before the removal of the launch's directory, added before it.
  if (process.platform === "win32") {
    yield* Effect.addFinalizer(() => Effect.suspend(() => childProcessesEnded([...children], closeTimeout)))
  }
  // Releasing the scope stops the browser's whole process group, waiting
  // `forceKillAfter` before it escalates to SIGKILL.
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      options.executablePath,
      [...requestSwitches(requestSettings), ...(display?.switches ?? []), ...switches(options, userDataDir)],
      {
        env: {
          ...options.environment,
          ...yield* temporaryEnvironment(temporaryDirectory),
          ...display?.environment
        },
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
  ).pipe(Effect.mapError(notStarted))

  yield* UserDataDir.recordBrowser(launchDirectory, handle.pid).pipe(
    Effect.mapError(failed("Could not record the browser in its launch's directory"))
  )

  // stderr must be read: a browser whose stderr pipe fills up stops working.
  const { finish, lastWords, sandboxUnusable } = options.stderrFile === undefined
    ? { ...yield* keepStderr(handle.stderr, "browser"), finish: Effect.void }
    : yield* keepStderrIn(handle.stderr, options.stderrFile)

  const connected = yield* connect(handle, startTimeout, options.maxMessageBytes).pipe(
    Effect.catch((cause) =>
      Effect.gen(function*() {
        const stderr = yield* lastWords
        // How it ended, when it has, as a wrapper that exits before it answers does, or one a signal ended, waiting at
        // most `exitCodeWait` for it.
        const ended = yield* handle.exitCode.pipe(
          Effect.map((code) => `: it exited with ${code}`),
          Effect.catch((error) => Effect.succeed(endedBy(error))),
          Effect.timeoutOption(exitCodeWait),
          Effect.map(Option.getOrElse(() => ""))
        )
        // Said only where the browser said its sandbox could not start and every sign of the host's holds. Its lines,
        // then its stack and registers, which name its path, add nothing to the cause; the debug log keeps them.
        const restricted = process.platform === "linux"
          && (yield* sandboxUnusable)
          && (yield* UserNamespaces.restrictedByAppArmor())
        // The limit it ran out of, where it ran out of time rather than closed its pipes, so that a browser too slow
        // to start reads otherwise than one that stopped.
        const when = cause instanceof CdpTimeout
          ? `within ${Duration.format(Duration.fromInputUnsafe(startTimeout))} of starting`
          : "after starting"
        return yield* new BrowserLaunchError(
          restricted ? { message: userNamespacesRestricted, stderr: "", cause } : {
            message: `The browser at ${
              CallerText.withoutPlainTextSecrets(options.executablePath)
            } did not answer ${when}${ended}`,
            stderr,
            cause
          }
        )
      })
    )
  )
  const browser: Browser = { ...connected, userDataDir }

  // Added last, so it runs first: the browser closes itself while the
  // connection is still open, and its own exit is waited for before it would
  // be killed. Its exit, not its connection's close: the browser closes the
  // connection while it is still writing its profile, and on Windows a killed
  // browser's files stay open, or pending deletion, for a time after it ends,
  // so the removal of its launch's directory failed and left it. Its
  // processes' last lines, an assertion while shutting down among them, reach
  // the stderr file before the reading stops.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      yield* readChildProcesses(browser.connection, children)
      yield* browser.connection.send("Browser.close", {}, { timeout: closeTimeout }).pipe(
        Effect.ignore,
        // Ended either way, by itself or, as a test's stand-in can be, by a signal.
        Effect.andThen(Effect.ignore(handle.exitCode)),
        Effect.timeoutOption(closeTimeout)
      )
      yield* finish
    })
  )
  // Read once the finalizer is in place, so that a launch interrupted
  // meanwhile still closes the browser as above.
  yield* readChildProcesses(browser.connection, children)

  if (process.platform === "linux") yield* checkNetworkServiceSandbox(browser.connection, startTimeout)
  return browser
})

/**
 * Starts a browser and connects to it. The browser lives as long as the scope:
 * closing the scope asks the browser to close, waits for it to exit, kills
 * it and its child processes if it has not exited after `closeTimeout`, or
 * with a `stderrFile` after `keepStderrIn` stops waiting for its last lines,
 * and removes the temporary profile. On Windows, once it has ended, it waits
 * up to `closeTimeout` again for the child processes it listed, when it
 * answered and as it closed, to end before the removal, and logs any still
 * running then. If the launch fails, the browser is stopped and the profile's
 * removal attempted before the error is returned. On Windows the kill is `taskkill.exe`'s, from
 * the system folder, of the browser and its child processes; where that
 * folder cannot be read, Windows refuses to start `taskkill.exe`, or
 * `taskkill.exe` exits with an error, Node's own kill stops the browser
 * alone, and its child processes can be left running. First, it removes the
 * temporary profiles left by launchers killed before they could remove them,
 * without waiting for their browsers to close: on Linux and macOS, a
 * profile whose browser is still closing in this PID namespace goes once it
 * has, while this browser runs, and one whose browser runs in another goes
 * at once, behind an empty file; on Windows, in this user's own temporary
 * folder, where it makes its own (`UserDataDir.launchFolder`), one that its launcher held and in
 * which no process keeps a file open any longer goes, behind a placeholder
 * at its path, and one in which a process still does is left to a later
 * launch. See `UserDataDir.removeAbandoned`. On Linux, once the browser
 * answers, it warns if the network service runs without its sandbox: see
 * `checkNetworkServiceSandbox`.
 */
export const launch = Effect.fn("Browser.launch")(function*(options: LaunchOptions) {
  return yield* releaseOnFailure(start(options))
})
