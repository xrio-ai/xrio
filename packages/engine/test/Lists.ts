// SPDX-License-Identifier: AGPL-3.0-only
import type * as AccessList from "../src/AccessList.ts"

/**
 * Access lists for the judges' tests, written as the Security Descriptor
 * Definition Language writes them, `D:` and its entries, and given as the
 * Engine reads them from Windows' structures: each account by its security
 * identifier, a plain grant (`A`) as `Allow`, a plain deny (`D`) as `Deny`,
 * and any other type, one with a condition among them, as `Other`, with no
 * account. The Engine reads no such text; this is the tests' shorthand.
 */

/** The machine's administrator account in these tests, which a list writes as `LA`. */
export const machineAdministrator = "S-1-5-21-3844424287-2097225502-1594716964-500"

/** The aliases a list writes for accounts the tests name. */
const aliases: { readonly [Alias in string]?: string } = {
  SY: "S-1-5-18",
  OW: "S-1-3-4",
  CO: "S-1-3-0",
  CG: "S-1-3-1",
  WD: "S-1-1-0",
  AU: "S-1-5-11",
  BA: "S-1-5-32-544",
  BU: "S-1-5-32-545",
  LS: "S-1-5-19",
  LA: machineAdministrator
}

/** The rights the tests name by two letters. */
const rightNames: { readonly [Name in string]?: number } = {
  GA: 0x10000000,
  GR: 0x80000000,
  GW: 0x40000000,
  GX: 0x20000000,
  RC: 0x00020000,
  SD: 0x00010000,
  WD: 0x00040000,
  WO: 0x00080000,
  FA: 0x001f01ff,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200a0,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100
}

/** The mask `text` writes, by two-letter names or as a number. */
const rightsOf = (text: string) =>
  /^0x[0-9a-f]+$/iu.test(text) ? Number(text) : (text.match(/../gu) ?? []).reduce((mask, name) => {
    const right = rightNames[name]
    if (right === undefined) throw new Error(`no such right in the tests' lists: ${name}`)
    return (mask | right) >>> 0
  }, 0)

/** One entry, its text without its parentheses. */
const entryOf = (text: string): AccessList.Entry => {
  const [type = "", flags = "", rights = "", , , trustee = ""] = text.split(";")
  const has = (flag: string) => (flags.match(/../gu) ?? new Array<string>()).includes(flag)
  const plain = type === "A" || type === "D"
  return {
    type: type === "A" ? "Allow" : type === "D" ? "Deny" : "Other",
    inheritOnly: has("IO"),
    inherited: has("ID"),
    objectInherit: has("OI"),
    containerInherit: has("CI"),
    noPropagate: has("NP"),
    rights: rightsOf(rights),
    trustee: plain ? (aliases[trustee] ?? trustee) : ""
  }
}

/**
 * The list `text` writes, `D:` with its flags, `P` for one that takes
 * nothing from above, and its entries, each in parentheses; an entry with a
 * condition holds parentheses of its own, which the tests write balanced.
 */
export const listOf = (text: string): AccessList.AccessList => {
  const match = /^D:([A-Z_]*)(.*)$/u.exec(text)
  if (match === null) throw new Error(`no list: ${text}`)
  const [, flags = "", rest = ""] = match
  if (flags === "NO_ACCESS_CONTROL") return { entries: undefined, protected: false }
  const entries: Array<AccessList.Entry> = []
  let depth = 0
  let start = 0
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "(") {
      if (depth === 0) start = index + 1
      depth++
    } else if (rest[index] === ")") {
      depth--
      if (depth === 0) entries.push(entryOf(rest.slice(start, index)))
    }
  }
  return { entries, protected: flags.includes("P") }
}
