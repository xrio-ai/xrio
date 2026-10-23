// SPDX-License-Identifier: AGPL-3.0-only
import { createSocket } from "node:dgram"
import { appendFileSync } from "node:fs"
import { createServer, isIPv6 } from "node:net"
import { fileURLToPath } from "node:url"

/** A DNS query's question: its name and record type. */
export interface Question {
  readonly name: string
  readonly type: number
}

/**
 * The first question of a DNS query, and where it ends, or undefined for a
 * message that is not a query or does not hold a whole question.
 */
export const question = (message: Uint8Array): (Question & { readonly end: number }) | undefined => {
  if (message.length < 12) return undefined
  const isResponse = ((message[2] ?? 0) & 0x80) !== 0
  const count = ((message[4] ?? 0) << 8) | (message[5] ?? 0)
  if (isResponse || count < 1) return undefined
  const labels: Array<string> = []
  let at = 12
  for (;;) {
    const length = message[at]
    // A query's name is never compressed: a pointer, like a label longer than 63, is malformed here.
    if (length === undefined || length > 63) return undefined
    at += 1
    if (length === 0) break
    if (at + length > message.length) return undefined
    labels.push(new TextDecoder().decode(message.subarray(at, at + length)))
    at += length
  }
  if (at + 4 > message.length) return undefined
  return { name: labels.join(".").toLowerCase(), type: ((message[at] ?? 0) << 8) | (message[at + 1] ?? 0), end: at + 4 }
}

/**
 * The answer refusing `message`: its id and first question, the response bit
 * set, its opcode and recursion bit kept, and the REFUSED code, with no
 * records. Undefined where `question` finds no question.
 */
export const refused = (message: Uint8Array): Uint8Array | undefined => {
  const asked = question(message)
  if (asked === undefined) return undefined
  const answer = Uint8Array.from(message.subarray(0, asked.end))
  answer[2] = 0x80 | ((message[2] ?? 0) & 0x79)
  answer[3] = 0x05
  answer.set([0, 1, 0, 0, 0, 0, 0, 0], 4)
  return answer
}

/**
 * The answer to `message` that gives its name `addresses`, IPv4 ones, for an A
 * query, and no record for any other type: its id and first question, the
 * response and recursion-available bits set, no error. Undefined where
 * `question` finds no question.
 */
export const answered = (message: Uint8Array, addresses: ReadonlyArray<string>): Uint8Array | undefined => {
  const asked = question(message)
  if (asked === undefined) return undefined
  const records = asked.type === 1 ? addresses : []
  const head = Uint8Array.from(message.subarray(0, asked.end))
  head[2] = 0x80 | ((message[2] ?? 0) & 0x79)
  head[3] = 0x80
  head.set([0, 1, records.length >> 8, records.length & 0xff, 0, 0, 0, 0], 4)
  // Each record points to the question's name, at offset 12, with a minute to live.
  const answers = records.flatMap((address) =>
    [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4].concat(address.split(".").map(Number))
  )
  return Uint8Array.from([...head, ...answers])
}

/**
 * Listens on port 53 of each address, over UDP and TCP, and appends each
 * query to `log` as a JSON line, after a first line saying it listens. Every
 * query is refused, so nothing is ever resolved.
 */
const listen = (log: string, addresses: ReadonlyArray<string>) => {
  const record = (address: string, transport: string, message: Uint8Array) => {
    const asked = question(message)
    appendFileSync(
      log,
      `${JSON.stringify({ address, transport, name: asked?.name ?? null, type: asked?.type ?? null })}\n`
    )
    return refused(message)
  }
  const fail = (error: Error) => {
    appendFileSync(log, `error ${error.message}\n`)
    process.exit(1)
  }
  const started = addresses.flatMap((address) => [
    new Promise<void>((resolve) => {
      const socket = createSocket(isIPv6(address) ? "udp6" : "udp4")
      socket.on("error", fail)
      socket.on("message", (message, peer) => {
        const answer = record(address, "udp", message)
        if (answer !== undefined) socket.send(answer, peer.port, peer.address)
      })
      socket.bind(53, address, resolve)
    }),
    new Promise<void>((resolve) => {
      const server = createServer((connection) => {
        let buffered = Buffer.alloc(0)
        connection.on("error", () => connection.destroy())
        connection.on("data", (data) => {
          buffered = Buffer.concat([buffered, data])
          while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
            const length = buffered.readUInt16BE(0)
            const answer = record(address, "tcp", buffered.subarray(2, 2 + length))
            buffered = buffered.subarray(2 + length)
            if (answer !== undefined) {
              connection.write(Buffer.concat([Buffer.from([answer.length >> 8, answer.length & 0xff]), answer]))
            }
          }
        })
      })
      server.on("error", fail)
      server.listen(53, address, resolve)
    })
  ])
  void Promise.all(started).then(() => appendFileSync(log, `listening ${addresses.join(" ")}\n`))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [log, ...addresses] = process.argv.slice(2)
  if (log === undefined || addresses.length === 0) {
    process.stderr.write("usage: resolver.ts LOG ADDRESS...\n")
    process.exit(2)
  }
  listen(log, addresses)
}
