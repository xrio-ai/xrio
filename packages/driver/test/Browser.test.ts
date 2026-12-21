// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Path,
  PlatformError,
  References,
  Schedule,
  Stream
} from "effect"
import { execFileSync } from "node:child_process"
import { closeSync, constants as fileConstants, openSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as UserNamespaces from "../src/UserNamespaces.ts"
import { exportedSpans } from "./ExportedSpans.ts"
import * as Launcher from "./Launcher.ts"
import {
  type HostSigns,
  noUsableSandboxKept,
  noUsableSandboxOutput,
  noUsableSandboxScript,
  procWith,
  restrictedHost,
  statusWithSeccomp,
  unrestrictedHost
} from "./RestrictedHost.ts"
import { browserScript, buildStandInsFirst, nodeProgram, standInBrowser } from "./StandInBrowser.ts"

buildStandInsFirst()

/**
 * Whether this system starts no shell script by its `#!` line, as Windows
 * does not: the cases whose stand-in browser is one (`browserScript`) run on
 * Linux and macOS alone.
 */
const startsNoScript = process.platform === "win32"

/** Whether this system makes no named pipe with `mkfifo`, as Windows does not: the cases of a read held on one run elsewhere. */
const makesNoFifo = process.platform === "win32"

/** How a named pipe's writer is opened without waiting: it fails, rather than waits, where no reader has it open. */
const writeNow = fileConstants.O_WRONLY | fileConstants.O_NONBLOCK

const options: Browser.LaunchOptions = {
  executablePath: "/nonexistent/xrio-browser",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
}

/**
 * `Browser.launch`, which on Windows makes its directory, and sweeps what
 * earlier launches left, in a `LOCALAPPDATA` of the case's own
 * (`Launcher.ownLocalAppData`), never in the user's own. That folder goes
 * with the launch's scope: a case that reads what the close leaves takes its
 * own folder first, and launches with `Browser.launch`.
 */
const launch = Effect.fn("launch")(function*(launchOptions: Browser.LaunchOptions) {
  // A folder that cannot be made fails the case, not the launch.
  if (process.platform === "win32") yield* Effect.orDie(Launcher.ownLocalAppData())
  return yield* Browser.launch(launchOptions)
})

/**
 * A read of a browser's file in `folder` that holds one of Node's threads for
 * files until released, as a read of a share that stalls does: an open of
 * the named pipe `name`, made there, with no writer, which waits for one.
 * `release` opens the pipe's writer, which lets the read go on and end, and
 * waits up to 5 s for it to; it runs as the scope closes too, however the
 * case ends.
 */
const heldRead = Effect.fn("heldRead")(function*(folder: string, name: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const pipe = join(folder, name)
  execFileSync("mkfifo", [pipe])
  const finished = yield* Deferred.make<void>()
  // A writer that cannot be opened, as once the read has ended and no reader has the pipe open, is not needed.
  const release = Effect.ignore(Effect.try(() => closeSync(openSync(pipe, writeNow)))).pipe(
    Effect.andThen(Deferred.await(finished)),
    Effect.timeout("5 seconds")
  )
  yield* Effect.addFinalizer(() => Effect.ignore(release))
  const read = () =>
    Effect.scoped(Effect.flatMap(fileSystem.open(pipe), (file) => file.readAlloc(1))).pipe(
      Effect.as(true),
      Effect.ensuring(Deferred.succeed(finished, undefined))
    )
  return { read, release }
})

/** Why a launch of the browser at `executablePath` failed, its file read by `readProgramFile`, within 200 ms. */
const launchedReading = (executablePath: string, readProgramFile: typeof Browser.readProgramFile) =>
  Effect.flip(launch({ ...options, executablePath, startTimeout: "200 millis", readProgramFile }))

/**
 * Two launches of two browsers in `folder`, each refused once its read of the
 * browser's file (`heldRead`) has waited past its limit, and so left behind.
 * Gives each read, with the path of its browser.
 */
const leftBehindReads = Effect.fn("leftBehindReads")(function*(folder: string) {
  const leftBehind = Effect.fn(function*(name: string) {
    const executablePath = join(folder, name)
    const held = yield* heldRead(folder, `${name}-pipe`)
    assert.strictEqual(
      (yield* launchedReading(executablePath, held.read)).message,
      `Could not start the browser at ${executablePath}: its file could not be read within 200ms`
    )
    return { ...held, executablePath }
  })
  return [yield* leftBehind("first"), yield* leftBehind("second")] as const
})

/**
 * What a browser `launch` starts, with `launchOptions` beside the test's
 * own, finds at `path` in its user data directory, or `none`.
 */
const userDataFile = (path: string, launchOptions: Partial<Browser.LaunchOptions> = {}) =>
  Effect.gen(function*() {
    const executablePath = yield* browserScript([
      "for argument; do case $argument in --user-data-dir=*) directory=${argument#--user-data-dir=} ;; esac; done",
      `cat "$directory/${path}" >&2 2>/dev/null || echo none >&2`,
      "exit 1"
    ].join("\n"))
    return (yield* Effect.flip(launch({ ...options, ...launchOptions, executablePath }))).stderr
  })

const webRtcSwitches = (webRtcPolicy: Browser.WebRtcPolicy) =>
  Browser.switches({ ...options, webRtcPolicy }, "/tmp/p").filter((value) =>
    value.startsWith("--webrtc-ip-handling-policy")
  )

const virtualDisplaySwitches = ["--use-angle=swiftshader-webgl", "--ui-toolkit=fallback"]

/** The switches for a browser on the X server of its own, of those started on `platform`. */
const onVirtualDisplay = (headless: boolean, platform: NodeJS.Platform) =>
  Browser.switches({ ...options, headless }, "/tmp/p", platform).filter((value) =>
    virtualDisplaySwitches.includes(value)
  )

describe("switches", () => {
  it("sizes the window, and the screen when headless", () => {
    assert.includeMembers([...Browser.switches(options, "/tmp/p")], [
      "--headless",
      "--window-size=1920,1080",
      "--screen-info={1920x1080}"
    ])
    const headed = Browser.switches({ ...options, headless: false }, "/tmp/p")
    assert.isFalse(headed.some((value) => value.startsWith("--headless") || value.startsWith("--screen-info")))
  })

  it("draws WebGL on Linux, and leaves the desktop toolkit out as headless Chrome does, with windows there", () => {
    assert.deepStrictEqual(onVirtualDisplay(false, "linux"), virtualDisplaySwitches)
    // Headless Chrome leaves the toolkit out itself, but from 159 turns the GPU
    // off without a GL switch, so WebGL needs the switch headless too.
    assert.deepStrictEqual(onVirtualDisplay(true, "linux"), ["--use-angle=swiftshader-webgl"])
    // A desktop has its own graphics and toolkit.
    assert.deepStrictEqual(onVirtualDisplay(false, "darwin"), [])
    assert.deepStrictEqual(onVirtualDisplay(true, "darwin"), [])
    assert.deepStrictEqual(onVirtualDisplay(false, "win32"), [])
  })

  it("sets the WebRTC policy only when it differs from Chrome's default", () => {
    assert.deepStrictEqual(webRtcSwitches("default"), [])
    assert.deepStrictEqual(webRtcSwitches("disable_non_proxied_udp"), [
      "--webrtc-ip-handling-policy=disable_non_proxied_udp"
    ])
  })

  it("stops a GPU process whose sandbox cannot start, headless and with windows", () => {
    assert.include(Browser.switches(options, "/tmp/p"), "--gpu-sandbox-failures-fatal")
    assert.include(Browser.switches({ ...options, headless: false }, "/tmp/p"), "--gpu-sandbox-failures-fatal")
  })

  it("leaves the system's proxy out of the browser's own contexts, on every system", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      assert.include(Browser.switches(options, "/tmp/p", platform), "--no-proxy-server", platform)
      assert.include(
        Browser.switches({ ...options, headless: false }, "/tmp/p", platform),
        "--no-proxy-server",
        platform
      )
    }
  })

  it("passes --disable-backgrounding-occluded-windows on every system, headless and with windows", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      for (const headless of [true, false]) {
        assert.include(
          Browser.switches({ ...options, headless }, "/tmp/p", platform),
          "--disable-backgrounding-occluded-windows",
          `${platform}, headless ${headless}`
        )
      }
    }
  })

  it("keeps Crashpad's database in the user data directory, named by the system's own path", () => {
    assert.include(Browser.switches(options, "/tmp/p", "linux"), "--breakpad-dump-location=/tmp/p/Crash Reports")
    assert.include(
      Browser.switches(options, String.raw`C:\Users\runner\AppData\Local\Temp\xrio-browser-a\user-data`, "win32"),
      String.raw`--breakpad-dump-location=C:\Users\runner\AppData\Local\Temp\xrio-browser-a\user-data\Crash Reports`
    )
  })

  it("never weakens the sandbox, announces automation or opens a debugging port", () => {
    const all = [...Browser.switches(options, "/tmp/p"), ...Browser.switches({ ...options, headless: false }, "/tmp/p")]
    for (
      const forbidden of [
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--enable-automation",
        "--remote-debugging-port",
        "--remote-debugging-address",
        "--disable-blink-features"
      ]
    ) {
      assert.isFalse(all.some((value) => value.startsWith(forbidden)), forbidden)
    }
  })
})

