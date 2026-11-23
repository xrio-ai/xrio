// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The code a Humanized landing runs in the driver's isolated world in the
 * page's main frame, which shares the page's DOM, runs nothing in the
 * page's own world, and cannot be reached by the page, to tell whether a
 * press at a point of the viewport would reach the target: a function, for
 * `IsolatedWorld.callOn` on the very node the driver aimed at, which takes
 * the point's `x` and `y` and returns one of `Answer`.
 *
 * A target's box, as the browser gives it, includes what the page clips off,
 * with `clip-path` or an ancestor's `overflow`, and a press there reaches
 * whatever lies under it. So the world asks the browser's own hit test,
 * `elementFromPoint`, what the point shows, at the very point the press is
 * sent at, and into each open shadow root there. The point is on the target
 * when the element there is the target or has it among its ancestors,
 * walking up through a shadow root to its host, and no element on that way
 * has its scroll bar there, where a press would take the scroll bar and not
 * click. `elementFromPoint` passes over what a press does, an element with
 * `pointer-events: none` included.
 *
 * A press over a frame goes into the frame's document, so a frame there is
 * not the target. A target that is itself a frame is not read, as a press on
 * its border and one on its document reach different documents; and the
 * world maps no point into a frame, so a target in one is not read either.
 * What a closed shadow root holds the world cannot read: it takes the root's
 * host for all of it.
 */

/**
 * What the hit test answers: `on`, a press at the point reaches the target;
 * `off`, it reaches another; `unread`, the world cannot tell, as for a
 * target that is a frame, one taken out of its document, or a box that
 * scrolls and is drawn transformed, a motion path included.
 */
export type Answer = "on" | "off" | "unread"

/** The hit test, as `HitTest` says: `this` is the target. */
export const landsOn = `function (x, y) {
  const target = this
  if (!target.isConnected) return "unread"
  const frameOwners = ["iframe", "frame", "object", "embed"]
  if (frameOwners.includes(target.localName)) return "unread"
  // What the point shows, into each open shadow root there.
  let hit = document.elementFromPoint(x, y)
  while (hit !== null && hit.shadowRoot !== null) {
    const inner = hit.shadowRoot.elementFromPoint(x, y)
    if (inner === null || inner === hit) break
    hit = inner
  }
  if (hit !== null && frameOwners.includes(hit.localName)) return "off"
  const upFrom = (node) => node.parentNode ?? (node.nodeType === 11 ? node.host : null)
  // Whether the element, or any box around it, is drawn transformed, as by \`transform\`, \`rotate\`, \`scale\`,
  // \`zoom\` or a motion path, where a scroll bar is not where its box's own sizes put it.
  const transformed = (element) => {
    for (let at = element; at !== null; at = upFrom(at)) {
      if (at.nodeType !== 1) continue
      const style = getComputedStyle(at)
      if (style.transform !== "none" || style.rotate !== "none" || style.scale !== "none") return true
      if (style.zoom !== "" && style.zoom !== "1" && style.zoom !== "normal") return true
      if (style.offsetPath !== "" && style.offsetPath !== "none") return true
    }
    return false
  }
  // The page's own boxes, whose sizes are the viewport's and the document's, have no scroll bar of an element's.
  const pageBoxes = [document.documentElement, document.body]
  for (let node = hit; node !== null; node = upFrom(node)) {
    if (node.nodeType === 1 && !pageBoxes.includes(node)) {
      const style = getComputedStyle(node)
      const borders = {
        left: parseFloat(style.borderLeftWidth),
        right: parseFloat(style.borderRightWidth),
        top: parseFloat(style.borderTopWidth),
        bottom: parseFloat(style.borderBottomWidth)
      }
      // A scroll bar's width in the box's own pixels: the padding box less the client area, which is in whole
      // pixels, so a pixel more is kept off.
      const across = node.offsetWidth - borders.left - borders.right - node.clientWidth
      const down = node.offsetHeight - borders.top - borders.bottom - node.clientHeight
      if (across >= 1 || down >= 1) {
        if (transformed(node)) return "unread"
        const rect = node.getBoundingClientRect()
        const left = rect.left + borders.left
        const right = rect.right - borders.right
        const top = rect.top + borders.top
        const bottom = rect.bottom - borders.bottom
        const within = x >= left && x < right && y >= top && y < bottom
        // A vertical one on either side, as a right-to-left box draws it on the left.
        if (within && across >= 1 && (x < left + across + 1 || x >= right - across - 1)) return "off"
        if (within && down >= 1 && y >= bottom - down - 1) return "off"
      }
    }
    if (node === target) return "on"
  }
  return "off"
}`
