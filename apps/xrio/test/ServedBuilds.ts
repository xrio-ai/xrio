// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Builds of Xrio Browser as a release list serves them, for the tests of
 * what installs them: a stand-in browser's archive, and a server on
 * 127.0.0.1 of a signed list and each build's archive and location
 * database.
 */
import { type EntryJson, executableOfBuildCarrying, forVersion } from "@xrio-ai/engine/test/BuildFolder"
import { buildEpoch } from "@xrio-ai/engine/test/MaxMindDb"
import { macBundle, macExecutable } from "@xrio-ai/engine/test/ReleaseFiles"
import { signedList } from "@xrio-ai/engine/test/ReleaseSigning"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { type ChildProcess, execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer, type ServerResponse } from "node:http"
import { dirname, win32 } from "node:path"

/** This machine's platform, as a list names a download's. */
export const platform = `${process.platform}-${process.arch}`

/**
 * A stand-in for a browser that says it is `version` when asked, and starts
 * as the Engine starts a browser: it answers each command over the
 * browser's pipes, its version among them, and ends when it is closed.
 */
export const browserScript = (version: string, probe: Probe = "answers") =>
  `#!${process.execPath}
const version = ${JSON.stringify(version)}
const probe = ${JSON.stringify(probe)}
${standIn()}`

/** How a stand-in browser takes the probe the Engine tells Xrio Browser by: it answers, refuses it as Chrome does, or never answers. */
type Probe = "answers" | "refuses" | "is silent"

/** When a stand-in browser answers, and whether it closes when asked. */
interface Timing {
  /** How long it waits before it says its version: none by default. */
  readonly answerAfter?: Duration.Duration | undefined
  /** Whether it takes `Browser.close` as a command it never answers, and goes on running: no by default. */
  readonly ignoresClose?: boolean | undefined
}

/** What a stand-in browser does, once `version` and `probe` are given, at `timing`. */
const standIn = ({ answerAfter = Duration.zero, ignoresClose = false }: Timing = {}) =>
  `const answerAfter = ${Duration.toMillis(answerAfter)}
const ignoresClose = ${JSON.stringify(ignoresClose)}
if (process.argv.includes("--version")) {
  console.log("Chromium " + version)
  process.exit(0)
}
const fs = require("node:fs")
const out = fs.createWriteStream(null, { fd: 4 })
let buffered = ""
const input = fs.createReadStream(null, { fd: 3, encoding: "utf8" })
input.on("data", (chunk) => {
  buffered += chunk
  for (let end = buffered.indexOf("\\0"); end >= 0; end = buffered.indexOf("\\0")) {
    const message = JSON.parse(buffered.slice(0, end))
    buffered = buffered.slice(end + 1)
    // Xrio Browser's own command, which the Engine tells it by: answered, refused as Chrome refuses it, or never.
    if (message.method.startsWith("Xrio.") && probe !== "answers") {
      if (probe === "refuses") {
        out.write(JSON.stringify({ id: message.id, error: { code: -32601, message: "not found" } }) + "\\0")
      }
      continue
    }
    if (message.method === "Browser.close" && ignoresClose) continue
    const result = message.method === "Browser.getVersion"
      ? { protocolVersion: "1.3", product: "HeadlessChrome/" + version, revision: "", userAgent: "", jsVersion: "" }
      : message.method === "SystemInfo.getProcessInfo"
      ? { processInfo: [] }
      : message.method === "Storage.getCookies"
      ? { cookies: [] }
      : {}
    const answer = JSON.stringify({ id: message.id, result }) + "\\0"
    if (message.method === "Browser.getVersion" && answerAfter > 0) setTimeout(() => out.write(answer), answerAfter)
    else out.write(answer)
    // Both pipes closed as it ends, as a browser closes them.
    if (message.method === "Browser.close") {
      input.destroy()
      out.end(() => process.exit(0))
    }
  }
})
`

/** A program a Windows test's file is made with failed, or ran past its time. */
export class WindowsProgramFailed extends Schema.TaggedError<WindowsProgramFailed>()("WindowsProgramFailed", {
  message: Schema.String
}) {}

/**
 * How long each program a Windows test's file is made with may take: 200 s,
 * about 5 times the slowest green time measured on a hosted runner for a whole
 * case that makes its build's archive, 39 s, which bounds each of its steps.
 * Making a stand-in with `node --build-sea` once ran past 60 s on a slow
 * runner, where the same steps take a few seconds on a quick one.
 */
const windowsStep = Duration.seconds(200)

/**
 * Runs `command` with `args`, stopped where the test is, failing typed where
 * it fails, cannot be started or runs past `windowsStep`: stopped, it has
 * ended before this does, so that the files it uses are not removed under
 * it.
 */
