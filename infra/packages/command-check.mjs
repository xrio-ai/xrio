// SPDX-License-Identifier: AGPL-3.0-only
// Run by check-command.sh in a folder where the packed xrio package is
// installed, under the name its manifest gives, `xrio` or another: runs the
// installed command, which is `xrio` whatever the package's name, as a user
// would, with the browser given, against a site of its own on 127.0.0.1, and
// exits 1, saying what failed, when any run does not give what it should:
// - `xrio --version` names the installed package's version;
// - `xrio browser path` gives the browser that XRIO_BROWSER_PATH names;
// - `xrio fetch` in http mode gives an article's text, and a PDF's, whose
//   Japanese text only pdf.js's character maps read, so that the worker
//   processes the command starts by path, and the files it reads beside its
//   bundle, the Persona library among them, are found where the package
//   holds them;
// - `xrio fetch` in headless mode gives the article's text through the
//   browser.
// Every fetch runs in the command's own process, so that the check leaves
// no Engine running, and starts the browser, in http mode too.
// The command runs with this folder as its home and every folder it reads
// settings from or writes to, so that no settings of the machine's reach it,
// and with nothing else of this process's environment but PATH, by which its
// `#!/usr/bin/env node` finds the Node it is checked on. The site answers
// the Exit IP lookup itself, so that no request leaves the machine, and the
// location database every fetch reads is an empty one written for the check.
//
// usage: node command-check.mjs <folder of the install> <package name> <browser>
import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { promisify } from "node:util"
import { pdfOf } from "../../packages/content/test/Pdfs.ts"
import { maxMindDb } from "../../packages/engine/test/MaxMindDb.ts"

const [folder, packageName, browser] = process.argv.slice(2)
if (folder === undefined || packageName === undefined || browser === undefined) {
  process.stderr.write("usage: node command-check.mjs <folder of the install> <package name> <browser>\n")
  process.exit(2)
}
const executable = join(folder, "node_modules", ".bin", "xrio")
const { version } = JSON.parse(readFileSync(join(folder, "node_modules", packageName, "package.json"), "utf8"))

const article = "The river runs from the mountains to the sea, past farms, towns and old stone bridges."
const japanese = "日本の川"
const pages = {
  "/trace": ["text/plain", "ip=93.184.216.34\nloc=de\n"],
  "/article": ["text/html", `<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>${article}</p>`],
  "/japanese.pdf": [
    "application/pdf",
    Buffer.from(pdfOf({ title: "Rivers", pages: [[{ text: japanese, x: 72, y: 72, size: 12, japanese: true }]] }))
  ]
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

// Home, and the folders of settings, data, cache and state the command reads by the XDG variables, in the install's folder.
const home = join(folder, "home")
mkdirSync(home, { recursive: true })
const environment = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state")
}
const locationDatabase = join(folder, "location.mmdb")
writeFileSync(locationDatabase, maxMindDb([]))

let failed = false
/** Runs the command with `args`, and says whether its standard output holds `expected`, by `check`'s name. */
const check = async (name, args, expected, extra = {}) => {
  try {
    const { stdout } = await promisify(execFile)(executable, args, {
      cwd: folder,
      env: { ...environment, ...extra },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000
    })
    if (stdout.includes(expected)) {
      process.stdout.write(`ok: ${name}\n`)
      return
    }
    process.stderr.write(`FAIL: ${name} wrote no ${JSON.stringify(expected)}:\n${stdout}\n`)
  } catch (error) {
    // Its message names the command and holds what it wrote on standard error.
    process.stderr.write(`FAIL: ${name}: ${error.message}${error.stdout ?? ""}\n`)
  }
  failed = true
}

const fetchIn = (mode, path) => [
  "fetch",
  "--in-process",
  "--mode",
  mode,
  "--browser",
  browser,
  "--location-database",
  locationDatabase,
  "--allow",
  "127.0.0.1",
  "--echo-endpoint",
  `${origin}/trace`,
  `${origin}${path}`
]

try {
  await check("xrio --version", ["--version"], `xrio v${version}`)
  await check("xrio browser path", ["browser", "path"], browser, { XRIO_BROWSER_PATH: browser })
  await check("xrio fetch of an article, in http mode", fetchIn("http", "/article"), article)
  await check("xrio fetch of a PDF in Japanese, in http mode", fetchIn("http", "/japanese.pdf"), japanese)
  await check("xrio fetch of an article, in headless mode", fetchIn("headless", "/article"), article)
} finally {
  server.closeAllConnections()
  server.close()
}
process.exit(failed ? 1 : 0)