describe("temporaryEnvironment", () => {
  it.effect("gives the browser the launch's temporary directory in the variable its Chromium reads, on Linux and macOS", () =>
    Effect.gen(function*() {
      const directory = "/tmp/xrio-browser-AbCdEf/tmp"
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(directory, "linux"), { TMPDIR: directory })
      // Chromium on macOS reads no `TMPDIR`: without this, it keeps the
      // system's per-user temporary directory.
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(directory, "darwin"), {
        MAC_CHROMIUM_TMPDIR: directory
      })
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(directory, "win32"), {})
    }))

  it.effect("leaves the browser its own when ProcessSingleton's socket would not fit there", () =>
    Effect.gen(function*() {
      // `<directory>/org.chromium.Chromium.XXXXXX/SingletonSocket` takes 45
      // more bytes, and a Unix socket's path on Linux 107 at most: measured,
      // Chromium starts with a 62-byte TMPDIR and stops with a 63-byte one.
      const longest = `/${"d".repeat(61)}`
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(longest, "linux"), { TMPDIR: longest })
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(`${longest}d`, "linux"), {})
      // Counted in bytes: 62 characters, 63 bytes.
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(`/${"d".repeat(60)}é`, "linux"), {})
    }))

  it.effect("leaves the browser its own on macOS only past the longer socket path Chromium binds there", () =>
    Effect.gen(function*() {
      // `<directory>/com.google.chrome.for.testing.XXXXXX/SingletonSocket`
      // takes 53 more bytes, and the socket's path on macOS 253 at most, as
      // Chromium's `process_singleton_posix.cc` binds it.
      const longest = `/${"d".repeat(199)}`
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(longest, "darwin"), { MAC_CHROMIUM_TMPDIR: longest })
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(`${longest}d`, "darwin"), {})
      // A launch's directory in the per-user temporary directory, too long
      // for Linux's socket, fits.
      const perUser = `/var/folders/dd/${"d".repeat(30)}/T/xrio-browser-AbCdEf/tmp`
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(perUser, "linux"), {})
      assert.deepStrictEqual(yield* Browser.temporaryEnvironment(perUser, "darwin"), { MAC_CHROMIUM_TMPDIR: perUser })
    }))
})

describe("xvfbArguments", () => {
  it("makes the screen 24 bits deep, with a cookie, no network listener, and that ends with its last client", () => {
    assert.deepStrictEqual(Browser.xvfbArguments({ width: 1366, height: 768 }, "/tmp/d/Xauthority"), [
      "-displayfd",
      "3",
      "-screen",
      "0",
      "1366x768x24",
      "-auth",
      "/tmp/d/Xauthority",
      "-nolisten",
      "tcp",
      "-terminate"
    ])
  })
})