export const runStep = Effect.fn("ServedBuilds.runStep")(function*(command: string, args: ReadonlyArray<string>) {
  const failed = (cause: unknown) =>
    Effect.fail(new WindowsProgramFailed({ message: `${command} failed: ${String(cause)}` }))
  yield* Effect.callback<void, WindowsProgramFailed>((resume) => {
    let child: ChildProcess
    try {
      child = execFile(command, args, (error) => resume(error === null ? Effect.void : failed(error.message)))
    } catch (cause) {
      // Node throws, rather than calling back, for arguments it refuses, such as one holding a NUL.
      resume(failed(cause))
      return Effect.void
    }
    return Effect.callback<void>((ended) => {
      if (child.exitCode !== null || child.signalCode !== null) return ended(Effect.void)
      child.once("exit", () => ended(Effect.void))
      child.kill()
    })
  }).pipe(
    Effect.timeoutOrElse({
      duration: windowsStep,
      orElse: () =>
        Effect.fail(new WindowsProgramFailed({ message: `${command} ran past ${Duration.format(windowsStep)}` }))
    })
  )
})

/**
 * A program Windows starts, at `executable`, that runs `script`: a Node
 * single executable application, made with `node --build-sea`, as Windows
 * starts no script by its `#!` line.
 */
export const windowsProgram = Effect.fn("ServedBuilds.windowsProgram")(function*(executable: string, script: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = yield* fileSystem.makeTempDirectoryScoped()
  const main = win32.join(folder, "main.js")
  yield* fileSystem.writeFileString(main, script)
  const config = win32.join(folder, "sea.json")
  yield* fileSystem.writeFileString(
    config,
    JSON.stringify({ main, output: executable, disableExperimentalSEAWarning: true })
  )
  yield* runStep(process.execPath, ["--build-sea", config])
})

/**
 * A hold on a Windows build's file, as a scanner takes one on a new build's
 * files: once the stand-in browser has started, and before it answers,
 * Windows PowerShell opens the `resources.pak` beside it to read, sharing it
 * for reading alone, so that Windows refuses to delete it, and to rename the
 * build's folder. Once it holds it, it makes `holding`. It keeps it open
 * past the browser's end, until `release` exists or `afterClose` has passed,
 * whichever comes first, then closes it and makes `released`.
 */
export interface Hold {
  readonly afterClose: Duration.Duration
  readonly holding: string
  readonly release: string
  readonly released: string
}

/**
 * What Windows PowerShell runs for `hold` on the file its variable
 * `XRIO_TEST_HELD` names, through .NET alone, as its cmdlets can take
 * seconds to load on a hosted runner. It reads its marks' paths from
 * variables too, which PowerShell takes as they are, whatever quotes they
 * hold. An open that fails ends it before it says the file is held, where
 * PowerShell would otherwise go on to the next line. Its standard input, the
 * browser's pipe to it, ends as the browser ends.
 */
const holdScript = ({ afterClose }: Hold) =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$held = [IO.File]::Open($env:XRIO_TEST_HELD, 'Open', 'Read', 'Read')",
    "[IO.File]::WriteAllText($env:XRIO_TEST_HOLDING, '')",
    "[Console]::Out.WriteLine('held')",
    "[Console]::Out.Flush()",
    "$null = [Console]::In.ReadLine()",
    `$until = [DateTime]::UtcNow.AddMilliseconds(${Duration.toMillis(afterClose)})`,
    "while ([DateTime]::UtcNow -lt $until -and -not [IO.File]::Exists($env:XRIO_TEST_RELEASE)) {",
    "  [Threading.Thread]::Sleep(50)",
    "}",
    "$held.Close()",
    "[IO.File]::WriteAllText($env:XRIO_TEST_RELEASED, '')"
  ].join("\n")

/**
 * The program that takes `hold` on the file its variable `XRIO_TEST_HELD`
 * names, its arguments, and the variables beside that one that it reads:
 * Windows PowerShell, each program by its full
 * path, as the browser is given no `PATH` of the test's, which says `held`
 * once the file is held. Started by `cmd.exe`: Node on Windows puts each
 * child it starts in a job that Windows ends with its parent, but leaves
 * that child's own children out of it, so the hold outlasts the browser,
 * whose `cmd.exe` ends with it. Neither is detached, which would start
 * PowerShell with no console, where it does not run. Its script is given
 * encoded, so that `cmd.exe` reads none of it.
 */
