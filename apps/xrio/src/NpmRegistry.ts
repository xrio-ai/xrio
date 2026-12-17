// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The npm registry, as `xrio update` reads it, and only as it runs: the
 * release of the `xrio-ai` package the registry gives as `latest`, and the
 * build of Xrio Browser that release pins, read from the `pinned-build.json`
 * its package holds (`PinnedBuild`). Each request is a GET with no headers
 * but the host's and that the connection closes (`ReleaseList.openDownload`),
 * so that it says nothing of the machine or the user; the package is used
 * only once its SHA-512 is the one the registry gives it.
 */
import { ReleaseList } from "@xrio-ai/engine"
import { Context, Duration, Effect, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { gunzipSync } from "node:zlib"
import * as PinnedBuild from "./PinnedBuild.ts"

/** The name of the package `xrio update` updates: the one that gives the `xrio` command. */
export const packageName = "xrio-ai"

/**
 * The registry `xrio update` reads, npm's own by default, which tests set to
 * a stand-in of their own on this machine's loopback, the one address plain
 * http may reach (`ReleaseList.releaseUrlProblem`).
 */
export const Registry = Context.Reference<string>("xrio/xrio/Registry", {
  defaultValue: () => "https://registry.npmjs.org/"
})

/** The registry could not be read, or gave nothing `xrio update` can use, and why. */
export class RegistryUnavailable extends Schema.TaggedError<RegistryUnavailable>()("RegistryUnavailable", {
  message: Schema.String
}) {}

const unavailable = (message: string) => new RegistryUnavailable({ message })

/** How long the registry may take to answer, and again to send its answer. */
const maxWait = Duration.seconds(30)

/** The longest manifest read: a release's takes a few kilobytes. */
const maxManifestBytes = 1024 * 1024

/** The longest package read, packed and unpacked: a release's takes about 4 MB packed and 13 MB unpacked. */
const maxPackageBytes = 256 * 1024 * 1024

/** A release of the package, as the registry's manifest of it gives what `xrio update` reads. */
const Manifest = Schema.Struct({
  version: Schema.String,
  dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.String })
})

/** A release of the package the registry gives: its version, and where its package is, with its SHA-512. */
export type Release = typeof Manifest.Type

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/** The whole body of `response`, failing past `maxBytes` or once `maxWait` has passed. */
const bodyOf = (response: IncomingMessage, maxBytes: number) =>
  Effect.callback<Buffer, RegistryUnavailable>((resume) => {
    const chunks: Array<Buffer> = []
    let length = 0
    response.on("data", (chunk: Buffer) => {
      length += chunk.length
      if (length > maxBytes) {
        response.destroy()
        resume(Effect.fail(unavailable(`its answer is longer than ${maxBytes} bytes`)))
        return
      }
      chunks.push(chunk)
    })
    response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))))
    response.on("error", (error) => resume(Effect.fail(unavailable(error.message))))
    return Effect.sync(() => response.destroy())
  }).pipe(
    Effect.timeoutOrElse({
      duration: maxWait,
      orElse: () => Effect.fail(unavailable("its answer did not end in time"))
    })
  )

/** The body of `url`'s answer, following redirects as a release's download does, up to `maxBytes`. */
const read = (url: URL, maxBytes: number) =>
  ReleaseList.openDownload(url, url, maxWait).pipe(
    Effect.flatMap((response) => bodyOf(response, maxBytes)),
    Effect.catchTag("ReleaseUnavailable", (error) => Effect.fail(unavailable(error.reason))),
    Effect.scoped
  )

/**
 * The release the registry gives as `latest`: its manifest, at
 * `<registry>/xrio-ai/latest`, read for its version and its package's
 * address and SHA-512.
 */
