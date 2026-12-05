// SPDX-License-Identifier: AGPL-3.0-only
// Checks sign-list.mjs, with keys made here for each run and never kept:
// - the list it writes is the one an Engine of this repository reads
//   (ReleaseList.ts's opened), signed by the key it was given, and signing
//   the text's bytes as written, characters beyond ASCII among them;
// - --throwaway signs with a new key each run, which the public half it
//   prints verifies, and refuses where RELEASE_LIST_SIGNING_KEY is set;
// - it refuses, writing nothing, a key that is not set, that Node cannot
//   read or that is not Ed25519, a text that is not UTF-8, and an <out>
//   that exists already, and nothing it prints holds any part of a key;
// - it imports Node's own modules alone.
import { spawnSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as ReleaseKeys from "../../packages/engine/src/ReleaseKeys.ts"
import * as ReleaseList from "../../packages/engine/src/ReleaseList.ts"

const script = fileURLToPath(new URL("sign-list.mjs", import.meta.url))
const work = mkdtempSync(join(tmpdir(), "test-sign-list-"))
const failures = []
const fail = (what) => failures.push(what)

// A key as openssl genpkey writes one, with its public half as ReleaseKeys reads it.
const ed25519 = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64")
  return { pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), raw }
}
// A Result of the Engine's, read by its tag, since effect is the Engine's
// dependency and not this folder's.
const isFailure = (result) => result._tag === "Failure"
const trusted = (raw) => {
  const key = ReleaseKeys.trustedKey(raw)
  if (isFailure(key)) throw new Error(`${raw} is no key ReleaseKeys reads: ${key.failure}`)
  return key.success
}

let cases = 0
// Runs sign-list.mjs on <text>'s bytes with <args> before its two paths and
// <key> as RELEASE_LIST_SIGNING_KEY where it is given, in an environment of
// PATH alone, so that no key of the caller's reaches it.
const run = (text, { key, args = [], out } = {}) => {
  cases += 1
  const textPath = join(work, `text-${cases}`)
  const outPath = out ?? join(work, `out-${cases}`)
  writeFileSync(textPath, text)
  const env = { PATH: process.env.PATH ?? "" }
  if (key !== undefined) env.RELEASE_LIST_SIGNING_KEY = key
  const result = spawnSync(process.execPath, [script, ...args, textPath, outPath], { env, encoding: "utf8" })
  return { ...result, outPath, printed: `${result.stdout}${result.stderr}` }
}
// The served list at <path>, as an Engine trusting <keys> opens it, or why not.
const opened = (path, keys) => ReleaseList.opened(readFileSync(path), keys)
// The lines of a key's PEM that hold its bytes, which nothing printed may hold.
const keyLines = (pem) => pem.split("\n").filter((line) => line !== "" && !line.startsWith("-----"))
const refused = (what, result, says) => {
  if (result.status !== 1) fail(`${what}: exit ${result.status}, not 1`)
  if (!result.stderr.includes(says)) fail(`${what}: it does not say "${says}": ${result.stderr}`)
  if (existsSync(result.outPath)) fail(`${what}: it wrote ${result.outPath}`)
}