export const holderCommand = (hold: Hold) => {
  const system = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32")
  const powerShell = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
  const encoded = Buffer.from(holdScript(hold), "utf16le").toString("base64")
  return {
    command: win32.join(system, "cmd.exe"),
    args: ["/d", "/c", powerShell, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    env: { XRIO_TEST_HOLDING: hold.holding, XRIO_TEST_RELEASE: hold.release, XRIO_TEST_RELEASED: hold.released }
  }
}

/**
 * Starts `hold` on the stand-in's `resources.pak` (`holderCommand`). The
 * stand-in serves once the file is held, and ends 1, saying why, if the
 * holder says anything else or ends first.
 */
const holding = (hold: Hold) => {
  const { command, args, env } = holderCommand(hold)
  return `const { spawn } = require("node:child_process")
const held = require("node:path").join(require("node:path").dirname(process.execPath), "resources.pak")
const holder = spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, {
  env: { ...process.env, ...${JSON.stringify(env)}, XRIO_TEST_HELD: held },
  stdio: ["pipe", "pipe", "ignore"],
  windowsHide: true
})
let said = ""
holder.stdout.on("data", (chunk) => {
  said += chunk
  if (!said.includes("\\n")) return
  holder.stdout.destroy()
  if (said.trim() === "held") return serve()
  process.stderr.write("the hold did not start: " + said)
  process.exit(1)
})
holder.on("exit", (code) => {
  if (said === "") {
    process.stderr.write("the hold ended " + code + " before it started")
    process.exit(1)
  }
})
`
}

/**
 * The stand-in browser (`browserScript`) of `version`, at `timing`, as a
 * Windows program runs it, which ends 1, saying nothing, when asked with
 * `--version`, so that any use of the switch fails the test that runs it:
 * Chromium on Windows does not answer the switch, and starts as a browser,
 * so a browser's version there is the one it says started. With `hold`, it
 * answers only once that hold has started.
 */
export const windowsBrowserScript = (
  version: string,
  probe: Probe = "answers",
  timing: Timing = {},
  hold?: Hold
) =>
  `if (process.argv.includes("--version")) process.exit(1)
const version = ${JSON.stringify(version)}
const probe = ${JSON.stringify(probe)}
function serve() {
${standIn(timing)}
}
${hold === undefined ? "serve()" : holding(hold)}`

/**
 * A build's archive for Windows, in the form the release's packer gives
 * one, a `.tar.xz` of the PAX format: `chrome.exe` at its top, the stand-in
 * browser of `version` as a Windows program (`windowsBrowserScript`),
 * beside a file of its resources, `resources` (4,096 `x` by default), so
 * that a rebuild of a version can differ from its build by what it holds,
 * packed by the system's own `tar`, which, started, takes `hold` on that
 * file where one is given, and, as `layout` gives, files at its top, by
 * name and contents, as the license files a release carries, and the
 * executable in a folder within it in place of its top. It carries no
 * Persona library, as Sessions present none on Windows. Compressed at xz's
 * lowest preset: the stand-in is a copy of Node, about 100 MB, which xz's
 * default preset took 25 to 35 s to compress on a hosted runner with nothing
 * beside it, against under 5 s at the lowest, and once ran past the 60 s
 * `windowsStep` then was beside other tests. The cases test what the install does with the archive,
 * not its size.
 */
export const windowsArchiveOf = Effect.fn("ServedBuilds.windowsArchiveOf")(
  function*(
    version: string,
    probe: Probe = "answers",
    hold?: Hold,
    resources: string = "x".repeat(4_096),
    layout: WindowsLayout = {}
  ) {
    const { files = {}, folder: within } = layout
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const build = win32.join(folder, "build")
    yield* fileSystem.makeDirectory(build)
    const executable = within === undefined ? "chrome.exe" : win32.join(within, "chrome.exe")
    if (within !== undefined) yield* fileSystem.makeDirectory(win32.join(build, within), { recursive: true })
    yield* windowsProgram(win32.join(build, executable), windowsBrowserScript(version, probe, {}, hold))
    yield* fileSystem.writeFileString(win32.join(build, "resources.pak"), resources)
    for (const [name, text] of Object.entries(files)) yield* fileSystem.writeFileString(win32.join(build, name), text)
    const archive = win32.join(folder, "build.tar.xz")
    const systemTar = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe")
    yield* runStep(systemTar, [
      "-cJf",
      archive,
      "--format",
      "pax",
      "--options",
      "xz:compression-level=0",
      "-C",
      build,
      within === undefined ? "chrome.exe" : (within.split(/[\\/]/u)[0] ?? within),
      "resources.pak",
      ...Object.keys(files)
    ])
    return Buffer.from(yield* fileSystem.readFile(archive))
  }
)

/** What a Windows build's archive holds beside its executable and resources, and where its executable is. */
interface WindowsLayout {
  /** Files at the archive's top, by name and contents, as the license files a release carries. */
  readonly files?: Readonly<Record<string, string>>
  /**
   * The folder within the archive that holds `chrome.exe`, in place of its
   * top, as a list's executable may lead into one. A hold's file is looked
   * for beside the executable, so a build with a hold keeps it at the top.
   */
  readonly folder?: string
}

/** How a test's archive differs from a build's. */
interface ArchiveOptions {
  /**
   * Laid out as a macOS build's archive: the stand-in browser as the app
   * bundle's executable, `macExecutable`, in place of `chrome`, with the
   * Persona library beside the bundle, at the archive's top.
   */
  readonly macOS?: boolean
  /** The stand-in browser's mode: 0o755 by default. */
  readonly mode?: number
  /** The stand-in's own script, in place of one that says its version and starts. */
  readonly script?: string
  /** Makes the executable a symbolic link to this path, in place of the stand-in browser. */
  readonly link?: string
  /** Adds `locales`, a folder of mode 0555 holding a file, whose entries its user may not remove. */
  readonly readOnlyFolder?: boolean
  /** The license files carried at the archive's top, by name and contents. */
  readonly licenses?: Readonly<Record<string, string>>
  /**
   * The Persona library it carries: the Engine's own, made for `version`, by
   * default; that one with each entry passed through this; a folder with no
   * entry; or none.
   */
  readonly library?: ((entry: EntryJson) => EntryJson) | "empty" | "none"
}

/**
 * A build's archive, as `tar` makes it: `chrome` at its top, the stand-in
 * browser of `version`, or, for macOS, the app bundle that holds it
 * (`ArchiveOptions.macOS`), beside a file of its resources and, unless
 * `options` says otherwise, its Persona library for `version` in `personas`.
 */
export const archiveOf = (version: string, options: ArchiveOptions = {}) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const { library: carried = (entry: EntryJson) => entry } = options
    const folder = typeof carried === "string"
      ? yield* fileSystem.makeTempDirectoryScoped()
      : dirname(yield* executableOfBuildCarrying((entry) => carried(forVersion(version)(entry))))
    if (carried === "empty") yield* fileSystem.makeDirectory(`${folder}/personas`)
    const macOS = options.macOS === true
    const executable = `${folder}/${macOS ? macExecutable : "chrome"}`
    if (macOS) yield* fileSystem.makeDirectory(dirname(executable), { recursive: true })
    const top = [macOS ? macBundle : "chrome", "resources.pak", ...(carried === "none" ? [] : ["personas"])]
    if (options.link === undefined) {
      yield* fileSystem.writeFileString(executable, options.script ?? browserScript(version), {
        mode: options.mode ?? 0o755
      })
      yield* fileSystem.chmod(executable, options.mode ?? 0o755)
    } else {
      yield* fileSystem.symlink(options.link, executable)
    }
    yield* fileSystem.writeFileString(`${folder}/resources.pak`, "x".repeat(4_096))
    for (const [name, text] of Object.entries(options.licenses ?? {})) {
      yield* fileSystem.writeFileString(`${folder}/${name}`, text)
      top.push(name)
    }
    if (options.readOnlyFolder !== true) {
      return execFileSync("tar", ["-czf", "-", "-C", folder, ...top])
    }
    yield* fileSystem.makeDirectory(`${folder}/locales`)
    yield* fileSystem.writeFileString(`${folder}/locales/en-US.pak`, "x")
    yield* fileSystem.chmod(`${folder}/locales`, 0o555)
    const archive = execFileSync("tar", ["-czf", "-", "-C", folder, ...top, "locales"])
    // Writable again, so that the scope can remove the folder it was made in.
    yield* fileSystem.chmod(`${folder}/locales`, 0o755)
    return archive
  })

