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
class RegistryUnavailable extends Schema.TaggedError<RegistryUnavailable>()("RegistryUnavailable", {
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
  engines: Schema.optionalKey(Schema.Struct({ node: Schema.optionalKey(Schema.String) })),
  dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.String })
})

/** A release of the package the registry gives: its version, and where its package is, with its SHA-512. */
export type Release = typeof Manifest.Type

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/**
 * The body of `url`'s answer, following redirects as a release's download
 * does (`ReleaseList.openDownload`), up to `maxBytes`, within `maxWait` for
 * it to begin and again for it to end.
 */
const read = Effect.fn("NpmRegistry.read")(
  function*(url: URL, maxBytes: number) {
    const response = yield* ReleaseList.openDownload(url, url, maxWait)
    return yield* ReleaseList.bodyOf(response, maxBytes).pipe(
      Effect.timeoutOrElse({
        duration: maxWait,
        orElse: () => Effect.fail(new ReleaseList.ReleaseUnavailable({ reason: "its answer did not end in time" }))
      })
    )
  },
  Effect.scoped,
  Effect.mapError((error) => unavailable(error.reason))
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
const entrySize = (archive: Uint8Array, offset: number) =>
  Number.parseInt(
    Buffer.from(archive.subarray(offset + 124, offset + 136)).toString("latin1").replace(/\0.*$/su, "").trim(),
    8
  )

/** A NUL-ended text of the tar header at `offset`, from `start` for `length` bytes. */
const headerText = (archive: Uint8Array, offset: number, start: number, length: number) =>
  Buffer.from(archive.subarray(offset + start, offset + start + length)).toString("utf8").replace(/\0.*$/su, "")

/**
 * The bytes of the regular file `name` in `archive`, a tar archive as npm
 * packs one (ustar, its paths under `package/`), or none: each header's name
 * is read with the ustar prefix before it, and an entry of any other kind,
 * as an extended header, is passed over by its size.
 */
export const fileInTar = (archive: Uint8Array, name: string): Option.Option<Uint8Array> => {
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
 * The package of `release`, downloaded from the address the registry gives,
 * and used only once its SHA-512 is the one the registry gives it: the bytes
 * `xrio update` reads the pin from and npm installs, so that what is checked
 * is what is installed, whatever registry npm itself would read.
 */
export const download = Effect.fn("NpmRegistry.download")(function*(release: Release) {
  const url = URL.parse(release.dist.tarball)
  if (url === null) return yield* unavailable("the address of its package is no URL")
  const packed = yield* read(url, maxPackageBytes)
  return matches(packed, release.dist.integrity)
    ? packed
    : yield* unavailable("its package's SHA-512 is not the one the registry gives it")
}, Effect.mapError((error) => unavailable(`The package of ${packageName} cannot be read: ${error.message}`)))

/**
 * The build of Xrio Browser the package `packed` pins, a release's as
 * `download` gives it: unpacked in memory for its `pinned-build.json`, read
 * as `xrio browser install` reads this release's (`PinnedBuild`). None where
 * it holds no pin, as a release built without a release list.
 */
export const pinIn = Effect.fn("NpmRegistry.pinIn")(function*(packed: Uint8Array) {
  const archive = yield* Effect.try({
    try: () => gunzipSync(packed, { maxOutputLength: maxPackageBytes }),
    catch: () => unavailable("it cannot be unpacked")
  })
  const pin = fileInTar(archive, `package/${PinnedBuild.pinFileName}`)
  if (Option.isNone(pin)) return Option.none<PinnedBuild.PinnedBuild>()
  return Option.some(
    yield* PinnedBuild.fromText(Buffer.from(pin.value).toString("utf8")).pipe(
      Effect.mapError((error) => unavailable(`its pin cannot be read: ${error.message}`))
    )
  )
}, Effect.mapError((error) => unavailable(`The package of ${packageName} cannot be read: ${error.message}`)))
