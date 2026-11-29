// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The challenges an Engine gives for a request to stop it
 * (`POST /v1/engine/challenge`), each taken once (`RestHandlers`).
 *
 * @module
 */
import { engineChallengeMs } from "@xrio/contract"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/** A challenge's bytes: when it was given, 8; random, 8; and its MAC, 16. */
const givenAtBytes = 8
const randomPartBytes = 8
const macBytes = 16

/**
 * The challenges an Engine gives for a request to stop it, on `SteadyClock`'s
 * clock. Each says itself when it was given: 32 bytes, the time, 8 random
 * bytes, and a MAC of both under a secret this instance of the Engine makes
 * as it starts, which no other process holds, another Engine's included. So
 * the Engine keeps none of those it gives, no number of challenges others ask
 * for can make it forget one, and an Engine that took another's place
 * refuses them. A challenge is taken once, by a request to stop that names it
 * within `engineChallengeMs` and whose digest holds (`RestHandlers`), and is
 * refused once taken, so that a request to stop heard by anyone cannot be
 * sent again. A request whose digest does not hold takes nothing. Only a stop
 * that holds takes one, and that stop ends the Engine, so what it keeps of
 * those taken stays a few.
 */
export class StopChallenges {
  private readonly secret = randomBytes(32)
  private readonly taken = new Set<string>()

  private macOf(head: Buffer): Buffer {
    return createHmac("sha256", this.secret).update(head).digest().subarray(0, macBytes)
  }

  /** A new challenge, given at `now`, in base64url with no padding. */
  give(now: number): string {
    const head = Buffer.alloc(givenAtBytes + randomPartBytes)
    head.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(now))))
    randomBytes(randomPartBytes).copy(head, givenAtBytes)
    return Buffer.concat([head, this.macOf(head)]).toString("base64url")
  }

  /**
   * Whether this instance gave `challenge` within `engineChallengeMs` of
   * `now` and has not taken it: its MAC compared in constant time. Taking
   * nothing.
   */
  private gave(challenge: string, now: number): boolean {
    const bytes = Buffer.from(challenge, "base64url")
    if (bytes.length !== givenAtBytes + randomPartBytes + macBytes) return false
    const head = bytes.subarray(0, givenAtBytes + randomPartBytes)
    if (!timingSafeEqual(bytes.subarray(givenAtBytes + randomPartBytes), this.macOf(head))) return false
    const at = Number(head.readBigUInt64BE())
    return at <= now && now - at < engineChallengeMs && !this.taken.has(challenge)
  }

  /**
   * Takes `challenge`, when this instance gave it within `engineChallengeMs`
   * of `now` and has not taken it (`gave`), in one step with nothing between
   * the check and the take: whether it took it.
   */
  take(challenge: string, now: number): boolean {
    if (!this.gave(challenge, now)) return false
    this.taken.add(challenge)
    return true
  }
}
