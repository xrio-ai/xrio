// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { win32 } from "node:path"
import type * as AccessList from "../src/AccessList.ts"

/**
 * On Windows, the commands a refusal gives for making a folder private, as
 * printed, run in the shell they are written for, Windows PowerShell, one
 * statement at a time, so that a test reads the access lists after each.
 */

/** What a refusal gives to run in Windows PowerShell: all after the words that introduce it, which end the reason. */
export const printedCommands = (reason: string) => {
  const marker = "in Windows PowerShell: "
  const at = reason.indexOf(marker)
  assert.isAtLeast(at, 0, reason)
  return reason.slice(at + marker.length)
}

/**
 * The statements of `text`, PowerShell whose every argument is in single
 * quotes, as the commands are printed: split at each `;` outside quotes. A
 * quote written twice within a quoted argument ends and starts it again
 * here, which leaves the `;` within it where it was.
 */
export const statementsOf = (text: string): ReadonlyArray<string> => {
  const statements: Array<string> = []
  let quoted = false
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? ""
    if (/['\u2018\u2019\u201A\u201B]/u.test(character)) quoted = !quoted
    if (character === ";" && !quoted) {
      statements.push(text.slice(start, index).trim())
      start = index + 1
    }
  }
  statements.push(text.slice(start).trim())
  return statements.filter((statement) => statement !== "")
}

/**
 * Runs `statement` in Windows PowerShell as a user would type it, given as
 * the command's own text (`-EncodedCommand`), so that nothing between this
 * test and PowerShell reads it, and fails where it ends in an error, as
 * `icacls` exiting with another status than 0.
 */
export const runInPowerShell = (statement: string) =>
  execFileSync(
    win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(`${statement}; if (-not $?) { exit 1 }`, "utf16le").toString("base64")
    ],
    { windowsHide: true, stdio: "ignore" }
  )

/** What an owner may do with an entry whose list has no OWNER RIGHTS entry: read and change its list. */
const ownerAlways = 0x00020000 | 0x00040000

/** The accounts a test takes to have every right anyway: this user, the system and the administrators. */
const trusted = (user: string) => new Set([user, "SY", "S-1-5-18", "BA", "S-1-5-32-544", "LA"])

/**
 * The rights `list` allows each account but this user, `user`, the system
 * and the administrators, by the trustee its entries name, with what its
 * owner may do as `OW`: what OWNER RIGHTS entries allow, or, with none,
 * reading and changing the list. An entry passed on counts as if it gave its
 * rights on the entry itself, as the module judges one.
 */
const othersRights = (list: AccessList.AccessList, user: string) => {
  // No list at all lets anyone do anything.
  if (list.entries === undefined) return new Map([["WD", 0xffffffff], ["OW", ownerAlways]])
  const rights = new Map<string, number>()
  for (const entry of list.entries) {
    if (!entry.type.endsWith("A") || trusted(user).has(entry.trustee)) continue
    rights.set(entry.trustee, ((rights.get(entry.trustee) ?? 0) | entry.rights) >>> 0)
  }
  if (!rights.has("OW")) rights.set("OW", ownerAlways)
  return rights
}

/**
 * Fails, naming `what`, where `after`, an entry's list after a step, allows
 * any account but this user, the system and the administrators a right that
 * `before` did not.
 */
export const assertNoRightGained = (
  before: AccessList.AccessList,
  after: AccessList.AccessList,
  user: string,
  what: string
) => {
  const earlier = othersRights(before, user)
  for (const [trustee, rights] of othersRights(after, user)) {
    assert.strictEqual((rights & ~(earlier.get(trustee) ?? 0)) >>> 0, 0, `${what}: ${trustee} gained a right`)
  }
}
