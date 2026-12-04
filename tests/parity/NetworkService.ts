// SPDX-License-Identifier: AGPL-3.0-only
import { signalDescendant } from "@xrio-dev/engine/test/Signals"

/**
 * How many steps below the browser's own process its network service may be,
 * as `ps` gives each parent: its child, or a process under one or two of the
 * zygotes Chromium starts other processes from on Linux.
 */
const serviceDepth = 3

/** A network service a test kills: its ID and its browser's own process, as the browser gave them, and its start. */
export interface NetworkService {
  readonly id: number
  /** The browser's own process, the entry of type `browser` in `SystemInfo.getProcessInfo`, if it gave one. */
  readonly browser: number | undefined
  /** Its start, as `startOf` read it as the test learned its ID. */
  readonly started: string | undefined
}

/**
 * Kills `service` at once with SIGKILL, as a crash would, only while its
 * browser's own process is its ancestor, at most `serviceDepth` steps up, and
 * while it still has its start (`signalDescendant`), and says whether it did.
 * So an ID the system gave another process once the service ended is not
 * signalled. With no browser process given, it kills nothing.
 */
export const killNetworkService = (service: NetworkService): boolean =>
  service.browser !== undefined
  && signalDescendant(
    service.id,
    {
      ancestor: service.browser,
      generations: serviceDepth,
      started: service.started
    },
    "SIGKILL"
  )
