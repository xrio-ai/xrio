// SPDX-License-Identifier: AGPL-3.0-only
import { Context, type Effect, type Option, Schema, type Stdio } from "effect"
import type { EngineOutdated } from "xrio-contract"
import type { XrioClient } from "xrio-sdk/effect"
import type { Reads } from "./Settings.ts"

/** No Engine could be reached on the state directory the settings name: none answered, and none could be started. */
export class EngineNotReached extends Schema.TaggedError<EngineNotReached>()("EngineNotReached", {
  /** Why, in words for the person who runs `xrio`, naming the state directory, or the Engine's URL where one was found. */
  reason: Schema.String
}) {}

/**
 * The running Engine's settings are not the command's: each setting that
 * differs, by its key in `xrio.yaml`, and never a value; or, where the
 * Engine gave none a command can read, why (`unread`), with the settings
 * the check was to compare where it names them.
 */
export class SettingsDiffer extends Schema.TaggedError<SettingsDiffer>()("SettingsDiffer", {
  /**
   * The key of each setting that differs, in the order of the command's
   * settings; or, where the Engine's could not be read, each the check was
   * to compare, where it names them.
   */
  settings: Schema.Array(Schema.String),
  /** Why the Engine's settings could not be read, where they could not, naming no value. */
  unread: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    if (this.unread === undefined && this.settings.length > 0) {
      return `The running Engine runs with other settings than this command's: ${this.settings.join(", ")}`
    }
    const compared = this.settings.length === 0
      ? ""
      : `, so its ${this.settings.join(", ")} could not be compared with this command's`
    const why = this.unread === undefined ? "" : `: ${this.unread}`
    return `The running Engine does not say the settings it runs with in a form this xrio reads${compared}${why}`
  }
}

/**
 * The running Engine is of another release of `xrio` than the command's, and
 * was not stopped for one of the command's release to start in its place,
 * for the reason `why` gives: so that no command sends it requests it may
 * refuse, as one that gives a field it does not know.
 */
export class EngineOfAnotherRelease extends Schema.TaggedError<EngineOfAnotherRelease>()("EngineOfAnotherRelease", {
  /** The state directory it runs on, as the command's settings name it. */
  stateDirectory: Schema.String,
  /** The release it says it runs, none where it says none this `xrio` reads. */
  theirs: Schema.optionalKey(Schema.String),
  /** The command's own release. */
  ours: Schema.String,
  /** Why it was not stopped, as a clause. */
  why: Schema.String,
  /** Set where it is of a later release than the command's, which is then the one to start again. */
  newer: Schema.optionalKey(Schema.Literal(true))
}) {}

/** A setting the command gives that no Engine can run with, as a browser that is not there: refused before any start. */
export class SettingsRefused extends Schema.TaggedError<SettingsRefused>()("SettingsRefused", {
  reason: Schema.String
}) {
  override get message() {
    return this.reason
  }
}

/** The running Engine a command reaches: its client, and what it said of itself that a command acts on. */
export interface Connected {
  readonly client: XrioClient.XrioClient["Service"]
  /**
   * How old a cached result may be for a Fetch an agent asks for that gives
   * no maximum age, as the Engine says (`EngineDescription.agentMaxAgeMs`),
   * so that `xrio fetch` asks what the Engine's MCP fetch tool takes; none
   * where the Engine's own setting applies.
   */
  readonly agentMaxAgeMs: number | undefined
}

/**
 * How a command reaches the Engine it sends its requests to: a client of
 * the Engine that runs on the state directory the settings `reads` name,
 * with those settings and the config file `config` names, if any, and what
 * that Engine said of itself (`Connected`). A command that runs the Engine
 * in its own process asks for none.
 */
export class EngineConnection extends Context.Service<EngineConnection, {
  readonly connect: (
    reads: Reads,
    config: Option.Option<string>
  ) => Effect.Effect<
    Connected,
    EngineNotReached | EngineOfAnotherRelease | EngineOutdated | SettingsDiffer | SettingsRefused,
    Stdio.Stdio
  >
}>()("xrio/xrio/EngineConnection") {}
