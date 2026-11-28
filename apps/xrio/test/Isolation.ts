// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs"
import { networkInterfaces } from "node:os"

/**
 * Whether a test runs where binding off loopback reaches no other machine:
 * inside a container, as CI's runners and the build server's test runs are,
 * each on Docker's bridge network with no published port. Docker writes
 * `/.dockerenv` in every container it starts, and both set `CI=true`.
 * Anywhere else, as on a developer's machine, a test that binds off loopback
 * is skipped, so that no run on a host binds there.
 */
export const inContainer = process.env["CI"] === "true" && existsSync("/.dockerenv")

/** An IPv4 address of this machine that is not loopback: inside a container, its own, on its bridge network. */
export const ownAddress = (): string | undefined =>
  Object.values(networkInterfaces()).flat().find((found) => found?.family === "IPv4" && !found.internal)?.address
