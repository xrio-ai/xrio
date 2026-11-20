// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A run of a PDF's text, as its content stream draws it: what it says, where
 * it starts and ends on its line, and how large it is.
 */
export interface TextRun {
  readonly text: string
  /** Where the run starts, from the page's left edge. */
  readonly x: number
  /** The run's baseline, from the page's bottom edge, as PDF measures it. */
  readonly y: number
  readonly width: number
  /** The text's height: its font size, scaled as it is drawn. */
  readonly size: number
  /** Whether the reader found the run's line to end with it. */
  readonly endsLine: boolean
}

/** A page's text runs, in the order its content stream draws them, placed as the page shows them. */
export interface PdfPage {
  readonly runs: ReadonlyArray<TextRun>
}

/** A PDF's text, page by page, with what it says of itself. */
export interface PdfText {
  readonly pages: ReadonlyArray<PdfPage>
  readonly title?: string | undefined
  readonly language?: string | undefined
}

/** A line of text as it sits on its page. */
interface Line {
  readonly text: string
  readonly x: number
  /** Where the line's text ends, from the page's left edge. */
  readonly right: number
  readonly y: number
  readonly size: number
}

/** A heading, paragraph or list item, with the lines it is made of. */
interface Block {
  readonly kind: "heading" | "paragraph" | "item"
  /**
   * The marker a list item starts with, as written, with the space after it,
   * which a heading made of an item, as "1. Introduction" is, keeps; empty
   * for any other block. A label of numbers or letters is text, which the block
   * keeps; a bullet is not (`label`).
   */
  readonly marker: string
  readonly lines: Array<Line>
  /** The left edge of its first line: a list item's marker's, or a paragraph's. */
  readonly left: number
  readonly size: number
}

// Sizes closer than this are one size: producers round them differently.
const sizeTolerance = 0.5

const sameSize = (a: number, b: number) => Math.abs(a - b) <= sizeTolerance

// How far a run's baseline may be from its line's, in its own size, and still
// be on that line: a superscript or a subscript is, the next line is not.
const baselineTolerance = 0.5

// A gap between two runs wider than this, in their size, is a space.
const spaceGap = 0.15

// Two runs of a line whose baselines differ by more than this, in the smaller
// size, are two words, as a superscript and the word before it are.
const offBaseline = 0.15

/** Collapses white space to single spaces, as a page shows it. */
const collapse = (text: string) => text.replace(/\s+/g, " ")

/**
 * The runs of a page joined into lines: a run belongs to the line before it
 * when its baseline is close enough and the reader did not end that line;
 * close enough is within half the run's size, or, for a smaller run raised
 * above the line, as a footnote mark is, within half the line's. A gap
 * between runs becomes a space, and so does a run drawn back left of the one
 * before it or off its baseline. Each line's size is the one most of its
 * characters have.
 */
const linesOf = (runs: ReadonlyArray<TextRun>): Array<Line> => {
  const lines: Array<Line> = []
  let open = false
  let text = ""
  let x = 0
  let y = 0
  let right = 0
  let last = { x: 0, y: 0, size: 0 }
  // The line's largest text so far, which a mark raised within it, as a
  // footnote's is, sits inside.
  let height = 0
  const sizes = new Map<number, number>()
  const close = () => {
    const size = mostCommon(sizes)
    const trimmed = collapse(text).trim()
    if (size !== undefined && trimmed !== "") lines.push({ text: trimmed, x, right, y, size })
    open = false
    text = ""
    height = 0
    sizes.clear()
  }
  for (const run of runs) {
    const blank = run.text.trim() === ""
    // A smaller run raised above the line is measured against the line's
    // size, so that a footnote mark, raised by most of its own size, stays
    // on its line; any other run, against its own.
    const rise = run.y - y
    const reach = rise > 0 && run.size < height ? height : Math.max(run.size, 1)
    if (open && !blank && Math.abs(rise) > reach * baselineTolerance) close()
    if (!open) {
      // White space before a line's text, or the reader's mark that the line before ended.
      if (blank) continue
      open = true
      x = run.x
      y = run.y
      right = run.x
    } else if (
      // Past a gap, drawn back left of the run before, or off its baseline,
      // as a superscript is, none of which a word's own runs are.
      (run.x - right > run.size * spaceGap || run.x < last.x ||
        Math.abs(run.y - last.y) > Math.min(run.size, last.size) * offBaseline) &&
      !/\s$/.test(text) && !/^\s/.test(run.text)
    ) {
      text += " "
    }
    if (!blank) {
      last = { x: run.x, y: run.y, size: run.size }
      height = Math.max(height, run.size)
    }
    text += run.text
    right = Math.max(right, run.x + run.width)
    if (!blank) {
      const size = Math.round(run.size * 2) / 2
      sizes.set(size, (sizes.get(size) ?? 0) + run.text.trim().length)
    }
    if (run.endsLine) close()
  }
  close()
  return lines
}

