// SPDX-License-Identifier: AGPL-3.0-only
// Run by check-command.sh in a folder where the packed xrio package is
// installed, under the name its manifest gives, `xrio-ai`: runs the
// installed command, which is `xrio` whatever the package's name, as a user
// would, with the browser given, against a site of its own on 127.0.0.1, and
// exits 1, saying what failed, when any run does not give what it should:
// - `xrio --version` names the installed package's version;
// - `xrio browser path` gives the browser that XRIO_BROWSER_PATH names;
// - `xrio fetch` in http mode gives an article's text, and three PDFs' as
//   the content package's tests read them: headings and a paragraph laid out
//   as a word processor lays them out, in the standard fonts the PDF names
//   without embedding them, then a page in Japanese, whose text only pdf.js's
//   character maps read, in that order; a page that is only an image, as no
//   text, with the title the PDF names; and a page turned half a turn,
//   upright, heading first, in a PDF encrypted with an owner password alone.
//   So the worker processes the command starts by path, and the files it
//   reads beside its bundle, the Persona library among them, are found where
//   the package holds them, and pdf.js reads each with no more of its data
//   than the package ships, its character maps alone;
// - `xrio fetch` in headless mode gives the article's text through the
//   browser;
// - `xrio browser widevine` is refused, as a subcommand the command does
//   not know: no package carries the Widevine commands, whatever
//   `widevineShips` in apps/xrio/src/WidevineRelease.ts says, until the
//   change that turns it on changes this check too. With no subcommand of
//   its own, a package that carried them by mistake would give only their
//   help, and download nothing here;
// - `xrio serve` takes no notice of `XRIO_WIDEVINE_DOWNLOAD`, the opt-in to
//   the download it would make as it starts, for the same reason: with every
//   setting taken, the browser given, and a state directory that is a file,
//   which ends the start after the point where a serve that took the
//   variable reads it and before anything listens, given the value `maybe`,
//   which such a serve would refuse there before it asked anything of
//   Google, it is refused for the state directory alone, with code 3, the
//   Engine's that does not start;
// - `xrio fetch` loads no Widevine module, for the same reason: with a whole
//   module in the Widevine folder it would read, laid out and recorded as
//   `xrio browser widevine copy` puts one there, the browser it starts, a
//   script that keeps the hint file Chromium reads which module to load
//   from and exits, finds none in its user data directory;
// - through an Engine the first of them starts in the background, as `xrio
//   serve` of the installed command, on a state directory of its own:
//   `xrio map` of the site lists its article; `xrio batch` of the article
//   gives a job, which `xrio job show` shows; `xrio playbook show` of the
//   site's host; `xrio status`, whose Engine runs the command's script and
//   not the snapshot; and `xrio mcp`, over standard input and output, lists
//   its tools and ends with 0 once its input ends;
// - `xrio search` is refused for a Proxy Source with no `-session-`, and,
//   through an Engine whose Proxy Source refuses every connection, ends with
//   9, `navigation_failed`. No search reaches a search engine: the check has
//   none to search, and a search through an Engine with no proxy would reach
//   one. Each Engine is stopped at the end, and a stop that cannot confirm
//   it fails the check, but for one that finds it not running.
// Every fetch runs in the command's own process, and starts the browser, in
// http mode too.
// Given `today`, every command runs as it does without a startup snapshot:
// the folder the command would keep its snapshots in, as it names it on
// this system, is a file, so none is built or used. Given `snapshot`, the
// first `xrio --version` starts the snapshot's build, which the check waits
// for; then every command but `xrio serve` starts from the snapshot. Either
// way, the check sees of each command, as it runs, whether it started from
// the snapshot, by its process's arguments as `/proc` gives them, or `ps`
// where there is no `/proc`, and fails where it did not start as expected.
// The command runs with this folder as its home and every folder it reads
// settings from or writes to, so that no settings of the machine's reach it,
// and with nothing else of this process's environment but PATH, by which its
// `#!/usr/bin/env node` finds the Node it is checked on. The site answers
// the Exit IP lookup itself, and the release check is off, so that no request
// leaves the machine, and the location database every fetch reads is an empty
// one written for the check.
//
// usage: node command-check.mjs <folder of the install> <package name> <browser> today|snapshot
import { execFile, execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { snapshotFolder } from "../../apps/xrio/src/StartupSnapshot.ts"
import { writeRecordedModule } from "../../apps/xrio/test/RecordedModule.ts"
import { layOut, pdfOf } from "../../packages/content/test/Pdfs.ts"
import { maxMindDb } from "../../packages/engine/test/MaxMindDb.ts"

const [folder, packageName, browser, start] = process.argv.slice(2)
if (
  folder === undefined || packageName === undefined || browser === undefined || !["today", "snapshot"].includes(start)
) {
  process.stderr.write(
    "usage: node command-check.mjs <folder of the install> <package name> <browser> today|snapshot\n"
  )
  process.exit(2)
}
const executable = join(folder, "node_modules", ".bin", "xrio")
const { version } = JSON.parse(readFileSync(join(folder, "node_modules", packageName, "package.json"), "utf8"))

const article = "The river runs from the mountains to the sea, past farms, towns and old stone bridges."
const japanese = "日本の川"
const heading = "Rivers of Europe"
const paragraph = "The Danube rises in the Black Forest and flows east to the Black Sea."
// Headings and a paragraph laid out as a word processor lays them out, and a
// page in Japanese.
const rivers = pdfOf({
  title: "Rivers",
  language: "en",
  pages: [...layOut([{ heading: 1, text: heading }, { paragraph }]), [
    { text: japanese, x: 72, y: 72, size: 12, japanese: true }
  ]]
})
// A page that is only an image, as the content package's tests read it: no
// text, and the title the PDF names.
const scannedTitle = "Scanned letter"
const scanned = pdfOf({ title: scannedTitle, pages: [{ image: true }] })
// A page turned half a turn, its text drawn upside down so that it shows
// upright, heading first, as the content package's tests read it, in a PDF
// encrypted with an owner password alone.
const turnedHeading = "Heading at the top"
const turnedBody = [
  "The page is turned half a turn, and its text drawn upside down, so that it shows",
  "upright, heading first."
]
const turned = pdfOf({
  pages: [[
    { text: turnedHeading, x: 72, y: 100, size: 22 },
    ...turnedBody.map((text, index) => ({ text, x: 72, y: 135 + index * 14, size: 11 }))
  ]],
  rotated: true,
  encryption: { userPassword: "", ownerPassword: "owner" }
})
const pages = {
  "/trace": ["text/plain", "ip=93.184.216.34\nloc=de\n"],
  "/article": ["text/html", `<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>${article}</p>`],
  "/rivers.pdf": ["application/pdf", Buffer.from(rivers)],
  "/scanned.pdf": ["application/pdf", Buffer.from(scanned)],
  "/turned.pdf": ["application/pdf", Buffer.from(turned)]
}
const server = createServer((request, response) => {
  const page = pages[request.url ?? ""]
  if (page === undefined) {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found")
    return
  }
  const [type, body] = page
  response.writeHead(200, { "content-type": type }).end(body)
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
if (address === null || typeof address === "string") {
  process.stderr.write(`FAIL: the site listens on no port: ${address}\n`)
  process.exit(1)
}
const origin = `http://127.0.0.1:${address.port}`
// The site's map, for `xrio map`: its robots.txt names its sitemap, which lists the article.
pages["/robots.txt"] = ["text/plain", `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`]
pages["/sitemap.xml"] = [
  "application/xml",
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/article</loc></url></urlset>`
]

// Home, and the folders of settings, data, cache and state the command reads by the XDG variables, in the install's folder.
const home = join(folder, "home")
mkdirSync(home, { recursive: true })
const environment = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
  XRIO_RELEASE_CHECK: "false"
}
const locationDatabase = join(folder, "location.mmdb")
writeFileSync(locationDatabase, maxMindDb([]))
// A state directory that is a file, which ends `xrio serve`'s start once every setting is taken, before anything
// listens.
const notAFolder = join(folder, "state-that-is-a-file")
writeFileSync(notAFolder, "")

// A whole module in the Widevine folder in the cache folder, as `xrio browser widevine copy` puts one there, with a
// stand-in for its library, never Google's module: the one the tests from source show is loaded where the switch is on.
writeRecordedModule(join(environment.XDG_CACHE_HOME, "xrio", "widevine"), "4.10.2830.0")
// The folders above the Widevine folder closed to others, as its bound asks, so that only the switch keeps the module
// from being loaded: the home folder was made at the umask's mode.
for (const at of [home, environment.XDG_CACHE_HOME]) chmodSync(at, 0o700)
// Where the command keeps its startup snapshots, as it makes the folder on this system: none on Windows.
const snapshots = snapshotFolder(process.platform, environment, () => home)
if (start === "today" && snapshots !== undefined) {
  mkdirSync(dirname(snapshots), { recursive: true })
  writeFileSync(snapshots, "a file, so that no startup snapshot is built or used\n")
}
// Whether the snapshot has been built, from when `snapshotBuilt` saw it: every command but `xrio serve` starts from
// it once it is, in the check of the snapshot's start.
let built = false
/** `text` as one word of a POSIX shell's, in single quotes, each of its own written as `'\''`. */
const shellWord = (text) => `'${text.replaceAll("'", "'\\''")}'`
// A browser that keeps the hint file of the user data directory it is started in, or `none`, and exits.
// With an apostrophe and a space, which the script quotes.
const hintKept = join(folder, "the browser's widevine hint")
const hintBrowser = join(folder, "hint-browser")
writeFileSync(
  hintBrowser,
  [
    "#!/bin/sh",
    "for argument; do case $argument in --user-data-dir=*) directory=${argument#--user-data-dir=} ;; esac; done",
    `cat "$directory/WidevineCdm/latest-component-updated-widevine-cdm" > ${shellWord(hintKept)} 2>/dev/null`
    + ` || echo none > ${shellWord(hintKept)}`,
    "exit 1"
  ].join("\n") + "\n",
  { mode: 0o755 }
)

let failed = false

/**
 * Whether the process `pid` was seen started from a startup snapshot while
 * it ran, by its arguments, which `xrio` replaces with Node's started with
 * `--snapshot-blob` as it starts: read from `/proc` every 2 ms where there is
 * one, as on Linux, and otherwise as `ps` lists them, every 20 ms.
 */
const seenFromSnapshot = async (pid, ended) => {
  const proc = `/proc/${pid}/cmdline`
  const viaProc = existsSync("/proc/self/cmdline")
  while (!ended()) {
    try {
      const args = viaProc
        ? readFileSync(proc, "utf8")
        : execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" })
      if (args.includes("--snapshot-blob")) return true
    } catch {
      // Ended between the check and the read.
    }
    await new Promise((resolve) => setTimeout(resolve, viaProc ? 2 : 20))
  }
  return false
}

/**
 * Whether the command line `args` is to start from the snapshot: in the
 * check of the snapshot's start, once it is built, every command line but
 * `xrio serve`'s; otherwise none.
 */
const fromSnapshot = (args) => start === "snapshot" && built && args[0] !== "serve"

/**
 * Runs the command with `args` and `options`, as `execFile` does, and gives
 * its standard output as text. It fails where the command started from the
 * snapshot and should not have, or did not and should have (`fromSnapshot`),
 * as seen while it ran (`seenFromSnapshot`).
 */
const runCommand = async (args, options) => {
  let ended = false
  const running = promisify(execFile)(executable, args, options)
  // A command that cannot start, as one missing from the install, gives an error and no exit.
  running.child.on("exit", () => (ended = true))
  running.child.on("error", () => (ended = true))
  const expected = fromSnapshot(args)
  const seen = seenFromSnapshot(running.child.pid, () => ended)
  try {
    const { stdout } = await running
    return { stdout: String(stdout) }
  } finally {
    if ((await seen) !== expected) {
      process.stderr.write(
        `FAIL: xrio ${args.join(" ")} ${expected ? "did not start" : "started"} from the startup snapshot\n`
      )
      failed = true
    }
  }
}

/**
 * The first of `expected` that `stdout` does not hold, each after the one
 * before it, in their order; nothing when it holds them all so.
 */
const missingOf = (stdout, expected) => {
  let from = 0
  for (const text of expected) {
    const at = stdout.indexOf(text, from)
    if (at === -1) return text
    from = at + text.length
  }
  return undefined
}

/**
 * Runs the command with `args`, and says whether its standard output holds
 * `expected`, or each of them in their order, by `check`'s name; or, when
 * `expected` is a function, whether it gives nothing for the output, and
 * otherwise what it gives as what is wrong.
 */
const check = async (name, args, expected, extra = {}) => {
  try {
    const { stdout } = await runCommand(args, {
      cwd: folder,
      env: { ...environment, ...extra },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000
    })
    const missing = typeof expected === "function" ? undefined : missingOf(stdout, [expected].flat())
    const wrong = typeof expected === "function"
      ? expected(stdout)
      : missing === undefined
      ? undefined
      : `wrote no ${JSON.stringify(missing)} where it should`
    if (wrong === undefined) {
      process.stdout.write(`ok: ${name}\n`)
      return
    }
    process.stderr.write(`FAIL: ${name} ${wrong}:\n${stdout}\n`)
  } catch (error) {
    // Its message names the command and holds what it wrote on standard error.
    process.stderr.write(`FAIL: ${name}: ${error.message}${error.stdout ?? ""}\n`)
  }
  failed = true
}

/**
 * Runs the command with `args`, and the variables `extra` beside the
 * check's, and says whether it is refused with `code`, 2 by default, the
 * code of a command line it cannot read, saying `expected` and not
 * `unsaid`, by `name`.
 */
const refused = async (name, args, expected, { extra = {}, code = 2, unsaid } = {}) => {
  try {
    const { stdout } = await runCommand(args, {
      cwd: folder,
      env: { ...environment, ...extra },
      timeout: 120_000
    })
    process.stderr.write(`FAIL: ${name} ran where it should be refused:\n${stdout}\n`)
  } catch (error) {
    const said = `${error.stdout ?? ""}${error.stderr ?? ""}`
    if (error.code === code && said.includes(expected) && (unsaid === undefined || !said.includes(unsaid))) {
      process.stdout.write(`ok: ${name}\n`)
      return
    }
    process.stderr.write(
      `FAIL: ${name} was not refused with code ${code} saying ${JSON.stringify(expected)}${
        unsaid === undefined ? "" : ` and not ${JSON.stringify(unsaid)}`
      }: ${error.message}\n`
    )
  }
  failed = true
}

/** The arguments of a fetch of `path` from the site in `mode`, with `flags` among them, by `withBrowser`. */
const fetchIn = (mode, path, flags = [], withBrowser = browser) => [
  "fetch",
  ...flags,
  "--in-process",
  "--mode",
  mode,
  "--browser",
  withBrowser,
  "--location-database",
  locationDatabase,
  "--allow",
  "127.0.0.1",
  "--echo-endpoint",
  `${origin}/trace`,
  `${origin}${path}`
]

/**
 * Waits up to two minutes for the startup snapshot's build that the first
 * command started to place it; fails, with its log, where it failed or did
 * not end in time.
 */
const snapshotBuilt = async () => {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const files = snapshots !== undefined && existsSync(snapshots) ? readdirSync(snapshots) : []
    if (files.some((file) => file.endsWith(".json"))) {
      process.stdout.write("ok: the startup snapshot was built\n")
      built = true
      return
    }
    if (files.some((file) => file.endsWith(".failed"))) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  const logs = snapshots !== undefined && existsSync(snapshots)
    ? readdirSync(snapshots).filter((file) => file.endsWith(".log"))
    : []
  process.stderr.write(
    `FAIL: no startup snapshot was built:\n${
      logs.map((file) => readFileSync(join(snapshots, file), "utf8")).join("\n")
    }\n`
  )
  failed = true
}

/**
 * The commands that reach the Engine, which the first starts in the
 * background, on its own state directory, as `xrio serve` of the installed
 * command, with the browser and the site's settings in the environment, so
 * that each finds it with the settings it runs with: `xrio map` of the
 * site, `xrio batch` of the article and `xrio job show` of its job, `xrio
 * playbook show` of the site's host, `xrio status`, whose Engine runs the
 * command's script and not the snapshot, and the MCP server's list of
 * tools; then `xrio search` with a Proxy Source that has no `-session-`,
 * which it refuses, and with one whose proxy refuses every connection, on
 * a state directory of its own, through which nothing reaches any site;
 * and each Engine is stopped.
 */
const throughTheEngine = async () => {
  const engine = {
    XRIO_BROWSER_PATH: browser,
    XRIO_LOCATION_DATABASE: locationDatabase,
    XRIO_ALLOW: "127.0.0.1",
    XRIO_ECHO_ENDPOINT: `${origin}/trace`,
    XRIO_STATE_DIRECTORY: join(folder, "engine-state")
  }
  const proxied = {
    ...engine,
    XRIO_STATE_DIRECTORY: join(folder, "proxied-state"),
    XRIO_PROXY: "http://user-session-1:secret@127.0.0.1:9"
  }
  try {
    await check("xrio map of the site", ["map", origin], `${origin}/article`, engine)
    let job
    await check("xrio batch of the article", ["batch", "--mode", "http", `${origin}/article`], (stdout) => {
      job = stdout.trim()
      return job === "" ? "gave no job" : undefined
    }, engine)
    if (job !== undefined) await check("xrio job show of its job", ["job", "show", job], job, engine)
    await check("xrio playbook show of the site's host", ["playbook", "show", "127.0.0.1"], "127.0.0.1", engine)
    await check("xrio status, its Engine running the command's script", ["status"], (stdout) => {
      const pid = /An Engine runs on .*: process (\d+),/u.exec(stdout)?.[1]
      if (pid === undefined) return "gave no Engine's process"
      const args = existsSync(`/proc/${pid}/cmdline`)
        ? readFileSync(`/proc/${pid}/cmdline`, "utf8")
        : execFileSync("ps", ["-o", "args=", "-p", pid], { encoding: "utf8" })
      return args.includes("--snapshot-blob") ? `gave an Engine started from the snapshot: ${args}` : undefined
    }, engine)
    await mcpTools(engine)
    await refused(
      "xrio search with a Proxy Source with no -session-",
      ["search", "rivers"],
      "-session-",
      { extra: { ...engine, XRIO_PROXY: "http://user:secret@127.0.0.1:9" } }
    )
    await failedSearch(proxied)
  } finally {
    await stopped("the Engine", engine)
    await stopped("the Engine through the proxy", proxied)
  }
}

/**
 * `xrio search --json` through an Engine whose Proxy Source refuses every
 * connection: the Engine starts and takes the Search, whose page cannot be
 * loaded through the proxy, so it ends with 9, `navigation_failed`, in the
 * error the command writes. Any other end fails, as an Engine that did not
 * start (3) or a setting refused (2).
 */
const failedSearch = async (settings) => {
  try {
    const { stdout } = await runCommand(["search", "--json", "rivers"], {
      cwd: folder,
      env: { ...environment, ...settings },
      timeout: 120_000
    })
    process.stderr.write(`FAIL: xrio search through a proxy that refuses ended with 0:\n${stdout}\n`)
  } catch (error) {
    const said = `${error.stdout ?? ""}${error.stderr ?? ""}`
    if (error.code === 9 && /"type":\s*"navigation_failed"/u.test(said)) {
      process.stdout.write("ok: xrio search through a proxy that refuses ends with 9, navigation_failed\n")
      return
    }
    process.stderr.write(
      `FAIL: xrio search through a proxy that refuses ended with ${error.code}, not 9 and navigation_failed: ${said}\n`
    )
  }
  failed = true
}

/**
 * `xrio stop` with `settings`: it stops their Engine, or finds none running
 * (14), as when its start failed; any other end, as a stop it could not
 * confirm (3), fails, since an Engine and its browser could be left running.
 */
const stopped = async (name, settings) => {
  try {
    await runCommand(["stop"], { cwd: folder, env: { ...environment, ...settings }, timeout: 120_000 })
    process.stdout.write(`ok: xrio stop of ${name}\n`)
  } catch (error) {
    if (error.code === 14) {
      process.stdout.write(`ok: xrio stop of ${name}, which was not running\n`)
      return
    }
    process.stderr.write(`FAIL: xrio stop of ${name} ended with ${error.code}: ${error.stderr ?? error.message}\n`)
    failed = true
  }
}

/**
 * `xrio mcp`, over standard input and output: its answer to `initialize`
 * and its list of tools, which names `search` and `fetch`; it ends with 0
 * once its input ends.
 */
const mcpTools = async (settings) => {
  const child = spawn(executable, ["mcp"], { cwd: folder, env: { ...environment, ...settings } })
  const state = { ended: false }
  const exited = new Promise((resolve) => {
    child.on("exit", (code) => resolve(code))
    child.on("error", (error) => resolve(`not started: ${error.message}`))
  })
  child.on("exit", () => (state.ended = true))
  child.on("error", () => (state.ended = true))
  const seen = seenFromSnapshot(child.pid, () => state.ended)
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "command-check", version: "1" } }
  })
  send({ method: "notifications/initialized" })
  send({ id: 2, method: "tools/list" })
  const deadline = Date.now() + 120_000
  while (!output.includes("\"id\":2") && Date.now() < deadline && !state.ended) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  child.stdin.end()
  const code = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve("still running"), 30_000))
  ])
  if (code === "still running") child.kill()
  const listed = output.split("\n").filter((line) => line.includes("\"id\":2")).join("")
  if (code === 0 && listed.includes("\"search\"") && listed.includes("\"fetch\"")) {
    process.stdout.write("ok: xrio mcp lists its tools\n")
  } else {
    process.stderr.write(`FAIL: xrio mcp ended with ${code}, listing: ${listed.slice(0, 500)}\n`)
    failed = true
  }
  if ((await seen) !== fromSnapshot(["mcp"])) {
    process.stderr.write("FAIL: xrio mcp did not start as the check expects, from the snapshot or not\n")
    failed = true
  }
}

try {
  await check("xrio --version", ["--version"], `xrio v${version}`)
  if (start === "snapshot") {
    await snapshotBuilt()
    await check("xrio --version, once the snapshot is built", ["--version"], `xrio v${version}`)
  }
  await check("xrio browser path", ["browser", "path"], browser, { XRIO_BROWSER_PATH: browser })
  await refused(
    "xrio browser widevine, which no package carries",
    ["browser", "widevine"],
    "Unknown subcommand \"widevine\""
  )
  await refused(
    "xrio serve, which takes no notice of XRIO_WIDEVINE_DOWNLOAD",
    ["serve", "--browser", browser, "--location-database", locationDatabase],
    "it is not a folder; --state-directory names where to keep it",
    {
      extra: { XRIO_STATE_DIRECTORY: notAFolder, XRIO_WIDEVINE_DOWNLOAD: "maybe" },
      code: 3,
      unsaid: "XRIO_WIDEVINE_DOWNLOAD"
    }
  )
  // The browser exits as it starts, so the fetch fails: what it found is what is checked.
  await runCommand(fetchIn("headless", "/article", [], hintBrowser), {
    cwd: folder,
    env: environment,
    timeout: 120_000
  }).catch(() => undefined)
  const hint = existsSync(hintKept) ? readFileSync(hintKept, "utf8").trim() : undefined
  if (hint === "none") {
    process.stdout.write("ok: xrio fetch's browser found no Widevine hint file\n")
  } else {
    process.stderr.write(
      `FAIL: xrio fetch's browser ${
        hint === undefined ? "never started" : `found a Widevine hint file: ${JSON.stringify(hint)}`
      }\n`
    )
    failed = true
  }
  await check("xrio fetch of an article, in http mode", fetchIn("http", "/article"), article)
  await check("xrio fetch of a PDF, in http mode", fetchIn("http", "/rivers.pdf"), [
    `# ${heading}`,
    paragraph,
    japanese
  ])
  await check(
    "xrio fetch of a PDF that is only an image, in http mode",
    fetchIn("http", "/scanned.pdf", ["--json", "--format", "markdown", "--format", "metadata"]),
    (stdout) => {
      const { markdown, metadata } = JSON.parse(stdout).data
      return markdown === "" && metadata?.title === scannedTitle
        ? undefined
        : `gave the markdown ${JSON.stringify(markdown)} and the title ${JSON.stringify(metadata?.title)}`
    }
  )
  await check(
    "xrio fetch of a PDF turned and encrypted, in http mode",
    fetchIn("http", "/turned.pdf"),
    [`# ${turnedHeading}\n\n${turnedBody.join(" ")}`]
  )
  await check("xrio fetch of an article, in headless mode", fetchIn("headless", "/article"), article)
  await throughTheEngine()
} finally {
  server.closeAllConnections()
  server.close()
}
process.exit(failed ? 1 : 0)
