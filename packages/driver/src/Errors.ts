// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

/** The browser answered a command with an error. */
export class CdpProtocolError extends Schema.TaggedError<CdpProtocolError>()("CdpProtocolError", {
  method: Schema.String,
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optionalKey(Schema.String)
}) {}

/**
 * The browser can no longer be reached through this connection: the
 * connection ended, so no answer can arrive, or the browser is closing.
 */
export class CdpConnectionClosed extends Schema.TaggedError<CdpConnectionClosed>()("CdpConnectionClosed", {
  reason: Schema.String
}) {}

/** The browser did not answer a command in time. */
export class CdpTimeout extends Schema.TaggedError<CdpTimeout>()("CdpTimeout", {
  method: Schema.String,
  timeoutMs: Schema.Int
}) {}

/** Every way a command can fail. */
export type CdpError = CdpProtocolError | CdpConnectionClosed | CdpTimeout
