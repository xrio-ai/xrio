// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import {
  laptopPhysicalMemory,
  largestHeapLimit,
  linuxFontSetFor,
  linuxFontSets,
  linuxGenericFamilies,
  linuxHeapLimit,
  linuxMeasuredFor,
  linuxMeasuredIds
} from "./MeasuredLinux.ts"
import { measuredLinuxSessionsFor } from "./Sessions.ts"
import { loadedFamilies, measuredFamilies } from "./Site.ts"

const sessions = measuredLinuxSessionsFor("154.0.8037.97")

/** A `#rrggbb` color as a page reads it. */
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`

describe("the Linux measurements", () => {
  // The fonts cases expect these lists as they are, so a family the probe
  // does not read would drop out of no check, and fail the case instead.
  it("lists only families the probe reads, in the probe's order", () => {
    for (const [name, fontSet] of Object.entries(linuxFontSets)) {
      assert.deepStrictEqual(
        measuredFamilies.filter((family) => fontSet.found.some((found) => found === family)),
        [...fontSet.found],
        name
      )
      assert.deepStrictEqual(
        loadedFamilies.filter((family) => fontSet.loaded.some((found) => found === family)),
        [...fontSet.loaded],
        name
      )
      assert.sameMembers(Object.keys(fontSet.widths), [...fontSet.found], name)
    }
  })

  it("has the width of every family the generic families and each Session's system-ui are set in", () => {
    for (const [name, fontSet] of Object.entries(linuxFontSets)) {
      for (const family of Object.values(linuxGenericFamilies)) assert.include(fontSet.found, family, name)
    }
    for (const { persona } of sessions) {
      const desktop = persona.linuxDesktop
      assert.isDefined(desktop, persona.id)
      assert.include(linuxFontSetFor(desktop.fontSet).found, desktop.systemUiFamily, persona.id)
    }
  })

  // Each Session takes every expected value from the desktop it was modeled
  // on, so its own fields must be that desktop's.
  it("has the desktop every Linux Session was modeled on, and no other", () => {
    assert.sameMembers(linuxMeasuredIds.slice(), sessions.map(({ persona }) => persona.id))
    for (const { persona } of sessions) {
      const measured = linuxMeasuredFor(persona.id)
      const desktop = persona.linuxDesktop
      assert.isDefined(desktop, persona.id)
      assert.strictEqual(desktop.fontSet, measured.fontSet, persona.id)
      assert.strictEqual(persona.display.devicePixelRatio, measured.scale, persona.id)
      const { unmaskedRenderer } = measured.graphics
      assert.include(unmaskedRenderer, `, ${persona.graphics.gpu.description}, `, persona.id)
      assert.strictEqual(unmaskedRenderer.endsWith(", OpenGL ES 3.2)"), desktop.displayServer === "wayland", persona.id)
      // A maximized window under Wayland fills the compositor's work area, which only such a Session holds.
      const { window, display } = persona
      const wayland = desktop.displayServer === "wayland"
      const workArea = desktop.waylandWorkArea
      assert.strictEqual(workArea !== undefined, window.state === "maximized" && wayland, persona.id)
      assert.isFalse(window.bookmarksBar, persona.id)
      // A restored window is where the Persona places it; a maximized one fills the work area, the
      // compositor's under Wayland at 0,0 and the display's under X11.
      let placed = {
        x: display.availableLeft,
        y: display.availableTop,
        width: display.availableWidth,
        height: display.availableHeight
      }
      if (window.state === "normal") placed = { x: window.x, y: window.y, width: window.width, height: window.height }
      else if (workArea !== undefined) placed = { x: 0, y: 0, ...workArea }
      const { screenX, screenY, outerWidth, outerHeight } = measured.window.geometry
      assert.deepStrictEqual({ x: screenX, y: screenY, width: outerWidth, height: outerHeight }, placed, persona.id)
      // The laptop's heap limit is its reported memory's; without one, V8's largest.
      const { physicalMemory } = persona.hardware
      if (physicalMemory !== undefined) assert.strictEqual(physicalMemory, laptopPhysicalMemory, persona.id)
      assert.strictEqual(
        measured.heapLimit,
        physicalMemory === undefined ? largestHeapLimit : linuxHeapLimit,
        persona.id
      )
      const { keywords } = measured.theme.schemes.light
      assert.strictEqual(keywords.SelectedItem, rgb(desktop.selection.background), persona.id)
      assert.strictEqual(keywords.SelectedItemText, rgb(desktop.selection.foreground), persona.id)
    }
  })
})