/** A directory with a file named Xvfb of `mode`, or with none. */
const directoryWith = (mode: number | undefined) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    if (mode !== undefined) {
      yield* fileSystem.writeFileString(join(directory, "Xvfb"), "#!/bin/sh\n")
      yield* fileSystem.chmod(join(directory, "Xvfb"), mode)
    }
    return directory
  })

/** Whether a browser whose PATH is `path` can start with windows on `platform`. */
const availableOn = (path: string, platform: NodeJS.Platform = "linux") =>
  Browser.virtualDisplayAvailable({ PATH: path }, platform)

layer(NodeServices.layer, { excludeTestServices: true })("virtualDisplayAvailable", (it) => {
  // Its fixtures are POSIX paths and permissions, which a Linux PATH lists.
  it.effect.skipIf(process.platform === "win32")(
    "finds Xvfb on Linux in a directory of the browser's PATH, as a file this user may run",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const none = yield* directoryWith(undefined)
        const found = yield* directoryWith(0o755)
        const notExecutable = yield* directoryWith(0o644)
        // An execute bit, but its group's, not this user's, as a file of another user's may be. Root may
        // run any file with an execute bit, so for root this one is found.
        const othersOnly = yield* directoryWith(0o670)
        const root = process.getuid?.() === 0
        const aDirectory = yield* directoryWith(undefined)
        yield* fileSystem.makeDirectory(join(aDirectory, "Xvfb"))
        assert.isTrue(yield* availableOn(`${none}:${found}`))
        for (const path of [none, notExecutable, aDirectory]) assert.isFalse(yield* availableOn(path), path)
        assert.strictEqual(yield* availableOn(othersOnly), root)
        // Elsewhere, a browser's windows open on the user's own display.
        for (const platform of ["darwin", "win32"] as const) assert.isFalse(yield* availableOn(found, platform))
      }).pipe(Effect.scoped)
  )
})

describe("xauthority", () => {
  it("holds one cookie, for any address and display", () => {
    const cookie = Uint8Array.from({ length: 16 }, (_, index) => index)
    assert.deepStrictEqual([...Browser.xauthority(cookie)], [
      0xff,
      0xff,
      0,
      0,
      0,
      0,
      0,
      18,
      ...new TextEncoder().encode("MIT-MAGIC-COOKIE-1"),
      0,
      16,
      ...cookie
    ])
  })
})

/** The features the request settings for `platform` enable for the network service's sandbox. */
const networkSandboxFeatures = (platform: NodeJS.Platform) =>
  Browser.requestSettingsFor(platform).enabledFeatures.filter((feature) => feature.startsWith("NetworkService"))

/** Whether the request settings for `platform` turn off Chrome's unsandboxed restart after a failed launch. */
const keepsSandboxAfterFailedLaunch = (platform: NodeJS.Platform) =>
  Browser.requestSettingsFor(platform).disabledFeatures.includes("RestartNetworkServiceUnsandboxedForFailedLaunch")

describe("requestSettingsFor", () => {
  it("runs the network service in its sandbox, with the fine filter and file allowlist, on Linux only", () => {
    assert.deepStrictEqual(networkSandboxFeatures("linux"), [
      "NetworkServiceSandbox",
      "NetworkServiceSyscallFilter",
      "NetworkServiceFileAllowlist"
    ])
    assert.deepStrictEqual([networkSandboxFeatures("darwin"), networkSandboxFeatures("win32")], [[], []])
  })

  it("keeps a failed launch from turning the network service's sandbox off, on Linux and macOS", () => {
    assert.deepStrictEqual(
      [
        keepsSandboxAfterFailedLaunch("linux"),
        keepsSandboxAfterFailedLaunch("darwin"),
        keepsSandboxAfterFailedLaunch("win32")
      ],
      [true, true, false]
    )
  })
})

describe("requestSwitches", () => {
  it("gives each feature list as one switch, and turns sync off", () => {
    assert.deepStrictEqual(Browser.requestSwitches(Browser.requestSettingsFor("darwin")), [
      "--disable-features=NetworkTimeServiceQuerying,PreconnectToSearch,AimServerRequestOnStartupEnabled,AutofillServerCommunication,WebUIOmniboxPopup,WebUIOmniboxAimPopup,RestartNetworkServiceUnsandboxedForFailedLaunch",
      "--enable-features=AimEligibilityServiceIdentityImprovements:refresh_on_cookie_changes/false",
      "--disable-sync"
    ])
  })

  it("adds no switch for a setting left as Chrome has it", () => {
    assert.deepStrictEqual(Browser.requestSwitches({ disabledFeatures: [], enabledFeatures: [], sync: true }), [])
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("writePreferences", (it) => {
  it.effect("turns the password manager's leak check and the navigation error service off in the default profile, on every platform", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* Browser.writePreferences(directory)
      assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(`${directory}/Default/Preferences`)), {
        profile: { password_manager_leak_detection: false },
        alternate_error_pages: { enabled: false },
        // The system's own path, which on Windows is joined with `\`.
        download: { default_directory: join(directory, "Downloads") },
        savefile: { default_directory: join(directory, "Downloads") }
      })
      assert.strictEqual((yield* fileSystem.stat(`${directory}/Downloads`)).type, "Directory")
    }).pipe(Effect.scoped))
})

