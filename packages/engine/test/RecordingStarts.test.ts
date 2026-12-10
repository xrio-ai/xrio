// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { exec, execFileSync, fork, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { holdingStartsTo } from "./RecordingStarts.ts"

describe("RecordingStarts.holdingStartsTo", () => {
  it("lets a program it allows start as it would", () => {
    const held = holdingStartsTo([process.execPath])
    try {
      const printed = execFileSync(process.execPath, ["-e", "process.stdout.write('started')"], { encoding: "utf8" })
      assert.strictEqual(printed, "started")
      assert.deepStrictEqual(held.refused, [])
    } finally {
      held.release()
    }
  })

  it("refuses and records a start through a shell, whatever program it names", () => {
    const held = holdingStartsTo([process.execPath])
    try {
      assert.throws(() => execFileSync(process.execPath, ["-e", ""], { shell: true }), /through a shell/)
      assert.throws(() => spawnSync(process.execPath, { shell: true }), /through a shell/)
      assert.throws(() => exec(process.execPath), /through a shell/)
      assert.deepStrictEqual(held.refused, [
        `execFileSync ${process.execPath}, through a shell`,
        `spawnSync ${process.execPath}, through a shell`,
        `exec ${process.execPath}, through a shell`
      ])
    } finally {
      held.release()
    }
  })

  it("refuses and records a start of another program, one given as a URL by its path", () => {
    const held = holdingStartsTo([process.execPath])
    const script = import.meta.filename
    try {
      assert.throws(() => fork(pathToFileURL(script)), /is not one/)
      assert.deepStrictEqual(held.refused, [`fork ${script}`])
    } finally {
      held.release()
    }
  })
})
