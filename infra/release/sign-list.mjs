// SPDX-License-Identifier: AGPL-3.0-only
// Signs a release list's text, as the release workflow's signing job does:
//
//   RELEASE_LIST_SIGNING_KEY=... node sign-list.mjs <text> <out>
//   node sign-list.mjs --throwaway <text> <out>
//
// <text> is the list's text as the list's writer wrote it; <out>, a new
// file, gets the list as it is served: that text as one string and its
// Ed25519 signature beside it, the form the Engine reads (ReleaseList.ts's
// servedText), so that what is signed is the text's bytes as written.
//
// The key is the private half in RELEASE_LIST_SIGNING_KEY, as openssl
// genpkey writes an Ed25519 key, read from the environment of this one
// process: it is never written to a file, given as an argument or printed,
// and no message names any of it. With --throwaway, the key is one made in
// this process and lost when it ends, for a rehearsal, which no release
// trusts; it refuses where RELEASE_LIST_SIGNING_KEY is set, so that a
// rehearsal never runs beside the release's key, and prints the throwaway
// key's public half, which a rehearsal's record checks the list with.
//
// It takes Node's own modules alone, so that nothing outside Node runs in
// the process that holds the key. It exits 0 once <out> is written, 1 when
// it refuses, saying why, and 2 when its arguments cannot be read.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const variable = "RELEASE_LIST_SIGNING_KEY"

const refuse = (why, status = 1) => {
  process.stderr.write(`sign-list.mjs: ${why}\n`)
  process.exit(status)
}

const args = process.argv.slice(2)
const throwaway = args[0] === "--throwaway"
const [textPath, outPath, ...rest] = throwaway ? args.slice(1) : args
if (textPath === undefined || outPath === undefined || rest.length > 0) {
  refuse(`usage: ${variable}=... node sign-list.mjs <text> <out>, or node sign-list.mjs --throwaway <text> <out>`, 2)
}

// The key, and the environment cleared of it, so that nothing this process
// might start later inherits it.
const keyOf = () => {
  if (throwaway) {
    if (process.env[variable] !== undefined) refuse(`--throwaway is refused where ${variable} is set`)
    return generateKeyPairSync("ed25519").privateKey
  }
  const pem = process.env[variable]
  delete process.env[variable]
  if (pem === undefined || pem === "") refuse(`${variable} is not set`)
  let key
  try {
    key = createPrivateKey(pem)
  } catch {
    // Node's message is left out: what it says of a key it cannot read is not ours to print.
    refuse(`${variable} holds no private key Node reads`)
  }
  if (key.asymmetricKeyType !== "ed25519") refuse(`${variable} holds no Ed25519 key`)
  return key
}

let bytes
try {
  bytes = readFileSync(textPath)
} catch (error) {
  refuse(`${textPath} cannot be read: ${error.code ?? "unknown error"}`)
}
let text
try {
  // The Engine reads the served list only as UTF-8 that no byte breaks, so
  // this signs nothing else: a broken sequence would be read as another
  // character, and the bytes signed would not be the text read.
  text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
} catch {
  refuse(`${textPath} is not UTF-8 text`)
}

const privateKey = keyOf()
const publicKey = createPublicKey(privateKey)
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")
// The key's identifier, as ReleaseKeys.ts names it: the first 16 hexadecimal
// digits of the SHA-256 of its public half's 32 bytes.
const id = createHash("sha256").update(raw).digest("hex").slice(0, 16)
const signature = sign(null, bytes, privateKey)
if (!verify(null, bytes, publicKey, signature)) refuse("the signature made does not verify")
const served = `${JSON.stringify({ list: text, signatures: [{ key: id, signature: signature.toString("base64") }] })}\n`
try {
  writeFileSync(outPath, served, { flag: "wx", mode: 0o644 })
} catch (error) {
  refuse(`${outPath} cannot be written as a new file: ${error.code ?? "unknown error"}`)
}
process.stdout.write(
  throwaway
    ? `Signed with a throwaway key, ${id}, whose public half is ${raw.toString("base64")}\n`
    : `Signed with the key ${id}\n`
)
