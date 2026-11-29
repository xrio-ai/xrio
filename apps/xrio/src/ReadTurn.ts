// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Layer, Semaphore } from "effect"

/**
 * The Engine's one turn to read Batches' results, which every read of them
 * takes, through each interface, for as long as it reads them and makes its
 * answer of them: the REST API's reads of a part and a follower's reads of
 * its events (`RestHandlers`), and the MCP server's reads of a part of a
 * Batch's pages (`McpTools`). One read of a part of large pages held 2.8 to
 * 5.0 times its answer's bytes while it read, decoded and encoded it, in the
 * cases measured, so that reads side by side, through one interface or two,
 * would hold as many times that.
 */
export class ReadTurn extends Context.Service<ReadTurn, Semaphore.Semaphore>()("xrio/xrio/ReadTurn") {}

/** The Engine's read turn, free at first. */
export const layer = Layer.effect(ReadTurn, Semaphore.make(1))
