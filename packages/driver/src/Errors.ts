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
  reason: Schema.String,
  /**
   * True when the connection closed itself on a defect in reading the
   * browser's messages, such as an observer's handler that throws: the
   * driver's own failure, which another browser would meet too, not the
   * browser's.
   */
  defect: Schema.optionalKey(Schema.Boolean)
}) {}

/** The browser did not answer a command in time. */
export class CdpTimeout extends Schema.TaggedError<CdpTimeout>()("CdpTimeout", {
  method: Schema.String,
  timeoutMs: Schema.Int,
  /**
   * `false` when the command is known never to have been sent: its deadline
   * had passed before it went to the transport, or its caller gave up before
   * sending it. Absent otherwise: the command may have reached the browser,
   * as one a transport writes late, or drops at its deadline, does or not.
   */
  sent: Schema.optionalKey(Schema.Literal(false))
}) {}

/**
 * The target a command was sent to, or whose events a wait followed, has
 * gone, or the driver's attachment to it has ended: the browser said so, and
 * answers and sends nothing more on its channel. A command waiting for its
 * answer then fails at once, rather than waiting out its time, and so does
 * any command sent on that channel later; so does a wait on the channel's
 * events, which the channel's `ended` tells.
 */
export class CdpTargetGone extends Schema.TaggedError<CdpTargetGone>()("CdpTargetGone", {
  /** The protocol command that failed, or the driver's wait that ended, as `Page.waitForNetworkQuiet`. */
  method: Schema.String
}) {}

/**
 * The browser's answer to a command was longer than the connection reads of
 * one message, `maxBytes`: the command's own limit, or the connection's. It
 * was let go as it came, so nothing of it is kept, and the connection goes
 * on.
 */
export class CdpMessageTooLarge extends Schema.TaggedError<CdpMessageTooLarge>()("CdpMessageTooLarge", {
  method: Schema.String,
  /** The answer's length, in bytes. */
  bytes: Schema.Int,
  maxBytes: Schema.Int
}) {}

/** Every way a command can fail. */
export type CdpError = CdpProtocolError | CdpConnectionClosed | CdpTimeout | CdpTargetGone | CdpMessageTooLarge

/**
 * Every way a command to the browser itself can fail: its channel lasts as
 * long as the connection, so it is never `CdpTargetGone`.
 */
export type CdpBrowserError = Exclude<CdpError, CdpTargetGone>