/** The value of `values` that has the most weight, or undefined for none. */
const mostCommon = (values: Iterable<readonly [value: number, weight: number]>): number | undefined => {
  const weights = new Map<number, number>()
  for (const [value, weight] of values) weights.set(value, (weights.get(value) ?? 0) + weight)
  let found: readonly [number, number] | undefined
  for (const entry of weights) if (found === undefined || entry[1] > found[1]) found = entry
  return found?.[0]
}

// A list item's marker: a bullet, or a number, a letter or a roman numeral
// followed by a point or a parenthesis, or within parentheses; then its text.
const bulletGlyph = /^[•◦▪▫‣⁃●○■□·∙\-–—*]/
const bulletMarker = new RegExp(`${bulletGlyph.source}\\s+(?=\\S)`)
const orderedMarker = /^(?:\(?(?:\d{1,3}|[A-Za-z]|[ivxlcdm]{1,6}|[IVXLCDM]{1,6})[.)])\s+(?=\S)/

// A marker of letters, as a letter or a roman numeral is, which an initial
// such as "J." reads as too.
const letterMarker = /^\(?[A-Za-z]/

/**
 * A line's list marker, if it starts with one: how long it is, and whether
 * it is of letters, which a list item around it must show to be one.
 */
const markerOf = (text: string) => {
  const bullet = bulletMarker.exec(text)
  if (bullet !== null) return { length: bullet[0].length, letters: false }
  const ordered = orderedMarker.exec(text)
  return ordered === null ? undefined : { length: ordered[0].length, letters: letterMarker.test(ordered[0]) }
}

/**
 * The words of a block's marker that its text keeps: a label of numbers or
 * letters, such as "3." or "iv)", as written, since a reader that took it
 * for a label when it was the text's own, as an initial, would otherwise
 * lose it; nothing of a bullet, which is no word, and which the list shows.
 */
const label = (block: Block) => bulletGlyph.test(block.marker) ? "" : block.marker

// How close, in their size, two lines with nothing between them across may
// be one above the other and still sit side by side: columns whose lines are
// staggered rather than on one baseline still do.
const besideDistance = 2

/** Whether two lines of one size sit side by side: apart across the page, and about as high. */
const sideBySide = (a: Line, b: Line) =>
  sameSize(a.size, b.size) && (b.x >= a.right || b.right <= a.x) &&
  Math.abs(a.y - b.y) <= Math.max(a.size, b.size) * besideDistance

// How many pairs of lines side by side make a page one of columns or a table:
// one pair alone may be a short line beside a note.
const columnPairs = 2

/**
 * A page's lines in reading order: top to bottom, as on a page of one
 * column, whatever order the content stream drew them in; or, on a page
 * with two pairs or more of lines of one size side by side, as columns or a
 * table have, the order the stream drew them in, which is the order word
 * processors write them in, column by column. A heading beside a paragraph's
 * short last line is no column.
 */
const readingOrder = (lines: ReadonlyArray<Line>): Array<Line> => {
  let pairs = 0
  for (const [index, line] of lines.entries()) {
    for (const other of lines.slice(index + 1)) if (sideBySide(line, other)) pairs++
    if (pairs >= columnPairs) return [...lines]
  }
  return lines.toSorted((a, b) => b.y - a.y)
}

// How much farther than its usual line spacing a line may be from the line
// before it and still be in the same block: past that, the gap is a
// paragraph's.
const blockGap = 1.3

// A paragraph's first line indented by more than this, in its size, starts a new paragraph.
const indent = 1

// How far from a paragraph's edge, either way, in its size, a line that
// starts with what reads as a list marker may sit and still go on the
// paragraph when it runs on from it: "J. Smith" at the edge is a name, and a
// list sits in or out from the text around it.
const markerAlignment = 0.25

// How far right of an item's marker, in its size, its wrapped lines hang at
// the least.
const hangingIndent = 0.25

// How far apart, in their size, the labels of one list may start: labels set
// flush right start where their widths put them.
const labelColumn = 0.5

// How much wider than its characters' average a word may be.
const wordAllowance = 1.5

/**
 * Whether `line` ends as a line wraps: so close to its column's right edge
 * that `next`'s first word, and the space before it, would not have fitted
 * after it. The word's width is taken generously, at half as much again as
 * `next`'s characters average, since the widths of characters vary: a line
 * ends its paragraph only when it ends clearly short. A column's right edge
 * is the farthest any line of `line`'s size that overlaps it across the page
 * reaches, so that neither a larger heading nor the lines of a column beside
 * it count.
 */
const wraps = (line: Line, next: Line, page: ReadonlyArray<Line>): boolean => {
  let edge = line.right
  for (const other of page) {
    if (sameSize(other.size, line.size) && other.x < line.right && other.right > line.x) {
      edge = Math.max(edge, other.right)
    }
  }
  const word = next.text.split(" ")[0] ?? ""
  const characterWidth = (next.right - next.x) / next.text.length
  return edge - line.right < (word.length + 1) * characterWidth * wordAllowance
}

/**
 * Whether `line`, a list item's or not, sits where a line that goes on
 * `block` does: right of a list item's marker, as an item's wrapped lines
 * hang; or no farther right of a paragraph's edge than an indent, and, for
 * a line that starts with a marker, within a quarter of its size of that
 * edge either way, since a list sits in or out from the text around it.
 */
const keepsTo = (block: Block, line: Line, marked: boolean) => {
  if (block.kind === "item") return line.x > block.left + line.size * hangingIndent
  return marked
    ? Math.abs(line.x - block.left) <= line.size * markerAlignment
    : line.x <= block.left + line.size * indent
}

/** Whether a block is a list item whose marker is of letters, as "a." and "iv)" are. */
const isLetteredItem = (block: Block | undefined) => block?.kind === "item" && letterMarker.test(block.marker)

/**
 * Whether the line at `index`, which starts with a marker of letters, is a
 * list's item rather than a line that opens with an initial, as "J. Smith"
 * does: beside another lettered item, at the usual spacing. That is the item
 * before it, `before`, the page's last block so far or the last of the page
 * before; or the next line that starts at the marker's own left edge, past
 * the lines indented under it, which an item's wrapped lines are. A line
 * left of the marker, or a wider gap, ends the look.
 */
const inLetteredList = (
  lines: ReadonlyArray<Line>,
  index: number,
  before: Block | undefined,
  spacing: (size: number) => number
): boolean => {
  const line = lines[index]
  if (line === undefined) return false
  const near = (above: Line, below: Line) =>
    above.y - below.y > 0 && above.y - below.y <= spacing(below.size) * blockGap
  const above = lines[index - 1]
  if (isLetteredItem(before) && (above === undefined || near(above, line))) return true
  const column = line.size * labelColumn
  for (let next = index + 1; next < lines.length; next++) {
    const candidate = lines[next]
    const previous = lines[next - 1]
    if (candidate === undefined || previous === undefined || !near(previous, candidate)) return false
    if (Math.abs(candidate.x - line.x) <= column) return markerOf(candidate.text)?.letters === true
    if (candidate.x < line.x) return false
  }
  return false
}

/**
 * A page's blocks: a line goes on the block before it when it is in the
 * same size, at most its usual spacing below the line above (`spacing`),
 * the line above ends where a line wraps, and it keeps to the block's left
 * edge, a list item's text or a paragraph's (`keepsTo`). Otherwise it starts
 * a list item when it starts with a list marker, and a paragraph when not;
 * a marker of letters starts one only beside another lettered item, the
 * block `before` it, which may end the page before, or one below
 * (`inLetteredList`), and is otherwise an initial, the paragraph's text.
 */
const blocksOf = (
  lines: ReadonlyArray<Line>,
  spacing: (size: number) => number,
  before: Block | undefined
): Array<Block> => {
  const blocks: Array<Block> = []
  let previous: Line | undefined
  for (const [index, line] of lines.entries()) {
    const found = markerOf(line.text)
    const block = blocks.at(-1)
    const marker = found?.letters === true && !inLetteredList(lines, index, block ?? before, spacing)
      ? undefined
      : found
    const advance = previous === undefined ? 0 : previous.y - line.y
    // A line above that ends with a colon introduces what follows, as a list.
    const continues = block !== undefined && previous !== undefined &&
      sameSize(previous.size, line.size) && advance > 0 && advance <= spacing(line.size) * blockGap &&
      wraps(previous, line, lines) && keepsTo(block, line, marker !== undefined) &&
      !(marker !== undefined && previous.text.endsWith(":"))
    if (continues) {
      block.lines.push(line)
    } else if (marker !== undefined) {
      blocks.push({
        kind: "item",
        marker: line.text.slice(0, marker.length),
        lines: [{ ...line, text: line.text.slice(marker.length) }],
        left: line.x,
        size: line.size
      })
    } else {
      blocks.push({ kind: "paragraph", marker: "", lines: [line], left: line.x, size: line.size })
    }
    previous = line
  }
  return blocks
}

/**
 * A block's lines as one text, joined with a space, a line that ends with a
 * hyphen included: the hyphen may split a word, or join two, as in
 * "well-known", or stand for a word left out, as in "high- and low-pressure",
 * and only the last keeps its meaning when the space goes.
 */
const joined = (lines: ReadonlyArray<Line>): string => lines.map((line) => line.text).join(" ")

// Text larger than the body's by this factor is a heading's, when short enough.
const headingFactor = 1.15
const longestHeading = 200
const mostHeadingLines = 3

// Ends that close a sentence or a clause: a paragraph that ends otherwise at
// a page's foot goes on at the top of the next page.
const closingEnd = /[.!?:;…"”'’)\]]$/

/**
 * Whether `first`, the first block of a page, goes on `last`, the last of
 * the page before, whose lines are `lines`: in the same size, a paragraph
 * that ends that page mid-sentence and goes on with a lowercase letter or
 * after a line that wraps; or a list item whose text goes on in a paragraph
 * that hangs right of the item's marker, after a line that wraps.
 */
const goesOn = (last: Block, first: Block, lines: ReadonlyArray<Line>): boolean => {
  const end = last.lines.at(-1)
  const start = first.lines[0]
  if (end === undefined || start === undefined || first.kind !== "paragraph" || !sameSize(last.size, first.size)) {
    return false
  }
  const wrapped = wraps(end, start, lines)
  if (last.kind === "item") return wrapped && keepsTo(last, start, false)
  return last.kind === "paragraph" && !closingEnd.test(end.text) && (wrapped || /^\p{Ll}/u.test(start.text))
}

/** The document's blocks in reading order, a paragraph or a list item a page break cuts joined again (`goesOn`). */
const acrossPages = (pages: ReadonlyArray<{ readonly lines: ReadonlyArray<Line>; readonly blocks: Array<Block> }>) => {
  const blocks: Array<Block> = []
  let before: ReadonlyArray<Line> = []
  for (const page of pages) {
    const [first, ...rest] = page.blocks
    const last = blocks.at(-1)
    if (first !== undefined && last !== undefined && goesOn(last, first, before)) {
      last.lines.push(...first.lines)
      blocks.push(...rest)
    } else {
      blocks.push(...page.blocks)
    }
    if (page.lines.length > 0) before = page.lines
  }
  return blocks
}

/** Text as HTML text, and as an attribute's value in double quotes. */
const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

/**
 * A PDF's text as an HTML document, its structure read from how the text is
 * laid out, since most PDFs say nothing of it:
 *
 * - **Reading order** is top to bottom on a page of one column; on a page
 *   with two pairs or more of lines of one size side by side, on one
 *   baseline or staggered, as columns and tables have, it is the order the
 *   content stream draws the text in, which is the order word processors
 *   write it in, column by column. Positions are as the page shows them.
 * - **Lines** are runs on the same baseline, a footnote mark's raised one
 *   included. A page number is a line like any other: a number in the text,
 *   at a page's foot or not, cannot be told from one by its place alone.
 * - **Blocks:** a line joins the one above it in the same size at the usual
 *   spacing for its size: the spacing most lines of that size have, and at
 *   most the body's in proportion to the size, and only when the line above
 *   ends where a line wraps, so close to its column's right edge that the
 *   next line's first word would not have fitted after it. A wider gap, a
 *   line above that ends short, a change of size, an indented first line or
 *   a list marker starts a new block. A marker at a paragraph's edge that
 *   runs on from the line above is the paragraph's text, as an initial is,
 *   unless the line above ends with a colon; and a marker of letters starts
 *   an item only beside another lettered item, before it or at its edge
 *   past its wrapped lines, so that "J. Smith" opening a paragraph is a
 *   name, even beside a list of bullets. A paragraph or a list item that a
 *   page break cuts is joined again.
 * - **Headings** are blocks of at most three lines and 200 characters in
 *   text larger than the body's, the size most of the text has, numbered
 *   ones included: the largest size is `<h1>`, the next `<h2>`, and so on to
 *   `<h6>`. A heading set in bold at the body's size is a paragraph.
 * - **Lists** are blocks that start with a bullet, or with a number, a letter
 *   or a roman numeral and a point or a parenthesis; consecutive items are
 *   one list, without nesting. Each item keeps its label as text, a bullet
 *   but excepted, which is no word.
 *
 * Whatever else the reading makes of the text, every word of it comes out,
 * in that order: a block it cannot place is a paragraph, and a label it
 * takes for a list's keeps its words.
 *
 * The title and the language the PDF names go in `<title>` and `<html lang>`.
 */
export const htmlOf = (pdf: PdfText): string => {
  const pages = pdf.pages.map((page) => readingOrder(linesOf(page.runs)))
  const body = mostCommon(pages.flat().map((line) => [line.size, line.text.length])) ?? 0
  // The usual spacing of each size's lines, from the gaps between lines of
  // that size, one after another on a page, and never more than the body's
  // in proportion: a size whose lines rarely wrap, such as a heading's, has
  // mostly the gaps between its blocks to go by, which are wider.
  const advances = new Map<number, Array<readonly [number, number]>>()
  for (const page of pages) {
    for (let index = 1; index < page.length; index++) {
      const [above, line] = [page[index - 1]!, page[index]!]
      const advance = above.y - line.y
      if (advance > 0 && sameSize(above.size, line.size)) {
        const gaps = advances.get(line.size) ?? []
        gaps.push([Math.round(advance * 2) / 2, 1])
        advances.set(line.size, gaps)
      }
    }
  }
  const bodySpacing = mostCommon(advances.get(body) ?? []) ?? body * 1.2
  const spacing = (size: number) => {
    const proportional = bodySpacing * size / (body || 1)
    return Math.min(mostCommon(advances.get(size) ?? []) ?? proportional, proportional)
  }

  const paged: Array<{ readonly lines: ReadonlyArray<Line>; readonly blocks: Array<Block> }> = []
  for (const page of pages) {
    paged.push({
      lines: page,
      blocks: blocksOf(page, spacing, paged.findLast((one) => one.blocks.length > 0)?.blocks.at(-1))
    })
  }
  const blocks = acrossPages(paged).map((
    block
  ): Block =>
    block.size >= body * headingFactor && block.lines.length <= mostHeadingLines &&
      block.marker.length + joined(block.lines).length <= longestHeading
      ? { ...block, kind: "heading" }
      : block
  )
  const headingSizes = [...new Set(blocks.filter((block) => block.kind === "heading").map((block) => block.size))]
    .toSorted((a, b) => b - a)
  const levelOf = (size: number) => Math.min(6, headingSizes.indexOf(size) + 1)

  // Each list's items in one `<ul>`, each keeping its label as text, so that
  // every word of the text layer comes out, whatever the reading made of it:
  // an `<ol>` would number its items again, and text would drop the numbers.
  const parts: Array<string> = []
  let inList = false
  for (const block of blocks) {
    const item = block.kind === "item"
    if (inList && !item) parts.push("</ul>")
    if (!inList && item) parts.push("<ul>")
    inList = item
    const text = escapeHtml(label(block) + joined(block.lines))
    if (item) parts.push(`<li>${text}</li>`)
    else if (block.kind === "heading") parts.push(`<h${levelOf(block.size)}>${text}</h${levelOf(block.size)}>`)
    else parts.push(`<p>${text}</p>`)
  }
  if (inList) parts.push("</ul>")

  const language = pdf.language === undefined || pdf.language === "" ? "" : ` lang="${escapeHtml(pdf.language)}"`
  const title = pdf.title === undefined || pdf.title.trim() === ""
    ? ""
    : `<title>${escapeHtml(collapse(pdf.title).trim())}</title>`
  return `<!DOCTYPE html><html${language}><head><meta charset="utf-8">${title}</head><body>${
    parts.join("")
  }</body></html>`
}
