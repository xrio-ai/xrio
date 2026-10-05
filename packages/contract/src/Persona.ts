// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"

/** A bounded library identifier, never a filename or a path. */
export const PersonaId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/))
export type PersonaId = typeof PersonaId.Type

/** The exact four-part browser version against which a Persona was measured. */
export const BrowserVersion = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,3}\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/)
)
export type BrowserVersion = typeof BrowserVersion.Type

const platformVersion = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/)
)
const architecture = Schema.Literals(["x86", "arm"])

/** Device OS inputs to native UA and Client Hints generation, without UA text. */
export const PersonaOperatingSystem = Schema.Union([
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("x86"),
    bitness: Schema.Literal("64"),
    wow64: Schema.Boolean
  }),
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("x86"),
    bitness: Schema.Literal("32"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("arm"),
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("macos"),
    platformVersion,
    architecture,
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("linux"),
    platformVersion: Schema.Literal(""),
    architecture,
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  })
])
export type PersonaOperatingSystem = typeof PersonaOperatingSystem.Type

/**
 * Core hardware claims. Bounds protect the wire format; resource eligibility
 * must also prove that the execution host can implement each claim.
 */
export const PersonaHardware = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })),
  // Chromium 154 desktop rounds and clamps this value to 2..32 GiB. An
  // unavailable API is distinct from a zero or an omitted measurement.
  deviceMemoryGiB: Schema.NullOr(Schema.Literals([2, 4, 8, 16, 32])),
  /** Absent means not measured; null means measured and unavailable. */
  cpuPerformance: Schema.optionalKey(Schema.NullOr(Schema.Literals([0, 1, 2, 3, 4])))
})
export type PersonaHardware = typeof PersonaHardware.Type

const pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 }))
const depth = Schema.Literals([24, 30, 32])

/** Core display dimensions in CSS pixels and the backing device pixel ratio. */
export const PersonaDisplay = Schema.Struct({
  width: pixels,
  height: pixels,
  availableWidth: pixels,
  availableHeight: pixels,
  colorDepth: depth,
  pixelDepth: depth,
  devicePixelRatio: Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 8 }))
}).check(Schema.makeFilter((display) => {
  if (display.availableWidth > display.width) return "Expected availableWidth to fit the display width"
  if (display.availableHeight > display.height) return "Expected availableHeight to fit the display height"
  if (display.pixelDepth !== display.colorDepth) return "Expected matching pixelDepth and colorDepth"
  return undefined
}, { identifier: "xrio/PersonaDisplay/coherence" }))
export type PersonaDisplay = typeof PersonaDisplay.Type

const maxTouchPoints = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 256 }))
/** Primary pointer capabilities; touch support does not determine the pointer. */
export const PersonaInput = Schema.Union([
  Schema.Struct({ maxTouchPoints, pointer: Schema.Literal("none"), hover: Schema.Literal(false) }),
  Schema.Struct({ maxTouchPoints, pointer: Schema.Literals(["coarse", "fine"]), hover: Schema.Boolean })
])
export type PersonaInput = typeof PersonaInput.Type

/**
 * Version 1 of the authoritative Persona core. Graphics, fonts, audio, media
 * and resource eligibility are not implemented in this initial definition.
 * Decode through decodePersona to reject undeclared fields and version drift.
 * Timezone, language and Route configuration belong to the Session.
 */
export const Persona = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  id: PersonaId,
  browserVersion: BrowserVersion,
  operatingSystem: PersonaOperatingSystem,
  hardware: PersonaHardware,
  display: PersonaDisplay,
  input: PersonaInput
})
export type Persona = typeof Persona.Type

/** A Persona's measured browser differs from the exact running browser. */
export class PersonaCompatibilityError extends Schema.TaggedError<PersonaCompatibilityError>()(
  "PersonaCompatibilityError",
  { personaId: PersonaId, measuredVersion: BrowserVersion, runningVersion: BrowserVersion }
) {}

/**
 * Decode an untrusted core and require the version supplied by the running
 * browser. Structural acceptance is not permission to select a library entry.
 */
export const decodePersona = Effect.fn("Persona.decode")(function*(input: unknown, runningBrowserVersion: string) {
  const runningVersion = yield* Schema.decodeEffect(BrowserVersion)(runningBrowserVersion)
  const persona = yield* Schema.decodeUnknownEffect(Persona, { onExcessProperty: "error" })(input)
  if (persona.browserVersion !== runningVersion) {
    return yield* new PersonaCompatibilityError({
      personaId: persona.id,
      measuredVersion: persona.browserVersion,
      runningVersion
    })
  }
  return persona
})