/** The SHA-256 of `bytes`, in hex, as a list gives an archive's. */
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** The identifier the list gives each build's archive unless a test says otherwise. */
export const listedBuild = "0".repeat(16)

/** What the server sends for a build's archive: the archive, or what a test makes of it. */
interface Served {
  readonly version: string
  /** The archive the list describes: its length and SHA-256. */
  readonly archive: Buffer
  /** What the server sends instead, if anything. */
  readonly sent?: Buffer
  readonly executable?: string
  /** The platform its download is for: this one by default. */
  readonly platform?: string
  /** The archive's file on the server, beside the list: `<version>.tar.gz` by default. */
  readonly file?: string
  /** Its download's URL as the list gives it: its file's name, relative to the list, by default. */
  readonly url?: string
  /** The identifier of the build its archive holds, as the list gives it: `0000000000000000` by default. */
  readonly build?: string
  /** The Persona schema of its archive's library, as the list gives it: this release's, 1, by default. */
  readonly personaSchema?: number
  /** The SHA-256 the list gives: the archive's by default. */
  readonly sha256?: string
  /** Whether the list marks it a security build: true by default. */
  readonly security?: boolean
  /** Run as its archive is asked for, before the server answers. */
  readonly asked?: () => void
  /** Sends the archive's first half and then nothing, holding the answer open. */
  readonly stalls?: boolean
  /** The location database the list gives the build, if any. */
  readonly database?: ServedDatabase
}

