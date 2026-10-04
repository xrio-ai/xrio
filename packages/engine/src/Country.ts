// SPDX-License-Identifier: AGPL-3.0-only
import { CountryCode } from "@xrio/contract"
import { Option, Schema } from "effect"

// Codes that ISO 3166 leaves for private use, which sources of location answer
// with for an address they cannot place, such as `XX` or `ZZ`.
const privateUseCountry = /^(AA|Q[M-Z]|X[A-Z]|ZZ)$/

/**
 * The country a source of location names, as a CountryCode, or undefined
 * when it names none: not two letters, or a code for private use.
 */
export const countryOf = (value: string | undefined): CountryCode | undefined => {
  // Checked before case mapping, which turns `ß` into `SS`.
  if (value === undefined || !/^[a-zA-Z]{2}$/.test(value)) return undefined
  const upper = value.toUpperCase()
  if (privateUseCountry.test(upper)) return undefined
  return Option.getOrUndefined(Schema.decodeOption(CountryCode)(upper))
}
