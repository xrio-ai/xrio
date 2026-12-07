// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { addresses } from "./Fixtures.ts"
import { notForwarded } from "./Socks5Exit.ts"

const peer = `${addresses.stun.v4}:3479`
const from = (port: number) => ({ address: addresses.exit.v4, port })
const forwarded = (port: number | undefined, to = peer) => ({ peer: to, bytes: 20, from: port })

describe("notForwarded", () => {
  it("takes each arrival a forward to its peer accounts for, from the port that forward left from", () => {
    assert.deepStrictEqual(
      notForwarded([from(40000), from(40000), from(40001)], [
        forwarded(40000),
        forwarded(40001),
        forwarded(40000)
      ], peer),
      []
    )
  })

  it("gives back one arrival more from a port than forwards left from it", () => {
    assert.deepStrictEqual(notForwarded([from(40000), from(40000)], [forwarded(40000)], peer), [from(40000)])
  })

  it("gives back an arrival from a port no forward left from, as a closed association's", () => {
    assert.deepStrictEqual(notForwarded([from(40001)], [forwarded(40000)], peer), [from(40001)])
  })

  it("gives back an arrival from another address than the exit's, on a port a forward left from", () => {
    const other = { address: "2001:db8::9", port: 40000 }
    assert.deepStrictEqual(notForwarded([other], [forwarded(40000)], peer), [other])
  })

  it("counts no forward to another peer, nor a datagram the exit sent on to no one", () => {
    assert.deepStrictEqual(
      notForwarded(
        [from(40000), from(40001)],
        [forwarded(40000, `${addresses.echo.v4}:443`), forwarded(undefined)],
        peer
      ),
      [from(40000), from(40001)]
    )
  })
})
