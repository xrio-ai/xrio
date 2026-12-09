// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { dumpFolders, hasSwitch, processEntry, processType, treeOf, unicodeString } from "./WindowsCrashes.ts"

/** A `PROCESSENTRY32W` as 64-bit Windows writes it. */
const entry = (id: number, parent: number, executable: string) => {
  const buffer = Buffer.alloc(568)
  buffer.writeUInt32LE(568, 0)
  buffer.writeUInt32LE(id, 8)
  buffer.writeUInt32LE(parent, 32)
  buffer.write(`${executable}\0`, 44, "utf16le")
  return buffer
}

describe("WindowsCrashes", () => {
  it("reads a process's ID, its parent's and its executable from its entry", () => {
    assert.deepStrictEqual(processEntry(entry(4312, 4004, "chrome.exe")), {
      id: 4312,
      parent: 4004,
      executable: "chrome.exe"
    })
  })

  it("reads an executable's name that fills the entry's whole field", () => {
    const name = "a".repeat(260)
    const full = Buffer.alloc(568)
    full.write(name, 44, "utf16le")
    assert.strictEqual(processEntry(full).executable, name)
  })

  it("follows a browser's tree by parents, of its executable alone", () => {
    const listed = [
      { id: 10, parent: 1, executable: "chrome.exe" },
      { id: 11, parent: 10, executable: "chrome.exe" },
      { id: 12, parent: 11, executable: "CHROME.EXE" },
      // A child the browser started that is not the browser's, and what it started.
      { id: 13, parent: 10, executable: "conhost.exe" },
      { id: 14, parent: 13, executable: "chrome.exe" },
      // Started by another browser.
      { id: 20, parent: 2, executable: "chrome.exe" }
    ]
    assert.deepStrictEqual(treeOf(listed, 10, "chrome.exe").map((found) => found.id), [10, 11, 12])
  })

  it("reads a UNICODE_STRING whose characters follow it in the buffer", () => {
    const text = "chrome.exe --type=crashpad-handler"
    const information = Buffer.alloc(16 + 128)
    information.writeUInt16LE(text.length * 2, 0)
    information.writeUInt16LE(text.length * 2 + 2, 2)
    const address = 0x7ff0_0000n
    information.writeBigUInt64LE(address + 16n, 8)
    information.write(text, 16, "utf16le")
    assert.strictEqual(unicodeString(information, address), text)
  })

  it("refuses a UNICODE_STRING whose characters are not in the buffer", () => {
    const information = Buffer.alloc(32)
    information.writeUInt16LE(32, 0)
    information.writeBigUInt64LE(0x1000n + 16n, 8)
    assert.isUndefined(unicodeString(information, 0x1000n))
    information.writeUInt16LE(4, 0)
    information.writeBigUInt64LE(0x9000n, 8)
    assert.isUndefined(unicodeString(information, 0x1000n))
  })

  it("names a process by its --type, and the browser by its having none", () => {
    assert.strictEqual(processType("\"C:\\b\\chrome.exe\" --type=crashpad-handler --monitor-self"), "crashpad-handler")
    assert.strictEqual(processType("\"C:\\b\\chrome.exe\" --type=gpu-process --x"), "gpu-process")
    assert.strictEqual(processType("\"C:\\b\\chrome.exe\" --remote-debugging-pipe"), "browser")
  })

  it("matches a switch only as a whole argument", () => {
    const line = "chrome.exe --type=crashpad-handler --monitor-self-annotation=ptype=crashpad-handler"
    assert.isFalse(hasSwitch(line, "--monitor-self"))
    assert.isTrue(hasSwitch(`${line} --monitor-self`, "--monitor-self"))
  })

  it("gives the folders Windows Error Reporting may save chrome.exe's dumps in", () => {
    const appData = "C:\\Users\\u\\AppData\\Local"
    const absent = { exists: false, dumpFolder: undefined }
    // No key: no dump is saved.
    assert.deepStrictEqual(dumpFolders([absent, absent], appData), [])
    // The global key alone, with no folder, as on a hosted runner: the default.
    assert.deepStrictEqual(dumpFolders([absent, { exists: true, dumpFolder: undefined }], appData), [
      "C:\\Users\\u\\AppData\\Local\\CrashDumps"
    ])
    // Each key's own folder, and the default where one names none.
    assert.deepStrictEqual(
      dumpFolders([{ exists: true, dumpFolder: "D:\\dumps" }, { exists: true, dumpFolder: undefined }], appData),
      ["D:\\dumps", "C:\\Users\\u\\AppData\\Local\\CrashDumps"]
    )
    assert.deepStrictEqual(
      dumpFolders([{ exists: true, dumpFolder: "D:\\dumps" }, { exists: true, dumpFolder: "D:\\dumps" }], appData),
      ["D:\\dumps"]
    )
  })
})
