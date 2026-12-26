// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Schema } from "effect"
import { fileURLToPath } from "node:url"

class TrustFixtureError extends Schema.TaggedError<TrustFixtureError>()("TrustFixtureError", {
  message: Schema.String
}) {}

/**
 * Selects a temporary NSS store with optional local CA trust for one browser.
 * Requires Linux, HOME and no legacy ~/.pki/nssdb overriding the XDG path.
 */
export const trustDirectory = Effect.fn("Trust.trustDirectory")(function*(trusted: boolean = true) {
  const fileSystem = yield* FileSystem.FileSystem
  const inheritedHome = process.env["HOME"]
  // Keep the Engine's HOME while selecting only the test's NSS store via XDG.
  // Chromium prefers an existing legacy database over XDG. Never modify it.
  // https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.113/crypto/nss_util.cc#41
  if (
    process.platform !== "linux" || inheritedHome === undefined
    || (yield* fileSystem.exists(`${inheritedHome}/.pki/nssdb`))
  ) {
    return yield* new TrustFixtureError({ message: "Require Linux, HOME and no legacy ~/.pki/nssdb" })
  }
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-trust-" })
  yield* fileSystem.makeDirectory(`${directory}/pki/nssdb`, { recursive: true })
  if (trusted) {
    // Real CA trust preserves the normal certificate checks exercised by
    // native controls; an SPKI ignore match can bypass those checks.
    // Reuse the inspectable local CA store originally made for time controls.
    yield* fileSystem.copyFile(
      fileURLToPath(new URL("./fixtures/network-time-cert9.db", import.meta.url)),
      `${directory}/pki/nssdb/cert9.db`
    )
  }
  return directory
})