export const latest = Effect.fn("NpmRegistry.latest")(function*() {
  const registry = yield* Registry
  const url = URL.parse(`${packageName}/latest`, registry.endsWith("/") ? registry : `${registry}/`)
  if (url === null) return yield* unavailable("its address is no URL")
  const body = yield* read(url, maxManifestBytes)
  return yield* decodeManifest(body.toString("utf8")).pipe(
    Effect.mapError((error) => unavailable(`its manifest of ${packageName} cannot be read: ${error.message}`))
  )
}, Effect.mapError((error) => unavailable(`The npm registry cannot be read: ${error.message}`)))

/**
 * Whether `bytes` are what `integrity` names, as npm writes it: one or more
 * `sha512-<base64>` values, of which one must match. A value of another
 * algorithm is not taken, so a package named only by SHA-1 is refused.
 */
const matches = (bytes: Uint8Array, integrity: string) => {
  const digest = createHash("sha512").update(bytes).digest("base64")
  return integrity.split(/\s+/u).some((value) => value === `sha512-${digest}`)
}

/** The length of the tar archive's entry whose header starts at `offset`, from its octal size field. */
const entrySize = (archive: Buffer, offset: number) =>
  Number.parseInt(archive.subarray(offset + 124, offset + 136).toString("latin1").replace(/\0.*$/su, "").trim(), 8)

/** A NUL-ended text of the tar header at `offset`, from `start` for `length` bytes. */
const headerText = (archive: Buffer, offset: number, start: number, length: number) =>
  archive.subarray(offset + start, offset + start + length).toString("utf8").replace(/\0.*$/su, "")

/**
 * The bytes of the regular file `name` in `archive`, a tar archive as npm
 * packs one (ustar, its paths under `package/`), or none: each header's name
 * is read with the ustar prefix before it, and an entry of any other kind,
 * as an extended header, is passed over by its size.
 */
const fileIn = (archive: Buffer, name: string): Option.Option<Buffer> => {
  let offset = 0
  while (offset + 512 <= archive.length) {
    // Two blocks of zeros end an archive; one is enough to tell there is no further header.
    if (archive[offset] === 0) return Option.none()
    const size = entrySize(archive, offset)
    if (!Number.isSafeInteger(size) || size < 0) return Option.none()
    const type = String.fromCharCode(archive[offset + 156] ?? 0)
    const prefix = headerText(archive, offset, 257, 6) === "ustar" ? headerText(archive, offset, 345, 155) : ""
    const path = prefix === ""
      ? headerText(archive, offset, 0, 100)
      : `${prefix}/${headerText(archive, offset, 0, 100)}`
    const start = offset + 512
    if ((type === "0" || type === "\0") && path === name) return Option.some(archive.subarray(start, start + size))
    offset = start + Math.ceil(size / 512) * 512
  }
  return Option.none()
}

/**
 * The build of Xrio Browser `release` pins: its package, downloaded from
 * the address the registry gives, used only once its SHA-512 is the one the
 * registry gives it, then unpacked in memory for its `pinned-build.json`,
 * read as `xrio browser install` reads this release's (`PinnedBuild`). None
 * where its package holds no pin, as a release built without a release list.
 */
export const pinOf = Effect.fn("NpmRegistry.pinOf")(function*(release: Release) {
  const url = URL.parse(release.dist.tarball)
  if (url === null) return yield* unavailable("the address of its package is no URL")
  const packed = yield* read(url, maxPackageBytes)
  if (!matches(packed, release.dist.integrity)) {
    return yield* unavailable("its package's SHA-512 is not the one the registry gives it")
  }
  const archive = yield* Effect.try({
    try: () => gunzipSync(packed, { maxOutputLength: maxPackageBytes }),
    catch: () => unavailable("its package cannot be unpacked")
  })
  const pin = fileIn(archive, `package/${PinnedBuild.pinFileName}`)
  if (Option.isNone(pin)) return Option.none<PinnedBuild.PinnedBuild>()
  return Option.some(
    yield* PinnedBuild.fromText(pin.value.toString("utf8")).pipe(
      Effect.mapError((error) => unavailable(`its package's pin cannot be read: ${error.message}`))
    )
  )
}, Effect.mapError((error) => unavailable(`The package of ${packageName} cannot be read: ${error.message}`)))
