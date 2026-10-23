// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Page } from "@xrio/driver"
import { failedOnItsExit } from "../src/Fetcher.ts"

const failure = (reason: string, requestSent = false) =>
  new Page.NavigationError({ url: "https://a.test/", reason, download: false, requestSent })

describe("failedOnItsExit", () => {
  it("is true for a failed TLS handshake or tunnel, which no site has read a request on", () => {
    for (
      const reason of [
        "net::ERR_SSL_PROTOCOL_ERROR",
        "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
        "net::ERR_TUNNEL_CONNECTION_FAILED"
      ]
    ) {
      assert.isTrue(failedOnItsExit(failure(reason)), reason)
    }
  })

  it("is false once a request was sent or redirected, which a server may have read", () => {
    assert.isFalse(failedOnItsExit(failure("net::ERR_SSL_PROTOCOL_ERROR", true)))
    assert.isFalse(failedOnItsExit(failure("net::ERR_TUNNEL_CONNECTION_FAILED", true)))
  })

  it("is false for errors a site gives when it refuses a request it has read, and for any other", () => {
    for (
      const reason of [
        "net::ERR_CONNECTION_CLOSED",
        "net::ERR_CONNECTION_RESET",
        "net::ERR_EMPTY_RESPONSE",
        "net::ERR_NAME_NOT_RESOLVED",
        "net::ERR_ABORTED",
        "Only http and https URLs can be loaded"
      ]
    ) {
      assert.isFalse(failedOnItsExit(failure(reason)), reason)
    }
  })
})
