// SPDX-License-Identifier: AGPL-3.0-only
// Imported by the test relay of `Browsers.ts`, which Node runs from this file
// as it is, so it imports nothing.

/**
 * Splits the bytes of a DevTools pipe into its messages, for a relay that
 * passes each one on as it came. Feed it the pipe's chunks in order; it calls
 * `each` with every message the chunks complete: its own bytes, from the end
 * of the one before through its NUL, and its text as the driver reads it.
 * That text is the message's share of the pipe's bytes decoded as one stream
 * of UTF-8, as `Framing.decodeMessages` decodes them, so a byte order mark is
 * dropped only where the stream begins, without the NUL. A message the driver
 * leaves out, an empty one, has the text "". Bytes after the last NUL wait for
 * the next chunk.
 */
export const pipeMessages = (each: (raw: Uint8Array, text: string) => void): (chunk: Uint8Array) => void => {
  const decoder = new TextDecoder()
  let pending = new Uint8Array(0)
  return (chunk) => {
    let bytes = new Uint8Array(pending.length + chunk.length)
    bytes.set(pending)
    bytes.set(chunk, pending.length)
    for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0)) {
      const raw = bytes.slice(0, end + 1)
      bytes = bytes.subarray(end + 1)
      // A NUL ends any character before it, so the decoder holds nothing back
      // across a message's end, and the last character decoded is its NUL.
      each(raw, decoder.decode(raw, { stream: true }).slice(0, -1))
    }
    pending = bytes.slice()
  }
}