describe("profilePreferences", () => {
  // Chromium on Windows failed every download in a folder named with a `/`:
  // its first move of the download's file refused the path.
  it("names the download folder by the system's own path", () => {
    const windows = Browser.profilePreferences(
      String.raw`C:\Users\runner\AppData\Local\Temp\xrio-browser-a\user-data`,
      "win32"
    )
    const downloads = String.raw`C:\Users\runner\AppData\Local\Temp\xrio-browser-a\user-data\Downloads`
    assert.strictEqual(windows.download.default_directory, downloads)
    assert.strictEqual(windows.savefile.default_directory, downloads)
    for (const platform of ["linux", "darwin"] as const) {
      const posix = Browser.profilePreferences("/tmp/xrio-browser-a/user-data", platform)
      assert.strictEqual(posix.download.default_directory, "/tmp/xrio-browser-a/user-data/Downloads", platform)
      assert.strictEqual(posix.savefile.default_directory, "/tmp/xrio-browser-a/user-data/Downloads", platform)
    }
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("prepareUserDataDir", (it) => {
  it.effect("names a Widevine module only where one is given", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const without = yield* fileSystem.makeTempDirectoryScoped()
      yield* Browser.prepareUserDataDir(without)
      assert.isFalse(yield* fileSystem.exists(`${without}/WidevineCdm`))
      const named = yield* fileSystem.makeTempDirectoryScoped()
      yield* Browser.prepareUserDataDir(named, "/modules/4.10.2934.0")
      assert.deepStrictEqual(
        JSON.parse(yield* fileSystem.readFileString(`${named}/WidevineCdm/latest-component-updated-widevine-cdm`)),
        { Path: "/modules/4.10.2934.0" }
      )
      assert.isTrue(yield* fileSystem.exists(`${named}/Default/Preferences`))
    }).pipe(Effect.scoped))

  it.effect("records a hint it could not write on its span with its directory's path cut, as given", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A directory that is not there, under a path that reads as a URL with a password, a raw space in it.
      const userDataDir = `${yield* fileSystem.makeTempDirectoryScoped()}/https:/reader:sample password@example.test/u`
      const { exit, failed, texts } = yield* exportedSpans(Browser.writeWidevineHint(userDataDir, "/modules/4"))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(failed, "Browser.writeWidevineHint")
      assert.notInclude(texts, "sample password")
      assert.notInclude(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "", "sample password")
    }).pipe(Effect.scoped))
})

layer(NodeServices.layer, { excludeTestServices: true })("writeLocalState", (it) => {
  it.effect("leaves Negotiate authentication out on Linux", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* Browser.writeLocalState(directory, "linux")
      assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(`${directory}/Local State`)), {
        auth: { schemes: "basic,digest,ntlm" }
      })
    }).pipe(Effect.scoped))

  it.effect("writes nothing elsewhere", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* Browser.writeLocalState(directory, "darwin")
      yield* Browser.writeLocalState(directory, "win32")
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
    }).pipe(Effect.scoped))
})

describe("searchPathOf", () => {
  it("reads the search path by its name in any letter case on Windows, and as PATH alone elsewhere", () => {
    const spelledAsWindows = Browser.environmentFrom({ Path: "C:\\Windows\\system32", SystemRoot: "C:\\Windows" })
    assert.strictEqual(Browser.searchPathOf(spelledAsWindows, "win32"), "C:\\Windows\\system32")
    assert.isUndefined(Browser.searchPathOf(spelledAsWindows, "linux"))
    const spelledAsLinux = Browser.environmentFrom({ PATH: "/usr/bin" })
    assert.strictEqual(Browser.searchPathOf(spelledAsLinux, "win32"), "/usr/bin")
    assert.strictEqual(Browser.searchPathOf(spelledAsLinux, "linux"), "/usr/bin")
    assert.isUndefined(Browser.searchPathOf({}, "win32"))
  })
})

describe("environmentFrom", () => {
  it("keeps what a browser needs and drops everything else", () => {
    const environment = Browser.environmentFrom({
      PATH: "/usr/bin",
      HOME: "/home/xrio",
      XDG_RUNTIME_DIR: "/run/user/1000",
      LC_ALL: "en_US.UTF-8",
      // Windows spells names in mixed case.
      SystemRoot: "C:\\Windows",
      XRIO_PROXY: "http://user-session-abc:secret@proxy.test:8000",
      AWS_SECRET_ACCESS_KEY: "secret",
      TZ: undefined
    })
    assert.deepStrictEqual(environment, {
      PATH: "/usr/bin",
      HOME: "/home/xrio",
      XDG_RUNTIME_DIR: "/run/user/1000",
      LC_ALL: "en_US.UTF-8",
      SystemRoot: "C:\\Windows"
    })
  })
})

/** `effect` on a host whose `/proc` holds `signs` (`UserNamespaces.ProcRoot`). */
const onHost = <A, E, R>(signs: HostSigns, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(procWith(signs), (root) => Effect.provideService(effect, UserNamespaces.ProcRoot, root))

/** A path for a file in a temporary directory, removed with the scope. */
const temporaryFile = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser.log")
})

/** The platform's file system, except that the first write to each file it opens fails, as on a full disk. */
const firstWriteFails = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const failing: FileSystem.FileSystem["open"] = (path, openOptions) =>
      Effect.map(fileSystem.open(path, openOptions), (file) => {
        let failed = false
        const writeAll = (buffer: Uint8Array) => {
          if (failed) return file.writeAll(buffer)
          failed = true
          return Effect.fail(PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "writeAll",
            description: "No space left on device"
          }))
        }
        return new Proxy(file, {
          get: (target, key, receiver) => key === "writeAll" ? writeAll : Reflect.get(target, key, receiver)
        })
      })
    return { ...fileSystem, open: failing }
  })
).pipe(Layer.provide(NodeServices.layer))