/** What the server sends for a build's location database, and what the list gives of it. */
interface ServedDatabase {
  /** The file the list describes, a MaxMind DB file compressed with gzip: its length and SHA-256. */
  readonly packed: Buffer
  /** What the server sends instead, if anything. */
  readonly sent?: Buffer
  /** The database's file on the server, beside the list: `dbip-city-lite.mmdb.gz` by default. */
  readonly file?: string
  /** The build time the list gives: the test database's (`buildEpoch`) by default. */
  readonly buildEpoch?: number
  /** What the list gives in place of the entry, as one that cannot be read. */
  readonly entry?: unknown
  /** Run as the database is asked for, before the server answers. */
  readonly asked?: () => void
  /** Sends the file's first half and then nothing, holding the answer open. */
  readonly stalls?: boolean
}

/** The file a served database is at, beside the list. */
const databaseFileOf = (database: ServedDatabase) => database.file ?? "dbip-city-lite.mmdb.gz"

/** The file a served archive is at, beside the list. */
const fileOf = (served: Served) => served.file ?? `${served.version}.tar.gz`

/**
 * The text of a list that names one build for this platform for each of
 * `builds`, a security build unless it says otherwise, each archive at its
 * file (`fileOf`), relative to the list (`releases`).
 */
export const listText = (builds: ReadonlyArray<Served>) =>
  JSON.stringify({
    issuedAt: 1,
    builds: builds.map((served) => ({
      version: served.version,
      security: served.security ?? true,
      downloads: {
        [served.platform ?? platform]: {
          url: served.url ?? fileOf(served),
          sha256: served.sha256 ?? sha256(served.archive),
          size: served.archive.length,
          executable: served.executable ?? "chrome",
          build: served.build ?? listedBuild,
          personaSchema: served.personaSchema ?? 1
        }
      },
      ...(served.database === undefined ? {} : {
        locationDatabase: served.database.entry ?? {
          url: databaseFileOf(served.database),
          sha256: sha256(served.database.packed),
          size: served.database.packed.length,
          buildEpoch: served.database.buildEpoch ?? buildEpoch
        }
      })
    }))
  })

/**
 * Answers with the file `body`, or, where it `stalls`, its first half and
 * then nothing, holding the answer open.
 */
const send = (res: ServerResponse, body: Buffer, stalls: boolean | undefined) => {
  res.writeHead(200, { "content-type": "application/gzip" })
  if (stalls === true) {
    res.write(body.subarray(0, Math.floor(body.length / 2)))
    return
  }
  res.end(body)
}

/**
 * A server on 127.0.0.1, until the scope closes, whose `/releases.json`
 * is the list of `builds` (`listText`), with each path it was asked for.
 * The list is signed by the tests' key, which the tests' runs of `xrio`
 * trust; `signed` gives what is served in its place, at each request.
 */
export const releases = (builds: ReadonlyArray<Served>, signed: (text: string) => string = signedList) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly list: string; readonly asked: Array<string>; readonly close: () => void }>((resume) => {
      const asked: Array<string> = []
      const server = createServer((req, res) => {
        asked.push(req.url ?? "")
        if (req.url === "/releases.json") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(signed(listText(builds)))
          return
        }
        const database = builds.findLast((each) =>
          each.database !== undefined && req.url === `/${databaseFileOf(each.database)}`
        )?.database
        if (database !== undefined) {
          database.asked?.()
          send(res, database.sent ?? database.packed, database.stalls)
          return
        }
        const served = builds.findLast((each) => req.url === `/${fileOf(each)}`)
        if (served === undefined) {
          res.writeHead(404).end()
          return
        }
        served.asked?.()
        send(res, served.sent ?? served.archive, served.stalls)
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = address !== null && typeof address === "object" ? address.port : 0
        resume(Effect.succeed({ list: `http://127.0.0.1:${port}/releases.json`, asked, close: () => server.close() }))
      })
    }),
    ({ close }) => Effect.sync(close)
  )