try {
  const text = `{"issuedAt":1,"builds":[],"note":"caf\u{e9} ${String.fromCodePoint(0x1f600)}"}\n`

  // The release's key: the list an Engine trusting that key reads.
  const key = ed25519()
  const signed = run(text, { key: key.pem })
  if (signed.status !== 0) fail(`a list signed with a key: exit ${signed.status}: ${signed.stderr}`)
  else {
    const read = opened(signed.outPath, [trusted(key.raw)])
    if (isFailure(read)) fail(`an Engine trusting the key refuses the list: ${read.failure}`)
    else if (read.success.text !== text) fail("the list's text is not the text given, byte for byte")
    const served = JSON.parse(readFileSync(signed.outPath, "utf8"))
    const id = trusted(key.raw).id
    if (readFileSync(signed.outPath, "utf8") !== ReleaseList.servedText(text, served.signatures)) {
      fail("the list is not in the form ReleaseList.servedText gives")
    }
    if (JSON.stringify(served.signatures.map((signature) => signature.key)) !== JSON.stringify([id])) {
      fail(`the list is not signed once, by the key ${id}`)
    }
    if (signed.stdout !== `Signed with the key ${id}\n`) fail(`it prints ${signed.stdout}`)
    if (!isFailure(opened(signed.outPath, [trusted(ed25519().raw)]))) {
      fail("an Engine trusting another key reads the list")
    }
  }
  for (const line of keyLines(key.pem)) if (signed.printed.includes(line)) fail("what it prints holds the key")

  // A throwaway key: a new one each run, which the half it prints verifies.
  const ids = []
  for (let n = 0; n < 2; n++) {
    const once = run(text, { args: ["--throwaway"] })
    const printed = once.stdout.match(/^Signed with a throwaway key, ([0-9a-f]{16}), whose public half is (\S{44})\n$/u)
    if (once.status !== 0 || printed === null) {
      fail(`a list signed with a throwaway key: exit ${once.status}: ${once.printed}`)
      continue
    }
    ids.push(printed[1])
    const read = opened(once.outPath, [trusted(printed[2])])
    if (isFailure(read) || read.success.text !== text || trusted(printed[2]).id !== printed[1]) {
      fail("the public half it prints does not verify the list signed with the throwaway key")
    }
  }
  if (ids.length === 2 && ids[0] === ids[1]) fail("two runs with --throwaway signed with one key")
  refused(
    "--throwaway beside the release's key",
    run(text, { args: ["--throwaway"], key: key.pem }),
    "--throwaway is refused where RELEASE_LIST_SIGNING_KEY is set"
  )

  // Keys refused, and nothing of them printed.
  refused("no key", run(text), "RELEASE_LIST_SIGNING_KEY is not set")
  refused("an empty key", run(text, { key: "" }), "RELEASE_LIST_SIGNING_KEY is not set")
  const garbled = `${key.pem.slice(0, 40)}garbled${key.pem.slice(60)}`
  const unread = run(text, { key: garbled })
  refused("a key Node cannot read", unread, "RELEASE_LIST_SIGNING_KEY holds no private key Node reads")
  for (const line of keyLines(garbled)) if (unread.printed.includes(line)) fail("what it prints holds the garbled key")
  const curve = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" })
    .toString()
  const other = run(text, { key: curve })
  refused("a key that is not Ed25519", other, "RELEASE_LIST_SIGNING_KEY holds no Ed25519 key")
  for (const line of keyLines(curve)) if (other.printed.includes(line)) fail("what it prints holds the other key")

  // Texts and places refused.
  refused("a text that is not UTF-8", run(Buffer.from([0x7b, 0xff, 0x7d]), { key: key.pem }), "is not UTF-8 text")
  const taken = join(work, "taken")
  writeFileSync(taken, "kept")
  const over = run(text, { key: key.pem, out: taken })
  if (over.status !== 1 || !over.stderr.includes("cannot be written as a new file: EEXIST")) {
    fail(`an <out> that exists: exit ${over.status}: ${over.stderr}`)
  }
  if (readFileSync(taken, "utf8") !== "kept") fail("it wrote over an <out> that exists")
  const usage = spawnSync(process.execPath, [script, "only-one"], { env: { PATH: process.env.PATH ?? "" } })
  if (usage.status !== 2) fail(`one argument: exit ${usage.status}, not 2`)

  // Node's own modules alone.
  const imports = [...readFileSync(script, "utf8").matchAll(/^import .* from "([^"]+)"$/gmu)].map((found) => found[1])
  if (imports.length === 0 || imports.some((specifier) => !specifier.startsWith("node:"))) {
    fail(`it imports more than Node's own modules: ${imports.join(", ")}`)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(`sign-list.mjs passes its ${cases} runs\n`)