layer(NodeServices.layer, { excludeTestServices: true })("launch", (it) => {
  it.effect("fails when the executable does not exist", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(launch(options))
      assert.strictEqual(error._tag, "BrowserLaunchError")
      assert.include(error.message, options.executablePath)
    }))

  it.effect("names an executable that names a URL without the URL's secrets, in its message and its cause", () =>
    Effect.gen(function*() {
      const executablePath = "/nonexistent/https://reader:PASSWORD7740@x.test/chrome?token=QUERY8812"
      const error = yield* Effect.flip(launch({ ...options, executablePath }))
      assert.strictEqual(error._tag, "BrowserLaunchError")
      for (const text of [error.message, String(error.cause)]) {
        assert.notInclude(text, "QUERY8812")
        assert.notInclude(text, "PASSWORD7740")
      }
      // A path is no selector, so a fragment goes from any `#`, with no `:` or `/` before it.
      const bare = yield* Effect.flip(
        launch({ ...options, executablePath: "chrome#access_token=FRAGMENT5521" })
      )
      for (const text of [bare.message, String(bare.cause)]) assert.notInclude(text, "FRAGMENT5521")
    }))

  it.effect.skipIf(startsNoScript)(
    "reports what a browser that exits at startup printed",
    () =>
      Effect.gen(function*() {
        const executablePath = yield* browserScript("echo 'No usable sandbox!' >&2\nexit 1")
        // On a host without the restriction, whatever host the test runs on.
        const error = yield* Effect.flip(onHost(unrestrictedHost, launch({ ...options, executablePath })))
        // Its path, and its exit code, since it exited, as a wrapper that exits before it answers does.
        assert.strictEqual(
          error.message,
          `The browser at ${executablePath} did not answer after starting: it exited with 1`
        )
        assert.strictEqual(error.stderr, "No usable sandbox!")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "says the host restricts user namespaces, and what prints the profile, where the browser and every sign say so",
    () =>
      Effect.gen(function*() {
        const executablePath = yield* browserScript(noUsableSandboxScript)
        const error = yield* Effect.flip(onHost(restrictedHost, launch({ ...options, executablePath })))
        // Named though Chromium's line is further back than the lines a launch error keeps. Written out, so that the
        // tests of each interface, which compare with the constant, hold these words.
        assert.strictEqual(
          error.message,
          "The browser's sandbox could not start: this host restricts unprivileged user namespaces, which the sandbox "
            + "needs. An administrator can allow them for the browser with an AppArmor profile: xrio browser "
            + "apparmor-profile, run on this host with the Engine's browser settings, prints it and the commands that "
            + "install it"
        )
        assert.strictEqual(Browser.userNamespacesRestricted, error.message)
        // None of the browser's lines, its stack and registers naming its path, beside a message that names the cause.
        assert.strictEqual(error.stderr, "")
      })
  )

  it.effect.skipIf(startsNoScript)(
    "keeps the message of every other launch failure as it was, on a host with the restriction",
    () =>
      Effect.gen(function*() {
        // The browser printed no such line.
        const other = yield* browserScript("echo 'something else' >&2\nexit 1")
        const failed = yield* Effect.flip(onHost(restrictedHost, launch({ ...options, executablePath: other })))
        assert.strictEqual(failed.message, `The browser at ${other} did not answer after starting: it exited with 1`)
        // A line that only holds the words, as a loader's error naming a folder so called would, is not Chromium's.
        const loaderLine =
          "/opt/No usable sandbox!/chrome: error while loading shared libraries: libnss3.so: cannot open "
          + "shared object file: No such file or directory"
        const loader = yield* browserScript(`printf '%s\\n' '${loaderLine}' >&2\nexit 127`)
        const unloaded = yield* Effect.flip(
          onHost(restrictedHost, launch({ ...options, executablePath: loader }))
        )
        assert.deepStrictEqual([unloaded.message, unloaded.stderr], [
          `The browser at ${loader} did not answer after starting: it exited with 127`,
          loaderLine
        ])
        // The line, and any sign missing: user namespaces off another way, a process in a container's profile or under a
        // seccomp filter, or no restriction.
        const refused = yield* browserScript(noUsableSandboxScript)
        for (
          const signs of [
            { ...restrictedHost, "sys/user/max_user_namespaces": "0\n" },
            { ...restrictedHost, "self/attr/apparmor/current": "docker-default (enforce)\n" },
            { ...restrictedHost, "self/status": statusWithSeccomp(2) },
            unrestrictedHost
          ]
        ) {
          const error = yield* Effect.flip(onHost(signs, launch({ ...options, executablePath: refused })))
          assert.strictEqual(
            error.message,
            `The browser at ${refused} did not answer after starting: it was ended by SIGABRT`,
            JSON.stringify(signs)
          )
        }
      })
  )

  it.effect.skipIf(startsNoScript)(
    "cuts Chromium's line after its first sentence in the lines a launch error keeps and those it logs",
    () =>
      Effect.gen(function*() {
        // Its line among the last a launch error keeps.
        const executablePath = yield* browserScript(`echo '${noUsableSandboxOutput[0]}' >&2\nexit 1`)
        const logged: Array<string> = []
        const logger = Logger.make((entry) => {
          if (entry.fiber.getRef(References.CurrentLogAnnotations)["source"] === "browser") {
            logged.push(String(entry.message))
          }
        })
        const error = yield* Effect.flip(
          onHost(unrestrictedHost, launch({ ...options, executablePath })).pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provideService(References.MinimumLogLevel, "All")
          )
        )
        assert.strictEqual(error.stderr, noUsableSandboxKept)
        assert.include(logged, noUsableSandboxKept)
        for (const line of logged) assert.notInclude(line, "no-sandbox", line)
      })
  )

  it.effect.skipIf(startsNoScript)(
    "names a browser a signal ended before it answered, by the signal",
    () =>
      Effect.gen(function*() {
        const executablePath = yield* browserScript("kill -TERM $$")
        const error = yield* Effect.flip(launch({ ...options, executablePath }))
        assert.strictEqual(
          error.message,
          `The browser at ${executablePath} did not answer after starting: it was ended by SIGTERM`
        )
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser with the request settings, once each",
    () =>
      Effect.gen(function*() {
        const executablePath = yield* browserScript("printf '%s\\n' \"$@\" >&2\nexit 1")
        const error = yield* Effect.flip(launch({ ...options, executablePath }))
        const switches = error.stderr.split("\n")
        for (const expected of Browser.requestSwitches(Browser.requestSettings)) {
          assert.strictEqual(switches.filter((value) => value === expected).length, 1, expected)
        }
        for (const name of ["--disable-features", "--enable-features"]) {
          assert.strictEqual(switches.filter((value) => value.startsWith(`${name}=`)).length, 1, name)
        }
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser in a user data directory with its Local State, on Linux only",
    () =>
      Effect.gen(function*() {
        assert.strictEqual(
          yield* userDataFile("Local State"),
          process.platform === "linux" ? JSON.stringify({ auth: { schemes: "basic,digest,ntlm" } }) : "none"
        )
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser in a user data directory with its default profile's Preferences",
    () =>
      Effect.gen(function*() {
        const preferences = JSON.parse(yield* userDataFile("Default/Preferences"))
        assert.strictEqual(preferences.profile.password_manager_leak_detection, false)
        assert.strictEqual(preferences.alternate_error_pages.enabled, false)
        assert.match(preferences.download.default_directory, /\/xrio-browser-[^/]+\/user-data\/Downloads$/)
        assert.strictEqual(preferences.savefile.default_directory, preferences.download.default_directory)
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser with a Widevine hint file that names the module given, and none without one",
    () =>
      Effect.gen(function*() {
        const hint = "WidevineCdm/latest-component-updated-widevine-cdm"
        assert.deepStrictEqual(JSON.parse(yield* userDataFile(hint, { widevineModule: "/modules/4.10.2934.0" })), {
          Path: "/modules/4.10.2934.0"
        })
        assert.strictEqual(yield* userDataFile(hint), "none")
        assert.strictEqual(yield* userDataFile("WidevineCdm"), "none")
      })
  )

  it.effect.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "gives the browser a temporary directory beside its user data directory, on Linux and macOS",
    () =>
      Effect.gen(function*() {
        // The variable the browser's Chromium reads here.
        const name = process.platform === "darwin" ? "MAC_CHROMIUM_TMPDIR" : "TMPDIR"
        const executablePath = yield* browserScript([
          "for argument; do case $argument in --user-data-dir=*) directory=${argument#--user-data-dir=} ;; esac; done",
          `test -d "$${name}" && printf '%s\\n%s\\n' "$${name}" "$directory" >&2`,
          "exit 1"
        ].join("\n"))
        const environment = { ...options.environment, [name]: tmpdir() }
        const error = yield* Effect.flip(launch({ ...options, environment, executablePath }))
        const [given, userDataDir] = error.stderr.split("\n")
        // Unless this host's temporary directory is too long for one.
        const own = yield* Browser.temporaryEnvironment(join(dirname(userDataDir ?? ""), "tmp"))
        assert.strictEqual(given, own[name] ?? environment[name])
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser with none of the Engine's secrets in its environment, its key and its proxy's among them",
    () =>
      Effect.gen(function*() {
        // As the browser itself, and the crash handler it starts with its own environment, would read it.
        const executablePath = yield* browserScript("env >&2\nexit 1")
        const secrets = {
          XRIO_API_KEY: "SERVERKEYSECRET5531",
          XRIO_PROXY: "http://user:PROXYSECRET7719@proxy.test:8080"
        }
        // In the launching process's own environment, as the Engine's would hold them, so that a launch that let the
        // browser inherit it would be seen.
        const before = Object.fromEntries(Object.keys(secrets).map((name) => [name, process.env[name]]))
        Object.assign(process.env, secrets)
        const error = yield* Effect.flip(
          launch({ ...options, executablePath, environment: Browser.environmentFrom(process.env) })
        ).pipe(
          Effect.ensuring(Effect.sync(() => {
            for (const [name, value] of Object.entries(before)) {
              if (value === undefined) delete process.env[name]
              else process.env[name] = value
            }
          }))
        )
        assert.include(error.stderr, "PATH=")
        for (const [name, value] of Object.entries(secrets)) {
          assert.notInclude(error.stderr, name)
          assert.notInclude(error.stderr, value)
        }
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts the browser with the environment it is given, adding at most its own temporary directory",
    () =>
      Effect.gen(function*() {
        const executablePath = yield* browserScript("echo \"${ONLY-unset} ${HOME-unset}\" >&2\nexit 1")
        const error = yield* Effect.flip(launch({ ...options, executablePath, environment: { ONLY: "this" } }))
        assert.strictEqual(error.stderr, "this unset")
      })
  )

  it.effect(
    "keeps what the browser's processes print while it shuts down in its stderr file",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stderrFile = yield* temporaryFile
        yield* Effect.scoped(launch({ ...options, executablePath: yield* standInBrowser(), stderrFile }))
        assert.strictEqual(
          yield* fileSystem.readFileString(stderrFile),
          `Starting\nAsserted while shutting down\n\n${Browser.stderrKeptInFull}\n`
        )
      }),
    { timeout: 10_000 }
  )

  it.effect(
    "keeps the last lines of a browser whose shutdown waits seconds for the disk",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stderrFile = yield* temporaryFile
        // Its last line comes 6 seconds after it closes its connection, longer
        // than the 5 seconds a kept stderr used to wait for it, as a shutdown
        // whose syncs wait for a busy disk can take.
        const executablePath = yield* standInBrowser(0, 6_000)
        yield* Effect.scoped(launch({ ...options, executablePath, stderrFile }))
        assert.strictEqual(
          yield* fileSystem.readFileString(stderrFile),
          `Starting\nAsserted while shutting down\n\n${Browser.stderrKeptInFull}\n`
        )
      }),
    { timeout: 15_000 }
  )

  // Closing the scope once waited only for the browser to close its
  // connection, which it does while it is still writing its profile, and then
  // killed it. On Windows, the killed browser's files then held its launch's
  // directory, which was left.
  it.effect(
    "lets a browser that closes its connection before it exits exit by itself, then removes its directory",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const exited = join(yield* fileSystem.makeTempDirectoryScoped(), "exited")
        // Exits 2 seconds after it closes its connection, within the 5 seconds it gets.
        const executablePath = yield* standInBrowser(0, 2_000)
        // On Windows a LOCALAPPDATA of the case's own that outlives the launch, so that what its close leaves can be
        // read after it.
        if (process.platform === "win32") yield* Launcher.ownLocalAppData()
        const { userDataDir } = yield* Effect.scoped(Browser.launch({
          ...options,
          executablePath,
          environment: { ...options.environment, STAND_IN_EXITED: exited }
        }))
        assert.isTrue(yield* fileSystem.exists(exited), "the browser exited by itself, not by a kill")
        // On Windows a placeholder takes its path, so that a process of the browser that writes late can put nothing
        // back there.
        if (process.platform === "win32") {
          assert.strictEqual(
            yield* fileSystem.readFileString(dirname(userDataDir)),
            UserDataDir.placeholderText,
            "its launch's directory is removed"
          )
        } else {
          assert.isFalse(yield* fileSystem.exists(dirname(userDataDir)), "its launch's directory is removed")
        }
      }),
    { timeout: 15_000 }
  )

  // On Linux and macOS the spawner's release ends the browser's process
  // group, its child processes with it, right after the browser's close, as
  // it did before the browser's child processes were waited for on Windows:
  // nothing waits for them here, so the release does not wait while the
  // group's number could be given to another.
  it.effect.skipIf(process.platform === "win32")(
    "ends a child process in the browser's group with the release, without waiting for it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const childExited = join(yield* fileSystem.makeTempDirectoryScoped(), "child-exited")
        // Its child would end 3 seconds after it.
        const executablePath = yield* standInBrowser(0, 300, 3_000)
        yield* Effect.scoped(launch({
          ...options,
          executablePath,
          environment: { ...options.environment, STAND_IN_CHILD_EXITED: childExited }
        }))
        // Longer than the child would have taken, had it been left to end by itself.
        yield* Effect.sleep("4 seconds")
        assert.isFalse(yield* fileSystem.exists(childExited), "the child was ended with the browser's group")
      }),
    { timeout: 15_000 }
  )

  // Reading the child processes has a bound of its own, so a browser slow to
  // list them still gets its whole time to close and exit.
  it.effect(
    "gives a browser that never lists its processes its whole time to exit by itself",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const exited = join(yield* fileSystem.makeTempDirectoryScoped(), "exited")
        // Exits 4.5 seconds after it closes its connection, within the 5 seconds
        // it gets, and later than a read inside them leaves it.
        const executablePath = yield* standInBrowser(0, 4_500, undefined, { by: 60_000, from: "target" })
        yield* Effect.scoped(Effect.gen(function*() {
          const browser = yield* launch({
            ...options,
            executablePath,
            environment: { ...options.environment, STAND_IN_EXITED: exited }
          })
          // From here on, it lists its processes late.
          yield* browser.connection.send("Target.createTarget", { url: "about:blank" })
        }))
        assert.isTrue(yield* fileSystem.exists(exited), "the browser exited by itself, not by a kill")
      }),
    { timeout: 20_000 }
  )

  // The child processes are read once the browser answers, which takes up
  // to a second; a launch given up meanwhile, as a Session that runs out of
  // time gives up its browser's, still closes the browser.
  it.effect(
    "lets a browser exit by itself when its launch is interrupted while its processes are read",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const exited = join(yield* fileSystem.makeTempDirectoryScoped(), "exited")
        const stderrFile = yield* temporaryFile
        const executablePath = yield* standInBrowser(0, 2_000, undefined, { by: 60_000, from: "start" })
        const launching = yield* Effect.forkChild(Effect.scoped(launch({
          ...options,
          executablePath,
          stderrFile,
          environment: { ...options.environment, STAND_IN_EXITED: exited }
        })))
        // Interrupted once the browser holds the launch's read of its processes.
        yield* fileSystem.readFileString(stderrFile).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.repeat({
            until: (text) => text.includes("Holding the process list"),
            schedule: Schedule.spaced("10 millis")
          })
        )
        yield* Fiber.interrupt(launching)
        assert.isTrue(yield* fileSystem.exists(exited), "the browser exited by itself, not by a kill")
      }),
    { timeout: 15_000 }
  )

  it.effect("ends its stderr file as incomplete when a write fails, and keeps reading", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stderrFile = yield* temporaryFile
      const executablePath = yield* standInBrowser()
      yield* Effect.scoped(launch({ ...options, executablePath, stderrFile })).pipe(
        Effect.provide(firstWriteFails)
      )
      assert.strictEqual(
        yield* fileSystem.readFileString(stderrFile),
        "Asserted while shutting down\n\n[xrio] stderr incomplete: a write failed: Unknown: FileSystem.writeAll: No space left on device\n"
      )
    }), { timeout: 10_000 })

  it.effect("ends its stderr file as incomplete when reading stderr fails before its end", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stderrFile = yield* temporaryFile
      const stderr = Stream.concat(
        Stream.make(new TextEncoder().encode("Starting\n")),
        Stream.fail(new Error("The pipe broke"))
      )
      yield* Effect.scoped(Effect.flatMap(Browser.keepStderrIn(stderr, stderrFile), ({ finish }) => finish))
      assert.strictEqual(
        yield* fileSystem.readFileString(stderrFile),
        "Starting\n\n[xrio] stderr incomplete: reading failed: Error: The pipe broke\n"
      )
    }))

  it.effect(
    "refuses a browser whose file's read never answers within the start's limit, never starts it, and reads it once",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const marker = path.join(yield* fileSystem.makeTempDirectoryScoped(), "started")
        // A program every system starts, so that a start would be seen on Windows too.
        const executablePath = yield* nodeProgram(
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\nsetTimeout(() => {}, 60000)`
        )
        // A read of the browser's file that, as on a share that stalls, does not answer until released, and cannot be
        // interrupted, as a read in Node's threads cannot be; released as the case ends, however it ends, and then
        // read for real, so that it finishes, which the case waits for, so that it leaves no read behind.
        const released = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(released, undefined).pipe(
            Effect.andThen(Deferred.await(finished)),
            Effect.timeout("5 seconds"),
            Effect.ignore
          )
        )
        let reads = 0
        const readProgramFile = (file: string) =>
          Effect.sync(() => (reads += 1)).pipe(
            Effect.andThen(Effect.uninterruptible(Deferred.await(released))),
            Effect.andThen(Browser.readProgramFile(file)),
            Effect.ensuring(Deferred.succeed(finished, undefined))
          )
        const launched = Effect.flip(
          launch({ ...options, executablePath, startTimeout: "200 millis", readProgramFile })
        )
        const refused = `Could not start the browser at ${executablePath}: its file could not be read within 200ms`
        // Refused while the read still waits, and again by a second launch, which reads nothing more meanwhile.
        assert.strictEqual((yield* launched).message, refused)
        assert.strictEqual((yield* launched).message, refused)
        assert.strictEqual(reads, 1)
        assert.isFalse(yield* fileSystem.exists(marker), "the browser was started")
      }),
    { timeout: 10_000 }
  )

  it.effect.skipIf(makesNoFifo)(
    "refuses a launch at once, naming them, while two earlier reads of browser files are left behind, which leave "
      + "other file work running",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const [first, second] = yield* leftBehindReads(folder)
        // A third browser's launch, whose read would wait as long, is refused at once, before its limit: it reads
        // nothing.
        const third = path.join(folder, "third")
        const refused = yield* launchedReading(third, (yield* heldRead(folder, "third-pipe")).read).pipe(
          Effect.timeoutOrElse({
            duration: "150 millis",
            orElse: () => Effect.die("the third launch was not refused at once")
          })
        )
        assert.strictEqual(
          refused.message,
          `Could not start the browser at ${third}: earlier reads of browser files have not answered: the browser's `
            + `file at ${first.executablePath}; the browser's file at ${second.executablePath}`
        )
        // And the rest of the process's file work goes on, as the removal of a launch's profile does.
        const profile = path.join(folder, "profile")
        yield* fileSystem.makeDirectory(path.join(profile, "Default"), { recursive: true })
        yield* fileSystem.remove(profile, { recursive: true }).pipe(Effect.timeout("2 seconds"))
        assert.isFalse(yield* fileSystem.exists(profile), "the profile was not removed")
      }),
    { timeout: 15_000 }
  )

  it.effect.skipIf(makesNoFifo)(
    "reads a browser's file again once one of two reads left behind has ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const [first] = yield* leftBehindReads(folder)
        yield* first.release
        // Read, and found to be no file, rather than refused.
        const third = path.join(folder, "third")
        assert.strictEqual(
          (yield* launchedReading(third, () => Effect.succeed(false))).message,
          `Could not start the browser at ${third}: it is not a file`
        )
      }),
    { timeout: 15_000 }
  )

  it.effect.skipIf(makesNoFifo)(
    "refuses a browser path that names no file, as a named pipe, without waiting on it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A named pipe with no writer, whose open would wait for one.
        const executablePath = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
        execFileSync("mkfifo", [executablePath])
        // Should an open wait on it after all, a writer, opened as the case ends, lets it go on.
        yield* Effect.addFinalizer(() => Effect.ignore(Effect.try(() => closeSync(openSync(executablePath, writeNow)))))
        // The file system says the path names a file, as it did before a named pipe was put in its place: what the
        // launch acts on is the file it opens, not an earlier look.
        const error = yield* Effect.flip(
          launch({ ...options, executablePath, startTimeout: "10 seconds" }).pipe(
            Effect.updateService(FileSystem.FileSystem, (real) =>
              FileSystem.FileSystem.of({
                ...real,
                stat: (file) =>
                  file === executablePath
                    ? Effect.map(real.stat(file), (info) => ({ ...info, type: "File" as const }))
                    : real.stat(file)
              }))
          )
        )
        assert.strictEqual(error.message, `Could not start the browser at ${executablePath}: it is not a file`)
      })
  )

  it.effect.skipIf(startsNoScript)(
    "starts a browser named by a bare name from the PATH it is given, not the working folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A browser that is found only on the PATH of its environment, by a name no working folder holds, and exits at
        // once, saying so.
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const name = `xrio-on-path-${path.basename(folder)}`
        yield* fileSystem.copyFile(yield* browserScript("echo 'Found on PATH' >&2\nexit 1"), path.join(folder, name))
        yield* fileSystem.chmod(path.join(folder, name), 0o755)
        const error = yield* Effect.flip(launch({
          ...options,
          executablePath: name,
          environment: { ...options.environment, PATH: `${folder}:/usr/bin:/bin` }
        }))
        // Started, so refused as a browser that exited, not as a file the launch could not find.
        assert.include(error.message, "did not answer after starting: it exited with 1")
        assert.strictEqual(error.stderr, "Found on PATH")
      })
  )

  it.effect.skipIf(startsNoScript)(
    "stops a browser that never answers before reporting it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const state = path.join(yield* fileSystem.makeTempDirectoryScoped(), "state")
        // Records its process id and profile directory, then never answers.
        const executablePath = yield* browserScript([
          "for arg in \"$@\"; do case $arg in --user-data-dir=*) profile=${arg#--user-data-dir=};; esac; done",
          `echo "$$ $profile" > '${state}'`,
          "echo 'Starting' >&2",
          "exec sleep 60"
        ].join("\n"))
        const error = yield* Effect.flip(launch({ ...options, executablePath, startTimeout: "200 millis" }))
        // One still running gives no exit code, and the limit it did not answer within.
        assert.strictEqual(error.message, `The browser at ${executablePath} did not answer within 200ms of starting`)
        assert.strictEqual(error.stderr, "Starting")

        // Checked while this test's own scope is still open.
        const [pid = "", profile = ""] = (yield* fileSystem.readFileString(state)).trim().split(" ")
        assert.isFalse(yield* UserDataDir.isRunning(Number(pid)), "the browser process was stopped")
        assert.isFalse(yield* fileSystem.exists(profile), "the profile directory was removed")
      }),
    { timeout: 10_000 }
  )
})
