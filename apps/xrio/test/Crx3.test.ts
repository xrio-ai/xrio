// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import * as Crx3 from "../src/Crx3.ts"
import * as WidevineDownload from "../src/WidevineDownload.ts"
import { crx3Of, keyOf, lengthDelimited, zipOf } from "./Crx3Files.ts"

const component = keyOf("RSA")
const publisher = keyOf("ECDSA")
const keys: Crx3.RequiredKeys = { component: component.sha256, publisher: publisher.sha256 }
const archive = zipOf([{ name: "manifest.json", bytes: new TextEncoder().encode("{}") }])

/** Why `file` is refused, or a failure of the test where it verifies. */
const refusal = (file: Uint8Array) => {
  const verified = Crx3.verifiedArchive(file, keys)
  assert.isTrue(Result.isFailure(verified))
  return Result.isFailure(verified) ? verified.failure.reason : ""
}

describe("Crx3", () => {
  it("names Google's Widevine key by the identifier Chromium gives the component", () => {
    assert.strictEqual(Crx3.idOfKeyHash(WidevineDownload.google.keys.component), "oimompecagnajdejgnnjijobebaeigek")
  })

  it("gives the archive of a file both required keys signed, past a header field it does not know", () => {
    const verified = Crx3.verifiedArchive(
      crx3Of({ archive, signers: [component, publisher], extraHeader: lengthDelimited(5, new Uint8Array([1])) }),
      keys
    )
    assert.deepStrictEqual(Result.map(verified, (bytes) => Buffer.from(bytes)), Result.succeed(Buffer.from(archive)))
  })

  it("refuses an archive other than the one signed", () => {
    const other = zipOf([{ name: "manifest.json", bytes: new TextEncoder().encode("[]") }])
    assert.match(
      refusal(crx3Of({ archive, signers: [component, publisher], archiveWritten: other })),
      /signature that does not verify/
    )
  })

  it("refuses a file the publisher's key did not sign, or the component's", () => {
    assert.match(refusal(crx3Of({ archive, signers: [component] })), /the publisher's key, [0-9a-f]{64}, did not sign/)
    const stranger = keyOf("RSA")
    assert.match(
      refusal(crx3Of({ archive, signers: [stranger, publisher], crxId: component.sha256.slice(0, 32) })),
      /the component's key, [0-9a-f]{64}, did not sign/
    )
  })

  it("refuses a file that declares another component, though both keys signed it", () => {
    assert.match(
      refusal(crx3Of({ archive, signers: [component, publisher], crxId: publisher.sha256.slice(0, 32) })),
      /does not declare the component/
    )
  })

  it("refuses a key in the list of the other kind of proof, and a signer whose signature is not good", () => {
    assert.match(
      refusal(crx3Of({ archive, signers: [component, publisher], misfiled: keyOf("RSA") })),
      /ECDSA proof of the key [0-9a-f]{64} has a key of type rsa/
    )
  })

  it("refuses a header that holds the end of a ZIP record, which could unpack as another archive", () => {
    assert.match(
      refusal(crx3Of({
        archive,
        signers: [component, publisher],
        extraHeader: lengthDelimited(5, new Uint8Array([0x50, 0x4b, 0x05, 0x06]))
      })),
      /end of a ZIP file's record/
    )
  })

  it("refuses a file that is no CRX3 file", () => {
    assert.match(refusal(archive), /does not start as a CRX file does/)
    const file = Buffer.from(crx3Of({ archive, signers: [component, publisher] }))
    file.writeUInt32LE(2, 4)
    assert.match(refusal(file), /CRX format 2/)
    file.writeUInt32LE(3, 4)
    file.writeUInt32LE(file.length, 8)
    assert.match(refusal(file), /header runs past/)
  })

  it.prop("reads every length-delimited field it is given, in order", [
    Schema.Array(
      Schema.Struct({
        field: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 536870911 })),
        value: Schema.Uint8Array
      })
    )
  ], ([fields]) => {
    const read = Crx3.lengthDelimitedFields(
      Buffer.concat(fields.map(({ field, value }) => lengthDelimited(field, value)))
    )
    assert.deepStrictEqual(
      Result.map(read, (all) => all.map(({ field, value }) => ({ field, value: Buffer.from(value) }))),
      Result.succeed(fields.map(({ field, value }) => ({ field, value: Buffer.from(value) })))
    )
  })

  it.prop("refuses, and never throws on, any bytes that start as a CRX3 file but are not one signed", [
    Schema.Uint8Array
  ], ([bytes]) => {
    const start = Buffer.alloc(12)
    start.write("Cr24", 0, "latin1")
    start.writeUInt32LE(3, 4)
    start.writeUInt32LE(Math.min(bytes.length, 64), 8)
    assert.isTrue(Result.isFailure(Crx3.verifiedArchive(Buffer.concat([start, bytes]), keys)))
    assert.isTrue(Result.isFailure(Crx3.verifiedArchive(bytes, keys)))
  })
})
