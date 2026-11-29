// SPDX-License-Identifier: MIT
/**
 * The failures of a client beside the contract's errors: those that are its
 * own, of its options, its key and the Engine's answer, and the two forms an
 * error the Engine answered with takes outside the contract's classes, the
 * Promise client's `XrioApiError` and an error this client does not know.
 *
 * @module
 */
import { Schema } from "effect"
import { type ReadErrorBody, ReadErrorType, ReadFailureMeta } from "./Reading.ts"

/** An error as the Engine answered with it, the fields that `XrioApiError` and `UnknownError` share. */
const reportFields = {
  /** The error's type on the wire, such as `blocked`, or one this client does not know, from a newer Engine. */
  type: ReadErrorType,
  message: Schema.String,
  /**
   * The HTTP status the Engine answered with: for an error a Batch's events
   * report on their stream, that stream's own, 200.
   */
  status: Schema.Int,
  /** Whether the same request may succeed if sent again. */
  retryable: Schema.Boolean,
  /** The request's id, as the Engine's logs name it. */
  requestId: Schema.optionalKey(Schema.String),
  /** The error's fields beyond its message, such as a Block's `verdict`. */
  details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** How the Fetch that ended with it ran, and what it cost, when one of its attempts began, as JSON. */
  meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
}

/** An error's report: what `XrioApiError` and `UnknownError` each hold of it. */
type Report = Schema.Struct.Type<typeof reportFields>

/** A report's fields, each of those it may leave out given or `undefined`. */
type Given =
  & Pick<Report, "type" | "message" | "status" | "retryable">
  & {
    readonly [Field in "requestId" | "details" | "meta"]?: Report[Field] | undefined
  }

/** The report of the fields `given`, as one of the two errors holds it, leaving out each that is `undefined`. */
export const report = (given: Given): Report => ({
  type: given.type,
  message: given.message,
  status: given.status,
  retryable: given.retryable,
  ...(given.requestId === undefined ? {} : { requestId: given.requestId }),
  ...(given.details === undefined ? {} : { details: given.details }),
  ...(given.meta === undefined ? {} : { meta: given.meta })
})

const encodeFailureMeta = Schema.encodeSync(ReadFailureMeta)

/** The report of the error `body` gives, with `status`, the answer's HTTP status, and its `meta` as JSON. */
export const reportOf = ({ error, meta }: ReadErrorBody, status: number): Report =>
  report({ ...error, status, meta: meta === undefined ? undefined : encodeFailureMeta(meta) })

/**
 * A request the Engine refused, as the Promise client rejects with it: the
 * error's wire `type`, its message, the HTTP status the Engine answered
 * with, whether the same request may succeed if sent again, the request's
 * id, and the error's other fields as `details`, as the Engine's response
 * reports them; and, for a Fetch that ended with it after one of its
 * attempts began, how that Fetch ran and what it cost, as `meta`, as JSON
 * carries it. A request the client refused before sending it, as the Engine
 * would have, is one of type `invalid_request` with no request id.
 */
export class XrioApiError extends Schema.TaggedError<XrioApiError>()("XrioApiError", reportFields) {}

/**
 * The key file cannot be used: it cannot be read, it holds no key, or its key,
 * a local Engine's, would be sent off this machine. Its message names the
 * file, and never what it holds.
 */
export class KeyUnavailable extends Schema.TaggedError<KeyUnavailable>()("KeyUnavailable", {
  /** The key file's path. */
  path: Schema.String,
  /** Why it cannot be used. */
  reason: Schema.String
}) {
  override get message(): string {
    return `The Engine's key file ${this.path} cannot be used: ${this.reason}`
  }
}

/**
 * An error the Engine answered with that this client does not know, from a
 * newer Engine: one of a type it does not know, one of a known type that this
 * operation did not end with when this client was made, or one that carries
 * a value of a kind it does not know, such as a Verdict. It carries what the
 * wire did: the error's `type`, its `message`, whether the same request may
 * succeed if sent again, the request's id, the error's other fields as
 * `details`, the HTTP status, and the `meta` beside it, as JSON.
 */
export class UnknownError extends Schema.TaggedError<UnknownError>()("UnknownError", reportFields) {}

/**
 * The options a client was made with cannot be used: a URL that is not an
 * Engine's, a key not in the form of an Engine's key (`EngineKey`), or a
 * state directory the Engine would not take or that cannot be found. Its
 * message never holds the key.
 */
export class InvalidOptions extends Schema.TaggedError<InvalidOptions>()("InvalidOptions", {
  /** What in the options cannot be used, and why. */
  reason: Schema.String
}) {
  override get message(): string {
    return `The client's options cannot be used: ${this.reason}`
  }
}

/**
 * No answer came from the Engine: nothing listens at its URL, the
 * connection failed, or it ended before the answer did. The request may or
 * may not have reached the Engine, so a Fetch sent again may run twice.
 */
export class EngineUnreachable extends Schema.TaggedError<EngineUnreachable>()("EngineUnreachable", {
  /** The URL the request was sent to, as the client was given it with the path of the request. */
  url: Schema.String,
  /** What failed: the system's error code when the runtime gives one, never the runtime's own message. */
  reason: Schema.String
}) {
  override get message(): string {
    return `The Engine at ${this.url} did not answer: ${this.reason}`
  }
}

/**
 * The Engine answered with something the contract does not describe for the
 * request, as this client reads the contract's answers: a body that is not
 * JSON, a result or an error that does not decode, a known value that is
 * malformed or stands where the contract does not take it, an event whose
 * name or id is not its payload's, or a redirect, which the client does not
 * follow and the Engine never answers with. Something else that listens at its URL
 * gives one; an Engine of another version gives an `UnknownError` instead,
 * or a value it does not know, as the client reads them openly.
 */
export class UnexpectedResponse extends Schema.TaggedError<UnexpectedResponse>()("UnexpectedResponse", {
  /** The URL the request was sent to. */
  url: Schema.String,
  /** The answer's HTTP status. */
  status: Schema.Int,
  /** What in it the contract does not describe. */
  reason: Schema.String
}) {
  override get message(): string {
    return `The answer from ${this.url}, with status ${this.status}, is not one the Engine gives: ${this.reason}`
  }
}

/**
 * A failure of a client of its own: its options or its key, as it is made;
 * the Engine's answer not arriving; or an answer the contract does not
 * describe.
 */
export type ClientError = InvalidOptions | KeyUnavailable | EngineUnreachable | UnexpectedResponse
